// Gộp các plan đang chờ duyệt của cùng một đề xuất thành MỘT plan (một đề xuất = một link duyệt).
// Ô sheet đứng đầu (ghi trước), sau đó thao tác TikTok theo thứ tự các plan.
// Trùng hoàn toàn thì gộp; mâu thuẫn (cùng ô hai số, cùng đối tượng hai giá trị) thì từ chối, không tự chọn.

import { formatVnd } from '../guard/index.js';
import { newPlan, finalizePlan, planHash, sheetOpsOf, adsOpsOf, STATUS, effectiveStatus } from './plans.js';

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const uniq = (list) => [...new Set(list)];

/** plans: bản ghi plan đang chờ duyệt. Trả plan gộp, chưa lưu. */
export function mergePlans(cfg, plans) {
  const problems = [];
  const bc = cfg.budgetSheet?.budgetColumns ?? {};

  // ---- ô sheet ----
  const cells = new Map();
  let sheet = null;
  for (const p of plans) {
    if (p.sheet) {
      sheet ??= structuredClone(p.sheet);
      if (sheet.tab !== p.sheet.tab) problems.push(`Các plan ghi hai tab ngân sách khác nhau (${sheet.tab}, ${p.sheet.tab}): mỗi lần chỉ một tháng.`);
    }
    for (const op of sheetOpsOf(p)) {
      const k = `${op.params.tab}!${op.params.a1}`;
      const prev = cells.get(k);
      if (!prev) cells.set(k, op);
      else if (prev.params.new !== op.params.new || prev.params.old !== op.params.old) problems.push(`Ô ${k} bị ghi hai số khác nhau (${formatVnd(prev.params.new)} và ${formatVnd(op.params.new)}): lập lại thành một thay đổi ngân sách.`);
    }
  }
  const delta = (op) => op.params.new - (op.params.old || 0);
  if (sheet?.totals) {
    // Tổng trước → sau: số trước lấy từ plan đầu tiên, cộng phần chênh của từng ô.
    const sum = (additional) => [...cells.values()].filter((o) => (o.params.column === bc.additional) === additional).reduce((a, o) => a + delta(o), 0);
    const { pool, additional } = sheet.totals;
    sheet.totals = { pool: [pool[0], pool[0] + sum(false)], additional: [additional[0], additional[0] + sum(true)] };
    // Từng plan trong trần nhưng cộng lại có thể vượt: báo ngay thay vì để người duyệt bấm rồi mới bị guard chặn.
    for (const [name, [before, after], cap] of [['initial', sheet.totals.pool, sheet.caps?.initial], ['additional', sheet.totals.additional, sheet.caps?.additional]]) {
      if (cap !== null && cap !== undefined && after > cap && after > before) problems.push(`Tổng sau khi gộp ${formatVnd(after)} vượt trần ${name} ${formatVnd(cap)}.`);
    }
  }

  // ---- thao tác TikTok ----
  const ads = new Map();
  for (const op of plans.flatMap(adsOpsOf)) {
    const k = op.ref ? `ref ${op.ref}` : `${op.path} ${op.target.id}`; // đối tượng mới: mỗi ref một thao tác
    const prev = ads.get(k);
    if (!prev) ads.set(k, op);
    else if (!same(prev.params, op.params)) problems.push(`${op.summary?.object ?? k}: hai plan đổi khác nhau (${prev.summary?.new} và ${op.summary?.new}).`);
  }
  const limitRows = (p) => (adsOpsOf(p).some((o) => (o.path === '/campaign/create/' || o.path === '/campaign/update/') && o.params.budget !== undefined) ? (p.budgets ?? []).filter((b) => b.found) : []);
  for (const p of plans) {
    // Total limit tính theo ngân sách tổng lúc lập plan: plan khác đổi dòng đó thì số đã cũ.
    const own = new Set(sheetOpsOf(p).map((o) => o.params.a1));
    for (const b of limitRows(p)) {
      if (plans.some((q) => q !== p && sheetOpsOf(q).some((o) => o.params.tab === b.tab && o.params.row === b.row && !own.has(o.params.a1)))) problems.push(`Dòng ngân sách ${b.row} đổi trong một plan nhưng Total limit tính ở plan khác: lập lại thành một plan (plan_post_ads có budget_change).`);
    }
  }
  const names = [...ads.values()].filter((o) => o.path === '/campaign/create/').map((o) => o.params.campaign_name);
  for (const n of uniq(names.filter((x, i) => names.indexOf(x) !== i))) problems.push(`Hai plan cùng tạo campaign ${n}: lập lại bằng một plan_post_ads có items.`);
  if (problems.length) throw new Error(`Không gộp được thành một link:\n  ${uniq(problems).join('\n  ')}`);

  const actions = uniq(plans.map((p) => p.action));
  const plan = newPlan(cfg, actions.length === 1 ? actions[0] : 'combined', `Gộp ${plans.length} plan: ${plans.map((p) => p.description).join(' · ')}`);
  const isCode = (o) => o.path === '/tt_video/authorize/'; // nhập ad code luôn chạy trước khi tạo
  plan.ops = [...cells.values(), ...[...ads.values()].filter(isCode), ...[...ads.values()].filter((o) => !isCode(o))];
  if (sheet) plan.sheet = sheet;
  plan.warnings = uniq(plans.flatMap((p) => p.warnings ?? []));
  plan.notes = uniq(plans.flatMap((p) => p.notes ?? []));
  // Ngân sách hiện trên trang duyệt tính theo sheet SAU khi ghi.
  const budgets = new Map(plans.flatMap((p) => p.budgets ?? []).map((b) => [b.campaign, b]));
  plan.budgets = [...budgets.values()].map((b) => {
    const d = [...cells.values()].filter((o) => b.found && o.params.tab === b.tab && o.params.row === b.row).reduce((a, o) => a + delta(o), 0);
    return d ? { ...b, total_before: b.total, total: b.total + d, remaining: b.remaining === null ? null : b.remaining + d } : b;
  });
  plan.merged_from = plans.map((p) => p.plan_id);
  return finalizePlan(plan, cfg);
}

