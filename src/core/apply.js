// Apply một plan đã được NGƯỜI duyệt (docs/02-kien-truc.md mục 3).
// Thứ tự: kill switch → giới hạn/ngày → chuyển approved→applying (nguyên tử, kiểm hash + hạn) →
// preflight (đọc lại sheet ngân sách và TikTok + chạy lại guard mọi op) → ghi sheet (nếu có, một lệnh) → gửi TikTok tuần tự,
// kiểm kill switch trước TỪNG bước, dừng ở lỗi đầu tiên. Sheet ghi lỗi thì không gửi gì lên TikTok.

import { assertWriteAllowed, isCreate, formatVnd, GuardError, HaltError } from '../guard/index.js';
import { guardConfig } from '../config.js';
import { STATUS, planHash, validatePlanStructure, effectiveStatus, sheetOpsOf, adsOpsOf, resolveRefs } from './plans.js';
import { sparkInfo } from './readers.js';
import { resolveRuleText } from '../agent-config.js';
import { redact, registerSecret } from '../redact.js';
import { sheetPreflight } from './budgetsheet.js';
import { startOfDayVN, formatTimeVN } from '../format.js';

const isRef = (v) => typeof v === 'string' && v.startsWith('$ref:');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Ad code không được nằm trong nhật ký hay thông báo. */
const logParams = (op) => (op.params.auth_code ? { auth_code: '***' } : op.params);

/**
 * Đối tượng để guard xác minh, đọc MỚI từ TikTok ngay trước khi chạy. Thao tác tạo: đọc đối tượng cha; cha tạo trong cùng plan thì dùng
 * thông tin trong plan (ID thật điền sau khi tạo).
 */
async function freshTarget(client, op, ctx) {
  const t = op.target;
  if (!isCreate(op.path)) {
    const now = await client.fetchTarget(t.type, t.id);
    if (op.path === '/campaign/update/' || op.path === '/adgroup/budget/update/') {
      if (now.budget !== t.budget || now.budget_mode !== t.budget_mode) throw new Error(`Ngân sách đã đổi từ lúc lập plan (${formatVnd(t.budget)} → ${formatVnd(now.budget)}): lập plan mới.`);
      if (now.name !== t.name) throw new Error('Tên đã đổi từ lúc lập plan: lập plan mới.');
    }
    return now;
  }
  if (op.path === '/campaign/create/') {
    ctx.camps ??= await client.listCampaigns();
    if (!t.allow_duplicate && ctx.camps.some((c) => c.campaign_name === op.params.campaign_name && c.operation_status !== 'DELETE')) throw new Error(`Đã có campaign mang tên ${op.params.campaign_name} (tạo sau lúc lập plan): lập plan mới.`);
    return t;
  }
  if (op.path === '/ad/create/' && !isRef(t.adgroup_id)) {
    const g = await client.fetchTarget('adgroup', t.adgroup_id);
    const n = (await client.listChildren('ad', [g.campaign_id])).filter((a) => String(a.adgroup_id) === g.id).length;
    return { ...g, type: 'ad', id: null, name: t.name, adgroup_id: g.id, ad_count: n };
  }
  if (isRef(t.campaign_id)) return t;
  const c = await client.fetchTarget('campaign', t.campaign_id);
  if (c.name !== t.campaign_name) throw new Error(`Campaign ${c.id} đã đổi tên từ lúc lập plan: lập plan mới.`);
  return { ...t, account_id: c.account_id, automation: c.automation, objective_type: c.objective_type, campaign_cbo: c.campaign_cbo };
}

