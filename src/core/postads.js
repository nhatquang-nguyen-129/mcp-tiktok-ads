// Lập plan chạy quảng cáo từ bài TikTok có sẵn: campaign trùng tên đã có thì thêm 1 ad group + 1 ad, chưa có thì tạo campaign.
// Chỉ ĐỌC từ TikTok. Thông số lấy từ post-ads.json; guard kiểm tra lại từng giá trị.

import { randomBytes } from 'node:crypto';
import { assertWriteAllowed, parseVnd, formatVnd, campaignSpec, adgroupSpec, GuardError } from '../guard/index.js';
import { guardConfig } from '../config.js';
import { registerSecret } from '../redact.js';
import { vnParts, vnTime, parseUtc, utcText } from '../format.js';
import { parsePostId, expandShareLink, fetchPost, sparkInfo } from './readers.js';
import { newPlan, finalizePlan, sheetOpsOf } from './plans.js';
import { allocateTotalLimits, budgetAfterSheetOps, limitOp, addTotalLimitsToSheetPlan } from './totallimit.js';
import { suggestDailyBudget } from './dailybudget.js';
import { normalizeAdgroup } from './spendreview.js';

const MIN = 60_000;
const START_SLACK_MIN = 5; // chừa thời gian server chạy plan sau khi người dùng duyệt ở phút cuối
const pad = (n) => String(n).padStart(2, '0');
const newRef = (kind) => `${kind}_${randomBytes(5).toString('hex')}`;
/** Số nguyên dương dưới 2^56 dạng chuỗi: TikTok dùng để không tạo hai lần khi nhận trùng yêu cầu. */
const requestId = () => String(BigInt(`0x${randomBytes(7).toString('hex')}`) + 1n);

/** Giờ bắt đầu: trước giờ cắt thì ngay sau khi link duyệt hết hạn, từ giờ cắt trở đi thì 00:00 hôm sau (giờ VN). */
export function startOf(now, { lateStartHour, planTtlMinutes }) {
  const p = vnParts(now);
  const ms = p.h < lateStartHour ? now + (planTtlMinutes + START_SLACK_MIN) * MIN : vnTime(p.y, p.m, p.d + 1);
  return { ms, ...vnParts(ms), nextDay: p.h >= lateStartHour };
}

/** Ngày dừng YYYY-MM-DD → 23:59 giờ VN ngày đó; phải trong tháng chạy, từ ngày bắt đầu. */
export function endOf(endDate, start) {
  if (!endDate) return null;
  const m = String(endDate).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const [y, mo, d] = (m ?? []).slice(1).map(Number);
  const ms = m ? vnTime(y, mo, d, 23, 59) : NaN;
  const back = Number.isFinite(ms) ? vnParts(ms) : {};
  if (!m || back.d !== d || back.m !== mo) throw new Error(`end_date phải là ngày hợp lệ dạng YYYY-MM-DD (nhận ${JSON.stringify(endDate)}).`);
  if (y !== start.y || mo !== start.m) throw new Error(`end_date ${endDate} phải nằm trong tháng chạy của campaign (${start.y}-${pad(start.m)}).`);
  if (ms <= start.ms) throw new Error(`end_date ${endDate} trước giờ bắt đầu chạy.`);
  return { ms, d };
}

/**
 * Đọc bài và xác định danh tính chạy quảng cáo. Ad code chưa nhập vào tài khoản thì thêm thao tác nhập mã vào plan (authOp).
 * Mã được đăng ký với bộ che, không bao giờ hiện trong câu trả lời, trang duyệt hay nhật ký.
 */