/** Đọc các plan cần gộp: phải còn chờ duyệt, nguyên vẹn và cùng ngữ cảnh, bộ rule với server đang chạy. */
export async function loadPlansToCombine(store, cfg, ids, now = Date.now()) {
  const list = uniq((ids ?? []).map(String));
  if (list.length < 2) throw new Error('Cần ít nhất 2 plan_id khác nhau để gộp.');
  const plans = [];
  for (const id of list) {
    const p = await store.getPlan(id);
    if (!p) throw new Error(`Không có plan ${id}.`);
    const st = effectiveStatus(p, now);
    if (st !== STATUS.PENDING) throw new Error(`Plan ${id} đang ở trạng thái ${st}: chỉ gộp được plan đang chờ duyệt (quá hạn thì lập lại).`);
    if (planHash(p) !== p.sha256) throw new Error(`Nội dung plan ${id} không khớp mã băm lúc tạo. Không gộp.`);
    if (p.context !== cfg.label || p.policy_version !== cfg.policyVersion) throw new Error(`Plan ${id} lập theo ngữ cảnh hoặc bộ rule khác server đang chạy. Lập lại.`);
    plans.push(p);
  }
  return plans;
}

/**
 * Huỷ các plan đã gộp: link cũ không dùng được nữa. Plan nào vừa được duyệt trong lúc gộp thì huỷ plan gộp và báo lỗi,
 * để không thao tác nào chạy hai lần.
 */
export async function cancelMerged(store, ids, mergedInto, now = Date.now()) {
  const late = [];
  for (const id of ids) {
    let cancelled = false;
    await store.updatePlan(id, (r) => {
      cancelled = effectiveStatus(r, now) === STATUS.PENDING;
      return cancelled ? { ...r, status: STATUS.REJECTED, result: { merged_into: mergedInto } } : r;
    });
    if (cancelled) await store.appendAction({ event: 'plan_merged', plan_id: id, merged_into: mergedInto });
    else late.push(id);
  }
  if (!late.length) return;
  await store.updatePlan(mergedInto, (r) => ({ ...r, status: STATUS.REJECTED, result: { merge_conflict: late } }));
  throw new Error(`Plan ${late.join(', ')} vừa được xử lý trong lúc gộp nên plan gộp đã bị huỷ. Xem lại bằng get_plan rồi lập plan mới cho phần còn thiếu.`);
}