/** Sau khi TikTok nhận lệnh: lấy ID mới, hoặc đọc lại để chắc số đã đổi. Trả { id, note? }; không xác nhận được thì ném lỗi, plan dừng. */
async function confirm(client, cfg, op, params, res, now) {
  const created = { '/campaign/create/': res?.campaign_id, '/adgroup/create/': res?.adgroup_id, '/ad/create/': res?.ad_ids?.[0] };
  if (Object.hasOwn(created, op.path)) {
    const id = String(created[op.path] ?? '');
    if (!/^\d+$/.test(id)) throw new Error('TikTok nhận lệnh nhưng không trả ID.');
    return { id };
  }
  if (op.path === '/tt_video/authorize/') {
    let p = await sparkInfo(client, params.auth_code).catch(() => null);
    if (!p?.identityId) {
      await sleep(cfg.retryMs ?? 3000);
      p = await sparkInfo(client, params.auth_code);
    }
    if (p.itemId !== op.target.item_id) throw new Error(`ad code là của bài ${p.itemId ?? '?'}, khác bài ${op.target.item_id} trong link.`);
    if (p.type !== 'VIDEO') throw new Error(`bài ${p.itemId} là ${p.type ?? 'không rõ loại'}, không phải video.`);
    if (p.identityType !== 'AUTH_CODE' || !p.identityId) throw new Error(`TikTok trả identity loại ${p.identityType ?? '?'}, cần AUTH_CODE.`);
    if (p.authEnd !== null && p.authEnd <= now) throw new Error('ad code đã hết hạn.');
    return { id: p.identityId, note: p.authEnd === null ? null : `Ủy quyền bài ${p.itemId} có hạn đến ${formatTimeVN(new Date(p.authEnd).toISOString())}.` };
  }
  if (op.path === '/campaign/update/' || op.path === '/adgroup/budget/update/') {
    const want = params.campaign_name ?? params.budget?.[0]?.budget ?? params.budget;
    const read = async () => {
      const t = await client.fetchTarget(op.target.type, op.target.id);
      return params.campaign_name === undefined ? t.budget : t.name;
    };
    let got = await read();
    if (got !== want) {
      await sleep(cfg.retryMs ?? 3000); // TikTok có thể cập nhật chậm vài giây
      got = await read();
    }
    if (got !== want) throw new Error(`đọc lại thấy ${typeof got === 'number' ? formatVnd(got) : got}, khác giá trị vừa gửi.`);
  }
  return { id: op.target.id };
}

async function assertNotHalted(store) {
  const h = await store.getHalt();
  if (h?.on) {
    throw new HaltError(`ĐÃ DỪNG KHẨN CẤP (bật bởi ${h.by ?? '?'} lúc ${h.at ?? '?'}). Không gửi gì lên TikTok. Chỉ con người tắt được trên trang /halt.`);
  }
}

/**
 * Trả về { ok, status, done, failedAt?, error? }.
 * Lỗi trước khi gửi bất kỳ thao tác nào được ném ra (GuardError/HaltError/Error) và plan không đổi trạng thái,
 * trừ khi preflight guard từ chối (plan chuyển rejected).
 */
