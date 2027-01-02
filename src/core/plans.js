// Lập plan: chỉ ĐỌC từ TikTok, sinh bản ghi plan và lưu vào kho. Không có lệnh ghi lên TikTok nào ở đây.
// Cấu trúc bản ghi: docs/02-kien-truc.md mục 3.

import { createHash, randomBytes } from 'node:crypto';
import { assertWriteAllowed, STATUSES, statusEndpoint, isCreate, parseVnd, formatVnd, GuardError } from '../guard/index.js';
import { guardConfig } from '../config.js';
import { resolveRuleRefs } from '../agent-config.js';
import { parseUtc } from '../format.js';
import { hoursSince } from './dailybudget.js';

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

export const TYPE_LABEL = Object.freeze({ campaign: 'Campaign', adgroup: 'Ad group', ad: 'Ad', post: 'Ad code' });
export const objLabel = (t) => `${TYPE_LABEL[t.type]} "${t.name}" (${t.id})`;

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

/** Mọi $ref:<khoá> trong một giá trị. */
function refsIn(v) {
  if (typeof v === 'string') return v.startsWith('$ref:') ? [v.slice(5)] : [];
  return v && typeof v === 'object' ? Object.values(v).flatMap(refsIn) : [];
}

/** Thay $ref:<khoá> bằng ID thật đã có. Thiếu => lỗi; lenient (chỉ dùng cho target) thì giữ nguyên, guard so target với payload nên vẫn an toàn. */
export function resolveRefs(v, ids, { lenient = false } = {}) {
  if (typeof v === 'string' && v.startsWith('$ref:')) {
    const id = ids.get(v.slice(5));
    if (!id && lenient) return v;
    if (!id) throw new Error('Thiếu ID của đối tượng phải tạo trước đó.');
    return id;
  }
  if (Array.isArray(v)) return v.map((x) => resolveRefs(x, ids, { lenient }));
  return v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolveRefs(x, ids, { lenient })])) : v;
}

/**
 * Kiểm tra cấu trúc: các op SHEET (ghi sheet ngân sách, cùng một tab) đứng đầu, sau đó các op POST gửi TikTok.
 * Dùng cho cả lúc lập plan và lúc apply.
 */
