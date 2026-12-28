// Apply một plan đã được NGƯỜI duyệt (docs/02-kien-truc.md mục 3).
// Thứ tự: kill switch → giới hạn/ngày → chuyển approved→applying (nguyên tử, kiểm hash + hạn) →
// preflight (đọc lại sheet ngân sách và TikTok + chạy lại guard mọi op) → ghi sheet (nếu có, một lệnh) → gửi TikTok tuần tự,
// kiểm kill switch trước TỪNG bước, dừng ở lỗi đầu tiên. Sheet ghi lỗi thì không gửi gì lên TikTok.

import { assertWriteAllowed, GuardError, HaltError } from '../guard/index.js';
import { guardConfig } from '../config.js';
import { STATUS, planHash, validatePlanStructure, effectiveStatus, sheetOpsOf, adsOpsOf } from './plans.js';
import { sheetPreflight } from './budgetsheet.js';
import { startOfDayVN } from '../format.js';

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
  const base = { plan_id: planId, plan_sha256: plan.sha256 };

  const sheetOps = sheetOpsOf(plan); // luôn đứng đầu plan
  const adsOps = adsOpsOf(plan);
  const k = sheetOps.length; // op TikTok thứ j nằm ở vị trí k + j trong plan
  const nothingSent = [k ? 'chưa ghi gì vào sheet' : '', adsOps.length ? 'chưa gửi gì lên TikTok' : ''].filter(Boolean).join(', ');

  // ---- Preflight: đọc lại sheet và TikTok, chạy lại toàn bộ guard với dữ liệu MỚI. Có lỗi thì không ghi gì cả. ----
  const gcfg = guardConfig(cfg);
  const targets = [];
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
      const target = await client.fetchTarget(op.target.type, op.target.id);
      assertWriteAllowed({ method: op.method, path: op.path, params: op.params }, { config: gcfg, target });
      targets[j] = target;
    } catch (e) {
      problems.push(`#${k + j + 1}: ${e.message}`);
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
    // Đọc lại để xác nhận: ô nào lệch thì ghi vào kết quả, không ghi lại.
    try {
      const again = sheetOps.map((o) => ({ ...o, params: { ...o.params, old: o.params.new } }));
      const mismatch = (await sheetPreflight(sheets.read, cfg, { ...plan, ops: again }, now())).filter((p) => /đã đổi từ/.test(p));
      if (mismatch.length) verify = mismatch;
    } catch {
      verify = ['Đã ghi sheet nhưng không đọc lại được để xác nhận.'];
    }
  }
  for (const [j, op] of adsOps.entries()) {
    const i = k + j;
    const entry = { ...base, event: 'op', op_index: i + 1, method: op.method, endpoint: op.path };
    try {
      await assertNotHalted(store); // kill switch bật giữa chừng => dừng ngay
      const res = await client.postGuarded(op.path, op.params, { target: targets[j] });
      await store.appendAction({ ...entry, payload: op.params, result: { ok: true, response: res } });
      done.push({ n: i + 1, id: op.target.id, what: op.summary?.object ?? op.path });
    } catch (e) {
      await store.appendAction({ ...entry, payload: op.params, result: { ok: false, error: e.message, code: e.code } });
      return stop(i + 1, e.message);
    }
  }
  await store.updatePlan(planId, (r) => ({ ...r, status: STATUS.DONE, result: { done, ...(verify ? { verify } : {}) } }));
  await store.appendAction({ ...base, event: 'plan_done', ...(verify ? { verify } : {}) });
  return { ok: true, status: STATUS.DONE, done, total: plan.ops.length, ...(verify ? { verify } : {}) };
}