export async function applyPlan(store, client, cfg, planId, { by, now = () => Date.now(), sheets = null } = {}) {
  await assertNotHalted(store);
  if (sheetOpsOf(await store.getPlan(planId)).length && !sheets?.write) {
    throw new Error('Service chưa được cấu hình ghi file ngân sách (secret ID sheet, mục manage của budget-sheet.json, allow_write): không chạy được plan này.');
  }

  const applied = await store.countApplyStartsSince(startOfDayVN(now()));
  if (applied >= cfg.maxAppliesPerDay) {
    throw new GuardError('DAILY_LIMIT', `Hôm nay đã apply ${applied} plan, chạm giới hạn ${cfg.maxAppliesPerDay}/ngày. Để mai hoặc người dùng nâng MAX_APPLIES_PER_DAY.`);
  }

  // Chuyển trạng thái nguyên tử: hai lệnh apply cùng lúc thì chỉ một lệnh qua.
  const plan = await store.updatePlan(planId, (r) => {
    const st = effectiveStatus(r, now());
    if (st === STATUS.PENDING) throw new GuardError('NOT_APPROVED', 'Plan chưa được người duyệt. Người dùng phải bấm "Duyệt" trên trang duyệt trước.');
    if (st !== STATUS.APPROVED) throw new GuardError('PLAN_STATE', `Plan đang ở trạng thái ${st}. Không chạy lại; cần làm tiếp thì lập plan mới.`);
    const h = planHash(r);
    if (h !== r.sha256 || r.approval?.sha256 !== h) throw new GuardError('PLAN_TAMPERED', 'Nội dung plan không khớp mã băm lúc duyệt. Từ chối thực thi.');
    if (String(r.account_id) !== cfg.accountId) throw new GuardError('PLAN_ACCOUNT', 'Plan dành cho tài khoản quảng cáo khác cấu hình hiện tại.');
    if (r.context !== cfg.label) throw new GuardError('PLAN_CONTEXT', `Plan lập cho ${r.context}, service này phục vụ ${cfg.label}. Từ chối thực thi.`);
    if (r.policy_version !== cfg.policyVersion) {
      throw new GuardError('PLAN_POLICY', `Plan được kiểm tra theo bộ rule ${r.policy_version}, server đang chạy ${cfg.policyVersion}. Lập plan mới.`);
    }
    return { ...r, status: STATUS.APPLYING, apply_started_at: new Date(now()).toISOString(), apply_by: by ?? null };
  });
  validatePlanStructure(plan, cfg);
  for (const op of plan.ops) if (op.params?.auth_code) registerSecret(op.params.auth_code);
  const base = { plan_id: planId, plan_sha256: plan.sha256 };

  const sheetOps = sheetOpsOf(plan); // luôn đứng đầu plan
  const adsOps = adsOpsOf(plan);
  const k = sheetOps.length; // op TikTok thứ j nằm ở vị trí k + j trong plan
  const nothingSent = [k ? 'chưa ghi gì vào sheet' : '', adsOps.length ? 'chưa gửi gì lên TikTok' : ''].filter(Boolean).join(', ');

  // ---- Preflight: đọc lại sheet và TikTok, chạy lại toàn bộ guard với dữ liệu MỚI. Có lỗi thì không ghi gì cả. ----
  const gcfg = guardConfig(cfg);
  const targets = [];
  const ctx = {};
  const problems = [];
  if (k) {
    try {
      problems.push(...(await sheetPreflight(sheets.read, cfg, { ...plan, ops: sheetOps }, now())).map((p) => `Sheet: ${p}`));
    } catch (e) {
      problems.push(`Không đọc lại được file ngân sách: ${e.message}`);
    }
  }
  for (const [j, op] of adsOps.entries()) {
    try {
      const target = await freshTarget(client, op, ctx);
      assertWriteAllowed({ method: op.method, path: op.path, params: op.params }, { config: gcfg, target, allowRefs: true });
      // Giờ bắt đầu nằm ở quá khứ thì TikTok từ chối sau khi campaign đã tạo: dừng trước.
      if (op.params.schedule_start_time && Date.parse(`${op.params.schedule_start_time.replace(' ', 'T')}Z`) <= now()) throw new Error('Giờ bắt đầu chạy đã qua: lập plan mới.');
      targets[j] = target;
    } catch (e) {
      problems.push(redact(resolveRuleText(`#${k + j + 1}: ${e.message}`, cfg.agent?.refs)));
    }
  }
  if (problems.length) {
    await store.updatePlan(planId, (r) => ({ ...r, status: STATUS.REJECTED, result: { preflight_problems: problems } }));
    await store.appendAction({ ...base, event: 'plan_rejected', problems });
    throw new GuardError('PLAN_REJECTED', `Guard từ chối plan (${nothingSent}):\n  ${problems.join('\n  ')}`);
  }

  // ---- Thực thi ----
  await store.appendAction({ ...base, event: 'plan_start', ops: plan.ops.length, by: by ?? null, ...(k ? { budget_cells: k } : {}) });
  const done = [];
  const stop = async (failedAt, error) => {
    await store.updatePlan(planId, (r) => ({ ...r, status: STATUS.STOPPED, result: { done, failed_at: failedAt, error } }));
    await store.appendAction({ ...base, event: 'plan_stopped', at_op: failedAt });
    return { ok: false, status: STATUS.STOPPED, done, failedAt, error, total: plan.ops.length };
  };
  let verify = null;
  if (k) {
    try {
      await assertNotHalted(store);
      await sheets.write(sheetOps.map((o) => ({ tab: o.params.tab, a1: o.params.a1, value: o.params.new })));
    } catch (e) {
      await store.appendAction({ ...base, event: 'op', op_index: 1, method: 'SHEET', endpoint: 'budget_sheet', payload: sheetOps.map((o) => o.params), result: { ok: false, error: e.message, code: e.code } });
      return stop(1, e.message);
    }
    for (const [i, o] of sheetOps.entries()) {
      const cell = `${o.params.tab}!${o.params.a1}`;
      await store.appendAction({ ...base, event: 'op', op_index: i + 1, method: 'SHEET', endpoint: cell, payload: o.params, result: { ok: true } });
      done.push({ n: i + 1, id: cell, what: `${o.summary?.object ?? cell} · ${o.params.column} → ${o.params.new}` });
    }
    // Đọc lại để xác nhận: lệch hoặc không đọc được thì ghi vào kết quả, không ghi lại.
    try {
      const again = sheetOps.map((o) => ({ ...o, params: { ...o.params, old: o.params.new } }));
      const mismatch = (await sheetPreflight(sheets.read, cfg, { ...plan, ops: again }, now())).filter((p) => !/phân bổ đầu tháng chỉ ghi vào ô trống/.test(p)); // ô initial vừa ghi thì đương nhiên hết trống
      if (mismatch.length) verify = mismatch;
    } catch {
      verify = ['Đã ghi sheet nhưng không đọc lại được để xác nhận.'];
    }
    // Phần TikTok tính theo số mới của sheet: chưa xác nhận được thì không gửi.
    if (verify && adsOps.length) {
      await store.appendAction({ ...base, event: 'sheet_verify_failed', verify });
      const r = await stop(k + 1, `Đọc lại sheet sau khi ghi không khớp: ${verify.join(' ')} Chưa gửi gì lên TikTok; kiểm tra sheet rồi lập plan mới.`);
      await store.updatePlan(planId, (x) => ({ ...x, result: { ...x.result, verify } }));
      return { ...r, verify };
    }
  }
  const ids = new Map(); // ref → ID thật vừa tạo
  const notes = [];
  for (const [j, op] of adsOps.entries()) {
    const i = k + j;
    const entry = { ...base, event: 'op', op_index: i + 1, method: op.method, endpoint: op.path };
    let params;
    let res;
    try {
      await assertNotHalted(store); // kill switch bật giữa chừng => dừng ngay
      params = resolveRefs(op.params, ids);
      res = await client.postGuarded(op.path, params, { target: resolveRefs(targets[j], ids, { lenient: true }) });
    } catch (e) {
      const error = redact(resolveRuleText(e.message, cfg.agent?.refs));
      await store.appendAction({ ...entry, object_id: op.target.id, payload: logParams(op), result: { ok: false, error, code: e.code } });
      return stop(i + 1, error);
    }
    try {
      const r = await confirm(client, cfg, op, params, res, now());
      if (op.ref) ids.set(op.ref, r.id);
      if (r.note) notes.push(r.note);
      await store.appendAction({ ...entry, object_id: r.id, payload: logParams({ params }), result: { ok: true, response: op.params.auth_code ? null : res } });
      done.push({ n: i + 1, id: r.id, what: `${op.summary?.object ?? op.path}${op.ref && op.target.type !== 'post' ? ` (${r.id})` : ''}` });
    } catch (e) {
      const error = redact(`Đã gửi lệnh nhưng chưa xác nhận được: ${e.message} Kiểm tra trên TikTok Ads Manager trước khi làm tiếp.`);
      await store.appendAction({ ...entry, object_id: op.target.id, payload: logParams({ params }), result: { ok: true, unconfirmed: true, error } });
      return stop(i + 1, error);
    }
  }
  if (notes.length) verify = [...(verify ?? []), ...notes];
  await store.updatePlan(planId, (r) => ({ ...r, status: STATUS.DONE, result: { done, ...(verify ? { verify } : {}) } }));
  await store.appendAction({ ...base, event: 'plan_done', ...(verify ? { verify } : {}) });
  return { ok: true, status: STATUS.DONE, done, total: plan.ops.length, ...(verify ? { verify } : {}) };
}