export function validatePlanStructure(plan, cfg) {
  if (!plan || plan.schema_version !== SCHEMA_VERSION || !Array.isArray(plan.ops) || plan.ops.length === 0) throw new Error('Plan sai định dạng.');
  if (String(plan.account_id) !== cfg.accountId) throw new Error('Plan dành cho tài khoản quảng cáo khác cấu hình hiện tại.');
  const firstAds = plan.ops.findIndex((o) => o.method !== 'SHEET');
  const sheetEnd = firstAds === -1 ? plan.ops.length : firstAds;
  const refs = new Set(); // $ref chỉ được trỏ tới thao tác đứng trước
  plan.ops.forEach((op, i) => {
    if (i < sheetEnd) {
      const p = op.params;
      if (!p || typeof p.tab !== 'string' || !Number.isInteger(p.row) || typeof p.column !== 'string' || !/^[A-Z]+\d+$/.test(p.a1 ?? '')) throw new Error(`Op #${i + 1} sai định dạng.`);
      if (p.tab !== plan.ops[0].params.tab) throw new Error('Các ô sheet của một plan phải cùng một tab.');
      return;
    }
    if (op.method !== 'POST' || typeof op.path !== 'string' || !op.params || !op.target?.type) throw new Error(`Op #${i + 1} sai định dạng.`);
    if (isCreate(op.path) ? !op.ref || refs.has(op.ref) : !op.target.id) throw new Error(`Op #${i + 1} sai định dạng.`);
    for (const r of refsIn(op.params)) if (!refs.has(r)) throw new Error(`Op #${i + 1} trỏ tới đối tượng chưa được tạo trước đó.`);
    if (op.ref) refs.add(op.ref);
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

// ---------- ngân sách ngày của ad group ----------
/**
 * items = [{ adgroup_id, amount_vnd, allow_within_min_hours? }], tất cả trong một plan. Ad group nào bị từ chối thì báo hết một lượt.
 * Không đổi khi chưa qua min_change_hours kể từ lúc tạo hoặc lần đổi trước của agent, trừ khi người dùng yêu cầu rõ.
 */
export async function buildSetBudgetPlan(client, cfg, items, { store = null, now = Date.now() } = {}) {
  const s = cfg.postAds?.budgetSuggestion;
  if (!s) throw new Error('Chưa có budget_suggestion trong post-ads.json: không đổi ngân sách ngày được.');
  if (!Array.isArray(items) || !items.length) throw new Error('Thiếu danh sách ad group.');
  const ids = items.map((x) => String(x.adgroup_id));
  if (new Set(ids).size !== ids.length) throw new Error('Một ad group xuất hiện hai lần.');
  const plan = newPlan(cfg, 'set-budget', '');
  const problems = [];
  let delta = 0;
  for (const it of items) {
    try {
      const amount = parseVnd(it.amount_vnd);
      const t = await client.fetchTarget('adgroup', it.adgroup_id);
      const op = { method: 'POST', path: '/adgroup/budget/update/', params: { budget: [{ adgroup_id: t.id, budget: amount }] }, target: t };
      assertWriteAllowed(op, { config: guardConfig(cfg), target: t });
      if (t.budget === amount) throw new Error(`đã ở mức ${formatVnd(amount)}.`);
      const created = parseUtc(t.create_time);
      const recent = [
        ['lúc tạo', created === null ? null : (now - created) / 3_600_000],
        ['lần đổi trước của agent', hoursSince(await store?.lastBudgetChange?.(t.id), now)],
      ].filter(([, h]) => h !== null && h < s.minChangeHours);
      if (recent.length) {
        const why = recent.map(([what, h]) => `${Math.max(0, Math.floor(h))} giờ kể từ ${what}`).join(', ');
        if (!it.allow_within_min_hours) throw new GuardError('BUDGET_TOO_SOON', `mới ${why}, cần ít nhất ${s.minChangeHours} giờ{rule:budget_change}. Chỉ khi người dùng yêu cầu rõ đổi sớm đúng ad group này mới gọi lại với allow_within_min_hours = true.`);
        plan.warnings.push(`${objLabel(t)}: đổi ngân sách khi chưa qua ${s.minChangeHours} giờ (${why}), theo yêu cầu rõ của người dùng.`);
      }
      delta += amount - t.budget;
      op.summary = { action: 'Đổi ngân sách ngày', object: objLabel(t), field: 'budget', old: formatVnd(t.budget), new: formatVnd(amount), note: amount > t.budget ? 'tăng' : 'hạ' };
      plan.ops.push(op);
    } catch (e) {
      problems.push(`${it.adgroup_id}: ${e.code ? `[${e.code}] ` : ''}${e.message}`);
    }
  }
  if (problems.length) throw new GuardError('PLAN_REJECTED', `Không lập được plan, sửa hoặc bỏ các ad group sau rồi gọi lại:\n  ${problems.join('\n  ')}`);
  plan.description = `Đổi ngân sách ngày ${plan.ops.length} ad group (tổng ${delta >= 0 ? '+' : ''}${formatVnd(delta)}/ngày)`;
  return finalizePlan(plan, cfg);
}

// ---------- đổi tên campaign ----------
export async function buildRenameCampaignPlan(client, cfg, id, newName) {
  const t = await client.fetchTarget('campaign', id);
  const op = { method: 'POST', path: '/campaign/update/', params: { campaign_id: t.id, campaign_name: newName }, target: t };
  assertWriteAllowed(op, { config: guardConfig(cfg), target: t });
  if (t.name === newName) throw new Error('Tên mới trùng tên hiện tại.');
  const twin = (await client.listCampaigns()).filter((c) => c.campaign_name === newName && String(c.campaign_id) !== t.id);
  op.summary = { action: 'Đổi tên', object: objLabel(t), field: 'campaign_name', old: t.name, new: newName, note: '' };
  const plan = newPlan(cfg, 'rename-campaign', `Đổi tên ${objLabel(t)}`);
  plan.ops.push(op);
  if (twin.length) plan.warnings.push(`Đã có ${twin.length} campaign khác mang tên này: ${twin.map((c) => c.campaign_id).join(', ')}.`);
  plan.warnings.push('Đổi tên có thể chuyển campaign sang dòng ngân sách khác trong sheet.');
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