async function resolvePost(client, { post, identityId, authCode }, { fetchImpl, now } = {}) {
  if (Boolean(identityId) === Boolean(authCode)) throw new Error('Mỗi bài cần đúng một trong hai: identity_id (bài của tài khoản đã liên kết) hoặc auth_code (Spark Ads bằng ad code).');
  const itemId = parsePostId(await expandShareLink(post, fetchImpl));
  if (identityId) {
    const p = await fetchPost(client, itemId, identityId);
    if (!p.usable) throw new Error(`Bài ${itemId} không dùng được với identity này: ${p.reason}`);
    const { identity_type, identity_id, identity_authorized_bc_id } = p.identity;
    return { itemId, type: p.type, authEnd: p.authEnd, identity: { identity_type, identity_id: String(identity_id), ...(identity_type === 'BC_AUTH_TT' ? { identity_authorized_bc_id: String(identity_authorized_bc_id ?? '') } : {}) } };
  }
  const code = String(authCode).trim();
  registerSecret(code);
  let info = null;
  try {
    info = await sparkInfo(client, code);
  } catch {
    /* mã chưa nhập vào tài khoản thì có thể chưa đọc được: server kiểm lại ngay sau khi nhập mã */
  }
  if (info?.itemId && info.itemId !== itemId) throw new Error(`Ad code là của bài ${info.itemId}, khác bài ${itemId} trong link{rule:ad_code}. Hỏi lại người dùng.`);
  const expired = info?.authEnd !== null && info?.authEnd !== undefined && info.authEnd <= now;
  if (expired) throw new Error(`Ad code của bài ${itemId} đã hết hạn{rule:ad_code}: xin mã mới.`);
  if (info?.authorized && info.identityId && info.identityType === 'AUTH_CODE') {
    return { itemId, type: info.type, authEnd: info.authEnd, identity: { identity_type: 'AUTH_CODE', identity_id: info.identityId } };
  }
  const ref = newRef('code');
  return { itemId, type: info?.type ?? null, authEnd: info?.authEnd ?? null, unread: !info, identity: { identity_type: 'AUTH_CODE', identity_id: `$ref:${ref}` }, auth: { ref, code } };
}

/** Trả { op } đã qua guard; $ref chỉ hợp lệ trong plan. */
function guarded(cfg, op) {
  assertWriteAllowed(op, { config: guardConfig(cfg), target: op.target, allowRefs: true });
  return op;
}

function adOp(cfg, { parent, adgroupId, adgroupName, post }) {
  const params = {
    adgroup_id: adgroupId,
    creatives: [{ ad_name: post.itemId, ad_format: 'SINGLE_VIDEO', ...post.identity, tiktok_item_id: post.itemId, operation_status: cfg.createStatus }],
  };
  return guarded(cfg, {
    ref: newRef('ad'),
    method: 'POST',
    path: '/ad/create/',
    params,
    target: { ...parent, type: 'ad', id: null, name: post.itemId, adgroup_id: adgroupId, adgroup_name: adgroupName, ad_count: 0 },
    summary: { action: 'Tạo', object: `Ad "${post.itemId}"`, field: '', old: '', new: cfg.createStatus, note: post.auth ? 'Spark Ads bằng ad code' : 'bài có sẵn' },
  });
}

function authOp(cfg, parent, post) {
  return guarded(cfg, {
    ref: post.auth.ref,
    method: 'POST',
    path: '/tt_video/authorize/',
    params: { auth_code: post.auth.code },
    target: { ...parent, type: 'post', id: null, name: post.itemId, item_id: post.itemId },
    summary: { action: 'Nhập', object: `Ad code của bài ${post.itemId}`, field: '', old: '', new: '', note: 'chạy đầu tiên; mã sai hoặc khác bài thì dừng' },
  });
}

/**
 * items: [{ post, identityId | authCode, campaignName, adgroupName, campaignId?, newCampaign?, dailyBudget?, endDate?, noBudgetRowConfirmed?, lastDayConfirmed? }]
 *        hoặc [{ post, identityId | authCode, adgroupId }] để gắn bài vào ad group có sẵn chưa có ad.
 * budgetPlan: plan ghi sheet của cùng đề xuất; ô sheet nằm đầu plan, Total limit tính theo tổng sau khi ghi.
 */
