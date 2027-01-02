// Total limit của campaign TikTok theo ngân sách tổng trong sheet (vai trò như spending limit của Facebook).
// Ngân sách không bao giờ chặn plan: không đặt được thì cảnh báo và nêu việc phải làm tay.

import { assertWriteAllowed, formatVnd } from '../guard/index.js';
import { guardConfig } from '../config.js';
import { matchOfName, parseMonthArg } from './budgetsheet.js';
import { newPlan, finalizePlan, sheetOpsOf, objLabel } from './plans.js';

/**
 * Chia Total limit cho các campaign cùng một dòng ngân sách. Hàm thuần.
 *   - camp đang tắt: tính theo số đã chi; camp đang bật: tính theo Total limit, chưa có limit thì theo số đã chi;
 *   - camp mới trong plan (newCampaign), không có thì camp đang bật tạo gần nhất, nhận phần còn lại của ngân sách tổng;
 *   - API chỉ sửa được camp đã có Total limit và đặt ngân sách ở ad group; camp khác thì nhắc đặt tay.
 * b: kết quả tra ngân sách. rule: post-ads.json total_limit. targetId: camp plan thêm ad group vào, coi như đang bật.
 * Trả { limits: [{ id, old, new }], newLimit: số | null, warnings }.
 */
export function allocateTotalLimits(b, { rule, targetId = null, newCampaign = false } = {}) {
  const out = { limits: [], newLimit: null, warnings: [] };
  if (!b?.found) return out;
  if (b.spent === null) {
    out.warnings.push('Chưa đọc được số đã chi trên TikTok: không tính được Total limit, không đặt.');
    return out;
  }
  const camps = b.campaigns.map((c) => ({ ...c, on: c.status === 'ENABLE' || c.id === String(targetId ?? '') }));
  const running = camps.filter((c) => c.on).sort((a, z) => String(a.create_time).localeCompare(String(z.create_time)) || a.id.localeCompare(z.id));
  const newest = newCampaign ? null : running.at(-1) ?? null;
  let used = camps.filter((c) => !c.on).reduce((a, c) => a + c.spent, 0);
  for (const c of running) {
    if (c === newest) continue;
    used += c.limit || c.spent;
    if (!c.limit) out.warnings.push(`Campaign ${c.id} đang bật, chưa có Total limit: API không thêm được, đặt tay trên TikTok Ads Manager.`);
  }
  const left = b.total - used;
  if (newCampaign) {
    if (left >= rule.min) out.newLimit = left;
    else out.warnings.push(`Phần còn lại cho campaign mới là ${formatVnd(left)}, dưới mức tối thiểu ${formatVnd(rule.min)}: campaign tạo KHÔNG có Total limit và sau này API không thêm được. Nên bổ sung ngân sách trước, hoặc đặt tay.`);
    return out;
  }
  if (!newest || newest.limit === left) return out;
  const editable = newest.limit > 0 && newest.cbo === false && newest.automation === 'MANUAL';
  const floor = Math.max(rule.min, Math.ceil((newest.spent * rule.overSpentPct) / 100));
  const now = newest.limit ? formatVnd(newest.limit) : 'chưa đặt';
  if (left < floor) out.warnings.push(`Total limit theo ngân sách của campaign ${newest.id} là ${formatVnd(left)}, thấp hơn mức đặt được ${formatVnd(floor)} (đã chi ${formatVnd(newest.spent)}): giữ nguyên ${now}. Muốn đổi thì ngân sách tổng phải tăng thêm ít nhất ${formatVnd(floor - left)}.`);
  else if (!editable) out.warnings.push(`Total limit của campaign ${newest.id} nên là ${formatVnd(left)} (hiện ${now}) nhưng API không đổi được camp loại này: đặt tay trên TikTok Ads Manager.`);
  else out.limits.push({ id: newest.id, old: newest.limit, new: left });
  return out;
}

/** Ngân sách của dòng sau khi áp các ô của plan ghi sheet. Không đụng dòng này => trả nguyên. */
export function budgetAfterSheetOps(b, ops, columns) {
  const kindOf = Object.fromEntries(Object.entries(columns).map(([k, c]) => [c, k]));
  const mine = ops.filter((o) => b.found && o.params.tab === b.tab && o.params.row === b.row);
  if (!mine.length) return b;
  const cells = { initial: b.initial, adjusted: b.adjusted, additional: b.additional };
  for (const o of mine) cells[kindOf[o.params.column]] = o.params.new;
  const total = cells.initial + cells.adjusted + cells.additional;
  return { ...b, ...cells, total, total_before: b.total, remaining: b.spent === null ? null : total - b.spent };
}

