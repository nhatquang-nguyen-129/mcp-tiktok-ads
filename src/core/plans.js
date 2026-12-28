// Lập plan: chỉ ĐỌC từ TikTok, sinh bản ghi plan và lưu vào kho. Không có lệnh ghi lên TikTok nào ở đây.
// Cấu trúc bản ghi: docs/02-kien-truc.md mục 3.

import { createHash, randomBytes } from 'node:crypto';
import { assertWriteAllowed, STATUSES, statusEndpoint } from '../guard/index.js';
import { guardConfig } from '../config.js';
import { resolveRuleRefs } from '../agent-config.js';

export const SCHEMA_VERSION = 1;
export const STATUS = Object.freeze({
  PENDING: 'pending_approval',
  APPROVED: 'approved',
  APPLYING: 'applying',
  DONE: 'done',
  STOPPED: 'stopped',
  REJECTED: 'rejected',
  EXPIRED: 'expired',
});
export const FINAL_STATUSES = Object.freeze([STATUS.DONE, STATUS.STOPPED, STATUS.REJECTED, STATUS.EXPIRED]);

export const TYPE_LABEL = Object.freeze({ campaign: 'Campaign', adgroup: 'Ad group', ad: 'Ad' });

// ---------- băm chuẩn hoá ----------
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v)
      .filter((k) => v[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

/** Băm phần quyết định việc sẽ gửi lên TikTok. Đổi bất kỳ trường nào trong đây => hash khác => không apply được. */
export function planHash(record) {
  const body = {
    schema_version: record.schema_version,
    context: record.context,
    policy_version: record.policy_version,
    account_id: record.account_id,
    action: record.action,
    ops: record.ops,
  };
  return createHash('sha256').update(canonical(body)).digest('hex');
}

/** Op ghi sheet ngân sách (luôn đứng đầu plan) và op gửi TikTok (sau đó). */
export const sheetOpsOf = (plan) => (plan?.ops ?? []).filter((o) => o.method === 'SHEET');
export const adsOpsOf = (plan) => (plan?.ops ?? []).filter((o) => o.method !== 'SHEET');

/**
 * Kiểm tra cấu trúc: các op SHEET (ghi sheet ngân sách, cùng một tab) đứng đầu, sau đó các op POST gửi TikTok.
 * Dùng cho cả lúc lập plan và lúc apply.
 */
export function validatePlanStructure(plan, cfg) {
  if (!plan || plan.schema_version !== SCHEMA_VERSION || !Array.isArray(plan.ops) || plan.ops.length === 0) throw new Error('Plan sai định dạng.');
  if (String(plan.account_id) !== cfg.accountId) throw new Error('Plan dành cho tài khoản quảng cáo khác cấu hình hiện tại.');
  const firstAds = plan.ops.findIndex((o) => o.method !== 'SHEET');
  const sheetEnd = firstAds === -1 ? plan.ops.length : firstAds;
  plan.ops.forEach((op, i) => {
    if (i < sheetEnd) {
      const p = op.params;
      if (!p || typeof p.tab !== 'string' || !Number.isInteger(p.row) || typeof p.column !== 'string' || !/^[A-Z]+\d+$/.test(p.a1 ?? '')) throw new Error(`Op #${i + 1} sai định dạng.`);
      if (p.tab !== plan.ops[0].params.tab) throw new Error('Các ô sheet của một plan phải cùng một tab.');
      return;
    }
    if (op.method !== 'POST' || typeof op.path !== 'string' || !op.params || !op.target?.id || !op.target?.type) throw new Error(`Op #${i + 1} sai định dạng.`);
  });
}

/** Bước cuối của mọi plan_*: thay {rule:<khoá>} bằng mã rule của business (agent.json rule_refs) rồi kiểm tra cấu trúc. */
export function finalizePlan(plan, cfg) {
  const refs = cfg.agent?.refs ?? {};
  for (const k of ['description', 'warnings', 'notes', 'budgets', 'ops']) if (plan[k] !== undefined) plan[k] = resolveRuleRefs(plan[k], refs);
  validatePlanStructure(plan, cfg);
  return plan;
}

export function newPlan(cfg, action, description) {
  return {
    schema_version: SCHEMA_VERSION,
    context: cfg.label,
    policy_version: cfg.policyVersion,
    account_id: cfg.accountId,
    api_version: cfg.apiVersion,
    action,
    description,
    ops: [],
    warnings: [],
  };
}

// ---------- set-status ----------
export async function buildSetStatusPlan(client, cfg, level, status, ids) {
  if (!STATUSES.includes(status)) throw new Error(`status phải là ${STATUSES.join(' hoặc ')}.`);
  if (!Array.isArray(ids) || !ids.length) throw new Error('Thiếu ID.');
  const ep = statusEndpoint(level);
  if (!ep) throw new Error('level phải là campaign | adgroup | ad');
  const uniq = [...new Set(ids.map(String))];
  const plan = newPlan(cfg, 'set-status', `Đổi trạng thái ${uniq.length} ${TYPE_LABEL[level]} → ${status}`);
  for (const id of uniq) {
    const t = await client.fetchTarget(level, id);
    const op = { method: 'POST', path: ep.path, params: { [ep.idsKey]: [t.id], operation_status: status }, target: t };
    assertWriteAllowed(op, { config: guardConfig(cfg), target: t });
    op.summary = {
      action: status === 'ENABLE' ? 'Bật' : 'Tắt',
      object: `${TYPE_LABEL[level]} "${t.name}" (${t.id})`,
      field: 'operation_status',
      old: t.status,
      new: status,
      note: t.status === status ? 'đã ở trạng thái này' : '',
    };
    plan.ops.push(op);
  }
  return finalizePlan(plan, cfg);
}

// ---------- bản ghi plan ----------
export function newPlanId(nowMs = Date.now()) {
  const ts = new Date(nowMs).toISOString().replace(/[-:]/g, '').slice(0, 15); // 20261222T091500
  return `pl_${ts}_${randomBytes(6).toString('hex')}`;
}

/** Hoàn tất bản ghi plan (trạng thái chờ duyệt) và lưu vào kho. */
export async function savePlan(store, cfg, plan, { requestedBy, via = 'mcp', now = Date.now() } = {}) {
  const record = {
    plan_id: newPlanId(now),
    ...plan,
    status: STATUS.PENDING,
    created_at: new Date(now).toISOString(),
    created_via: via,
    requested_by: requestedBy || null,
    expires_at: new Date(now + cfg.planTtlMinutes * 60_000).toISOString(),
    approval: null,
    apply_started_at: null,
    result: null,
  };
  record.sha256 = planHash(record);
  await store.createPlan(record);
  await store.appendAction({ event: 'plan_created', plan_id: record.plan_id, plan_sha256: record.sha256, by: record.requested_by });
  return record;
}

/** Trạng thái hiệu lực (plan chưa ở trạng thái cuối mà quá hạn thì coi là expired). */
export function effectiveStatus(record, now = Date.now()) {
  if (FINAL_STATUSES.includes(record.status) || record.status === STATUS.APPLYING) return record.status;
  return Date.parse(record.expires_at) <= now ? STATUS.EXPIRED : record.status;
}

/** Người duyệt plan (chỉ gọi từ trang /approve sau khi đăng nhập Google). */
export async function approvePlan(store, planId, { by, sha256, now = Date.now() }) {
  if (!by) throw new Error('Thiếu người duyệt.');
  const rec = await store.updatePlan(planId, (r) => {
    const st = effectiveStatus(r, now);
    if (st !== STATUS.PENDING) throw new Error(`Plan đang ở trạng thái ${st}, không duyệt được.`);
    if (planHash(r) !== r.sha256) throw new Error('Nội dung plan không khớp mã băm lúc tạo. Không duyệt.');
    if (sha256 !== r.sha256) throw new Error('Mã băm trên trang duyệt không khớp plan hiện tại (plan đã đổi?). Tải lại trang.');
    return { ...r, status: STATUS.APPROVED, approval: { by, at: new Date(now).toISOString(), sha256: r.sha256 } };
  });
  await store.appendAction({ event: 'plan_approved', plan_id: planId, plan_sha256: rec.sha256, by });
  return rec;
}

export async function rejectPlan(store, planId, { by, now = Date.now() }) {
  const rec = await store.updatePlan(planId, (r) => {
    const st = effectiveStatus(r, now);
    if (st !== STATUS.PENDING && st !== STATUS.APPROVED) throw new Error(`Plan đang ở trạng thái ${st}, không từ chối được.`);
    return { ...r, status: STATUS.REJECTED, result: { rejected_by: by, at: new Date(now).toISOString() } };
  });
  await store.appendAction({ event: 'plan_rejected_by_human', plan_id: planId, by });
  return rec;
}