export async function buildPostAdsPlan(client, cfg, items, { lookup = null, budgetPlan = null, now = Date.now(), fetchImpl } = {}) {
  const pa = cfg.postAds;
  if (!pa) throw new Error('Chưa có post-ads.json trong thư mục rule: chưa lập được plan chạy bài.');
  if (!cfg.allowCreate) throw new GuardError('CREATE_DISABLED', 'Tài khoản này chưa cho agent tạo quảng cáo (account.json allow_create): soạn tên và thông số để người dùng tự tạo trên TikTok Ads Manager.');
  if (!items.length) throw new Error('Thiếu bài.');
  const gcfg = guardConfig(cfg);
  const sg = pa.budgetSuggestion;
  const start = startOf(now, { lateStartHour: pa.lateStartHour, planTtlMinutes: cfg.planTtlMinutes });
  const monthEnd = vnTime(start.y, start.m + 1, 1);
  const daysInMonth = new Date(Date.UTC(start.y, start.m, 0)).getUTCDate();
  const warnings = [];
  const notes = [];
  const sheetOps = budgetPlan ? sheetOpsOf(budgetPlan) : [];
  const auth = [];
  const rest = []; // thao tác tạo, theo thứ tự bài
  const camps = new Map(); // tên campaign → { base, existing, adgroups: [] }
  const seen = new Set();
  let all = null;
  const campaigns = async () => (all ??= (await client.listCampaigns()).filter((c) => c.operation_status !== 'DELETE'));

  const checkPost = (where, post, endMs) => {
    if (seen.has(post.itemId)) throw new Error(`${where}bài ${post.itemId} xuất hiện hai lần trong đề xuất.`);
    seen.add(post.itemId);
    if (post.type && !Object.hasOwn(pa.formats, post.type)) throw new Error(`${where}bài ${post.itemId} là ${post.type}, chỉ chạy được bài ${Object.keys(pa.formats).join(', ')}.`);
    if (!post.type) warnings.push(`${where}chưa đọc được ${post.unread ? 'bài từ ad code trước khi nhập mã: server nhập mã rồi mới kiểm, không đúng bài hoặc không phải video thì dừng, không tạo gì' : 'định dạng bài'}.`);
    if (post.authEnd && post.authEnd < endMs) warnings.push(`${where}ủy quyền bài ${post.itemId} hết hạn ${utcText(post.authEnd)} UTC, trước khi bài ngừng chạy{rule:ad_code}.`);
  };

  for (const [i, it] of items.entries()) {
    const where = items.length > 1 ? `Bài ${i + 1}: ` : '';
    const post = await resolvePost(client, it, { fetchImpl, now });

    // ---- gắn bài vào ad group có sẵn ----
    if (it.adgroupId) {
      const t = await client.fetchTarget('adgroup', it.adgroupId);
      const count = (await client.listChildren('ad', [t.campaign_id])).filter((a) => String(a.adgroup_id) === t.id).length;
      if (count) throw new GuardError('ADGROUP_HAS_AD', `${where}ad group ${t.id} đã có ${count} ad: mỗi bài một ad group, không thay bài{rule:structure}.`);
      checkPost(where, post, monthEnd);
      const { id, type, name, budget, budget_mode, create_time, ...parent } = t;
      if (post.auth) auth.push(authOp(cfg, parent, post));
      rest.push(adOp(cfg, { parent, adgroupId: id, adgroupName: name, post }));
      continue;
    }

    // ---- tên, lịch chạy ----
    const { parts, spec } = campaignSpec(gcfg, it.campaignName);
    const shape = cfg.naming;
    if (Number(parts[shape.year]) !== start.y || shape.months.indexOf(parts[shape.month]) + 1 !== start.m) {
      throw new Error(`${where}tên campaign ghi ${parts[shape.month]} ${parts[shape.year]} nhưng bài bắt đầu chạy tháng ${pad(start.m)}/${start.y} (giờ VN). Sửa tên theo tháng chạy hoặc hỏi người dùng.`);
    }
    const ag = adgroupSpec(gcfg, it.campaignName, it.adgroupName);
    if (post.type && pa.formats[post.type] && pa.formats[post.type] !== ag.format) throw new Error(`${where}bài là ${post.type} nhưng tên ad group ghi format ${ag.format}.`);
    const end = endOf(it.endDate, start);
    if (end && end.d === start.d && !it.lastDayConfirmed) {
      throw new Error(`${where}bài có ngày dừng ${it.endDate} chỉ còn chạy đúng ngày cuối{rule:short_run}. Hỏi người dùng có chắc chắn set không, DỪNG chờ trả lời; đồng ý rõ ràng mới gọi lại với last_day_confirmed = true.`);
    }
    checkPost(where, post, end?.ms ?? monthEnd);

    // ---- campaign có sẵn hay tạo mới ----
    let camp = camps.get(it.campaignName);
    const mode = it.campaignId ?? (it.newCampaign ? 'new' : null);
    if (camp && mode !== camp.mode) throw new Error(`${where}các bài cùng tên campaign phải vào cùng một campaign: tách thành đề xuất riêng.`);
    if (!camp) {
      if (it.campaignId && it.newCampaign) throw new Error(`${where}chỉ chọn một: campaign_id hoặc new_campaign.`);
      const found = (await campaigns()).filter((c) => c.campaign_name === it.campaignName);
      if (it.campaignId && !found.some((c) => String(c.campaign_id) === it.campaignId)) throw new Error(`${where}campaign ${it.campaignId} không có trên tài khoản hoặc không mang tên ${it.campaignName}.`);
      if (found.length > 1 && !it.campaignId && !it.newCampaign) {
        throw new Error(`${where}có ${found.length} campaign cùng tên: ${found.map((c) => `${c.campaign_id} (${c.operation_status === 'ENABLE' ? 'bật' : 'tắt'})`).join(', ')}. Hỏi người dùng chọn rồi gọi lại với campaign_id.`);
      }
      const id = it.newCampaign ? null : it.campaignId ?? (found[0] ? String(found[0].campaign_id) : null);
      camp = { mode, name: it.campaignName, adgroups: [], duplicate: found.length > 0, noRowOk: false };
      if (id) {
        const t = await client.fetchTarget('campaign', id);
        camp.existing = t;
        const { budget, budget_mode, create_time, ...parent } = t;
        camp.parent = parent;
        camp.posts = new Set((await client.listChildren('ad', [id])).filter((a) => a.operation_status !== 'DELETE').flatMap((a) => [String(a.tiktok_item_id ?? ''), String(a.ad_name)]));
        if (t.status !== 'ENABLE') warnings.push(`Campaign ${id} đang tắt: bài mới chưa chạy cho đến khi bật campaign.`);
      } else {
        camp.ref = newRef('campaign');
        camp.parent = { campaign_id: `$ref:${camp.ref}`, campaign_name: it.campaignName, account_id: cfg.accountId, automation: 'MANUAL', objective_type: spec.objectiveType, campaign_cbo: false };
      }
      camps.set(it.campaignName, camp);
    }
    if (camp.posts?.has(post.itemId)) warnings.push(`${where}bài ${post.itemId} đã có ad trong campaign ${camp.existing.id}: kiểm tra có set trùng không.`);
    camp.noRowOk ||= it.noBudgetRowConfirmed === true;

    // ---- ngân sách ngày ----
    const frac = start.nextDay ? 1 : (24 - start.h - start.mi / 60) / 24;
    const hint = suggestDailyBudget(sg, { y: start.y, m: start.m, startDay: start.d, endDay: end?.d ?? null, firstDayFraction: frac });
    const daily = it.dailyBudget ? parseVnd(it.dailyBudget, 'ngân sách ngày') : hint.amount;
    const effDays = end ? end.d - start.d + frac : daysInMonth - start.d + frac;
    if (it.dailyBudget) notes.push(`${where}ngân sách ngày ${formatVnd(daily)} theo người dùng nêu${daily === hint.amount ? '' : ` (rule gợi ý ${formatVnd(hint.amount)})`}.`);
    else if (hint.kind === 'catch_up') notes.push(`${where}ngân sách ngày ${formatVnd(daily)} để bắt kịp bài chạy từ đầu tháng{rule:daily_budget}, hạ dần về ${formatVnd(sg.base)}${hint.reached ? ` sau khoảng ${hint.catchUpDays} ngày` : '; không kịp bắt kịp trong tháng'}.`);
    else notes.push(`${where}ngân sách ngày ${formatVnd(daily)}{rule:daily_budget}.`);
    if (end) {
      const total = Math.round(daily * effDays);
      if (total > sg.shortMaxTotal) warnings.push(`${where}bài chạy ${end.d - start.d + 1} ngày, dự kiến chi ${formatVnd(total)}, vượt mức mong muốn ${formatVnd(sg.shortMaxTotal)}{rule:short_run}.`);
      else if (total < sg.shortTarget) notes.push(`${where}dự kiến chi ${formatVnd(total)}, chưa tới ${formatVnd(sg.shortTarget)}: chấp nhận.`);
    }

    const ref = newRef('adgroup');
    if (camp.adgroups.some((a) => a.params.adgroup_name === it.adgroupName)) notes.push(`${where}trùng tên ad group với bài khác trong đề xuất: TikTok vẫn cho phép.`);
    const op = guarded(cfg, {
      ref,
      method: 'POST',
      path: '/adgroup/create/',
      params: {
        campaign_id: camp.parent.campaign_id,
        adgroup_name: it.adgroupName,
        ...ag.params,
        budget_mode: 'BUDGET_MODE_DAY',
        budget: daily,
        schedule_type: end ? 'SCHEDULE_START_END' : 'SCHEDULE_FROM_NOW',
        schedule_start_time: utcText(start.ms),
        ...(end ? { schedule_end_time: utcText(end.ms) } : {}),
        operation_status: cfg.createStatus,
        request_id: requestId(),
      },
      target: { ...camp.parent, type: 'adgroup', id: null, name: it.adgroupName, location_names: pa.locations[it.adgroupName.split('|')[pa.adgroupName.location]].map((p) => p.name) },
      summary: { action: 'Tạo', object: `Ad group "${it.adgroupName}"`, field: 'budget', old: '', new: `${formatVnd(daily)}/ngày`, note: `bài ${post.itemId}` },
    });
    camp.adgroups.push({ params: op.params, daily, effDays });
    if (post.auth) auth.push(authOp(cfg, camp.parent, post));
    camp.ops = [...(camp.ops ?? []), op, adOp(cfg, { parent: camp.parent, adgroupId: `$ref:${ref}`, adgroupName: it.adgroupName, post })];
  }

  // ---- ngân sách tổng và Total limit theo từng campaign ----
  const plan = newPlan(cfg, 'post-ads', '');
  plan.budgets = [];
  const limits = [];
  const rowUsers = new Map();
  for (const camp of camps.values()) {
    const found = lookup ? await lookup(camp.name, { now }) : { campaign: camp.name, found: false, reason: 'unavailable', detail: 'Chưa cấu hình file ngân sách.' };
    if (!found.found) {
      if (!camp.noRowOk) {
        throw new Error(`Campaign ${camp.name} không có trong bảng ngân sách${found.detail ? ` (${found.detail})` : ''}{rule:budget_row}. Hỏi người dùng có chắc chắn tạo không, DỪNG chờ trả lời; đồng ý rõ ràng mới gọi lại với no_budget_row_confirmed = true.`);
      }
      warnings.push(`Campaign ${camp.name} không có dòng ngân sách, tạo theo xác nhận của người dùng: không đặt Total limit.`);
    }
    const b = sheetOps.length ? budgetAfterSheetOps(found, sheetOps, cfg.budgetSheet.budgetColumns) : found;
    plan.budgets.push(b);
    if (b.found) {
      if (rowUsers.has(b.row)) throw new Error(`Hai campaign ${rowUsers.get(b.row)} và ${camp.name} dùng chung dòng ngân sách ${b.row}: lập từng đề xuất riêng để chia Total limit đúng.`);
      rowUsers.set(b.row, camp.name);
      if (b.total <= 0) warnings.push(`Ngân sách tổng của dòng ${b.row} là ${formatVnd(b.total)}.`);
      else if (b.spent !== null && b.spent > b.total) warnings.push(`Dòng ${b.row} đã chi ${formatVnd(b.spent)}, vượt ngân sách tổng ${formatVnd(b.total)}.`);
    }
    const a = allocateTotalLimits(b, { rule: pa.totalLimit, targetId: camp.existing?.id, newCampaign: !camp.existing });
    warnings.push(...a.warnings);
    for (const l of a.limits) limits.push(await limitOp(client, cfg, l));
    if (!camp.existing) {
      const params = {
        campaign_name: camp.name,
        objective_type: camp.parent.objective_type,
        ...(a.newLimit ? { budget_mode: 'BUDGET_MODE_TOTAL', budget: a.newLimit } : { budget_mode: 'BUDGET_MODE_INFINITE' }),
        operation_status: cfg.createStatus,
        request_id: requestId(),
      };
      rest.push(
        guarded(cfg, {
          ref: camp.ref,
          method: 'POST',
          path: '/campaign/create/',
          params,
          target: { ...camp.parent, type: 'campaign', id: null, name: camp.name, allow_duplicate: camp.duplicate },
          summary: { action: 'Tạo', object: `Campaign "${camp.name}"`, field: 'budget', old: '', new: a.newLimit ? `Total limit ${formatVnd(a.newLimit)}` : 'không có Total limit', note: '' },
        })
      );
    }
    rest.push(...camp.ops);

    // ---- đủ ngân sách cho số bài không (chỉ cảnh báo) ----
    if (b.found && b.total > 0 && b.spent !== null) {
      const on = b.campaigns.filter((c) => c.status === 'ENABLE').map((c) => c.id);
      const live = (on.length ? await client.listChildren('adgroup', on) : []).map(normalizeAdgroup).filter((g) => g.on && g.daily && (g.endMs === null || g.endMs > now));
      const today = vnParts(now);
      const left = daysInMonth - (today.m === start.m ? today.d : 1) + 1;
      const old = live.reduce((x, g) => x + g.daily * (g.endMs === null ? left : Math.min(left, Math.ceil((g.endMs - now) / 86_400_000))), 0);
      const projected = Math.round(b.spent + old + camp.adgroups.reduce((x, g) => x + g.daily * g.effDays, 0));
      if (projected > b.total) {
        const room = Math.max(0, Math.floor((b.total - b.spent - old) / (sg.base * (daysInMonth - start.d + 1))));
        warnings.push(`Dự kiến đến cuối tháng chi ${formatVnd(projected)}, vượt ngân sách tổng ${formatVnd(b.total)} của dòng ${b.row}{rule:enough_budget}. Phần còn lại đủ thêm khoảng ${room} video chạy ${formatVnd(sg.base)}/ngày.`);
      }
    }
  }

  // ---- dòng ngân sách bị đổi mà không có bài nào trong đề xuất: vẫn cập nhật Total limit ----
  if (budgetPlan) {
    const extra = await addTotalLimitsToSheetPlan({ ...structuredClone(budgetPlan), budgets: [] }, { client, cfg, lookup, now, skipRows: new Set(rowUsers.keys()) });
    limits.push(...extra.ops.filter((o) => o.method !== 'SHEET'));
    plan.budgets.push(...extra.budgets);
    warnings.push(...extra.warnings);
    plan.sheet = budgetPlan.sheet;
  }
  if (cfg.createStatus !== 'ENABLE') notes.push('Tạo ở trạng thái tắt: bật bằng plan_set_status hoặc trên TikTok Ads Manager.');
  if (camps.size) for (const x of pa.manualAfterCreate) warnings.push(`Server không đặt được qua API, cần kiểm tra tay sau khi tạo: ${x}.`);

  plan.ops = [...sheetOps, ...auth, ...limits, ...rest];
  const made = [...camps.values()].filter((c) => !c.existing).length;
  plan.description = `Chạy ${items.length} bài${made ? `, tạo ${made} campaign mới` : ''}${sheetOps.length ? ', kèm đổi ngân sách trong sheet' : ''}`;
  plan.warnings = [...new Set(warnings)];
  plan.notes = notes;
  return finalizePlan(plan, cfg);
}