/** Thao tác đổi Total limit của một campaign có sẵn, đã qua guard. */
export async function limitOp(client, cfg, l) {
  const target = await client.fetchTarget('campaign', l.id);
  const op = { method: 'POST', path: '/campaign/update/', params: { campaign_id: target.id, budget: l.new }, target };
  assertWriteAllowed(op, { config: guardConfig(cfg), target });
  op.summary = { action: 'Đổi Total limit', object: objLabel(target), field: 'budget', old: formatVnd(l.old), new: formatVnd(l.new), note: 'theo ngân sách tổng{rule:total_limit}' };
  return op;
}

/** campaignId: một campaign bất kỳ của dòng ngân sách. */
export async function buildTotalLimitPlan(client, cfg, campaignId, lookup, { now = Date.now() } = {}) {
  if (!lookup) throw new Error('Chưa cấu hình file ngân sách: không tính được Total limit.');
  if (!cfg.postAds) throw new Error('Chưa có post-ads.json: không có mức tối thiểu của Total limit.');
  const t = await client.fetchTarget('campaign', campaignId);
  const b = await lookup(t.name, { now });
  if (!b.found) throw new Error(`Không tìm thấy dòng ngân sách của ${t.name}. ${b.detail ?? ''}`.trim());
  const a = allocateTotalLimits(b, { rule: cfg.postAds.totalLimit });
  if (!a.limits.length) throw new Error(`Không có Total limit nào cần đổi qua API (ngân sách tổng ${formatVnd(b.total)}, dòng ${b.row}).${a.warnings.length ? ` Lưu ý: ${a.warnings.join(' ')}` : ''}`);
  const plan = newPlan(cfg, 'total-limit', `Cập nhật Total limit theo ngân sách tổng ${formatVnd(b.total)} (tab ${b.tab}, dòng ${b.row})`);
  for (const l of a.limits) plan.ops.push(await limitOp(client, cfg, l));
  plan.budgets = [b];
  plan.warnings.push(...a.warnings);
  return finalizePlan(plan, cfg);
}

/**
 * Plan ghi sheet: thêm thao tác đổi Total limit của campaign thuộc các dòng bị đổi, tính theo tổng SAU khi ghi.
 * Không đổi được thì chỉ cảnh báo, plan vẫn ghi sheet. skipRows: các dòng plan chạy bài đã tính.
 */
export async function addTotalLimitsToSheetPlan(plan, { client, cfg, lookup, now = Date.now(), skipRows = new Set() }) {
  const cells = sheetOpsOf(plan);
  const conf = cfg.budgetSheet;
  const rows = new Map(cells.filter((o) => !skipRows.has(o.params.row)).map((o) => [o.params.row, conf.match.map((x) => o.key?.[x.column] ?? '').join('|')]));
  if (!rows.size) return plan;
  if (!cfg.allowCreate || !cfg.postAds || !lookup || !client) {
    plan.warnings.push('Total limit trên TikTok không tự đổi theo sheet{rule:total_limit}: sửa tay nếu cần.');
    return finalizePlan(plan, cfg);
  }
  const ym = parseMonthArg(plan.sheet.month, now);
  let camps;
  try {
    camps = await client.listCampaigns();
  } catch (e) {
    plan.warnings.push(`Không đọc được campaign trên TikTok (${e.message}): plan chỉ ghi sheet, đổi Total limit sau bằng plan_total_limit.`);
    return finalizePlan(plan, cfg);
  }
  plan.budgets ??= [];
  for (const [row, match] of rows) {
    const mine = camps.find((c) => matchOfName(conf, c.campaign_name, ym) === match);
    if (!mine) continue; // dòng chưa có campaign
    try {
      const b = await lookup(mine.campaign_name, { now });
      if (!b.found || b.row !== row) throw new Error(b.detail ?? 'không khớp dòng ngân sách');
      const after = budgetAfterSheetOps(b, cells, conf.budgetColumns);
      plan.budgets.push(after);
      const a = allocateTotalLimits(after, { rule: cfg.postAds.totalLimit });
      plan.warnings.push(...a.warnings);
      for (const l of a.limits) plan.ops.push(await limitOp(client, cfg, l));
    } catch (e) {
      plan.warnings.push(`Dòng ${row}: không đổi được Total limit (${e.message}).`);
    }
  }
  return finalizePlan(plan, cfg);
}
