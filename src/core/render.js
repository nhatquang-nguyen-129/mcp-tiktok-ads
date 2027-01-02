// Trình bày plan: markdown cho Claude, HTML cho trang duyệt. Cả hai dựng từ CHÍNH bản ghi trong kho.

import { mdTable, escapeHtml, formatTimeVN, formatTimeEN, parseUtc } from '../format.js';
import { formatVnd, isCreate } from '../guard/index.js';
import { redact } from '../redact.js';
import { budgetMarkdown, budgetShort, budgetState } from '../budget.js';
import { effectiveStatus, sheetOpsOf, adsOpsOf, TYPE_LABEL } from './plans.js';

const COLS = [
  { key: 'n', label: '#', align: 'right' },
  { key: 'action', label: 'Hành động' },
  { key: 'object', label: 'Đối tượng' },
  { key: 'field', label: 'Trường' },
  { key: 'old', label: 'Cũ', align: 'right' },
  { key: 'new', label: 'Mới', align: 'right' },
  { key: 'note', label: 'Ghi chú' },
];

export const STATUS_VI = {
  pending_approval: 'Chờ duyệt',
  approved: 'Đã duyệt, chờ apply',
  applying: 'Đang apply',
  done: 'Xong',
  stopped: 'Dừng giữa chừng',
  rejected: 'Bị từ chối',
  expired: 'Hết hạn',
};
// Trạng thái plan trên trang duyệt (tiếng Anh như TikTok Ads Manager).
export const STATUS_EN = {
  pending_approval: 'Pending approval',
  approved: 'Approved, not run',
  applying: 'Publishing',
  done: 'Published',
  stopped: 'Terminated', // lỗi giữa chừng: một phần đã gửi, phần còn lại không chạy
  rejected: 'Rejected',
  expired: 'Expired',
};

export function approveUrl(cfg, planId) {
  return `${cfg.publicUrl}/approve/${encodeURIComponent(planId)}`;
}

const SHORT_MAX = 5; // số thao tác TikTok nêu tên trong bản gọn

const linkLine = (plan, cfg) => `**👉 LINK DUYỆT (HẾT HẠN ${formatTimeVN(plan.expires_at).toUpperCase()}): ${approveUrl(cfg, plan.plan_id)}**`;

/** "2 campaign, 1 ad" hoặc "2 campaigns, 1 ad" (số nhiều theo hàm noun). */
function countByType(ops, noun) {
  return Object.entries(TYPE_LABEL)
    .map(([type, label]) => [ops.filter((op) => op.target.type === type).length, label.toLowerCase()])
    .filter(([n]) => n)
    .map(([n, label]) => noun(n, label))
    .join(', ');
}

/** Bản gọn của plan chờ duyệt: Claude không chép lại chi tiết vì trang duyệt đã có. Link duyệt luôn ở dòng cuối. */
function planMarkdownShort(plan, cfg) {
  const cells = sheetOpsOf(plan).length;
  const ads = adsOpsOf(plan);
  const parts = [cells ? `Sheet ngân sách ghi ${cells} ô (tab ${plan.sheet?.tab ?? '?'})` : '', ...[['tạo', ads.filter((o) => isCreate(o.path))], ['sửa', ads.filter((o) => !isCreate(o.path))]].map(([v, l]) => (l.length ? `TikTok ${v} ${countByType(l, (n, x) => `${n} ${x}`)}` : ''))].filter(Boolean);
  const changes = ads.slice(0, SHORT_MAX).map((op) => `${op.summary.action} ${op.summary.object}${op.summary.field && op.summary.field !== 'operation_status' ? `: ${op.summary.old ? `${op.summary.old} → ` : ''}${op.summary.new}` : ''}${op.summary.note ? ` (${op.summary.note})` : ''}`);
  const lines = [`**PLAN ${plan.plan_id}**: ${plan.description}`, `Chờ duyệt · ${plan.ops.length} thao tác: ${parts.join(' · ')}`, ...sheetTotalsVi(plan)];
  if (changes.length) lines.push(`Thay đổi: ${changes.join('; ')}${ads.length > SHORT_MAX ? `; và ${ads.length - SHORT_MAX} thao tác khác` : ''}`);
  lines.push(...(plan.budgets ?? []).map(budgetShort), ...(plan.warnings ?? []).map((w) => `⚠️ ${w}`), ...(plan.notes ?? []).map((w) => `ℹ️ ${w}`));
  const effect = cells && ads.length ? 'server ghi sheet trước rồi gửi TikTok' : cells ? 'server ghi sheet luôn' : 'server gửi TikTok luôn';
  lines.push('', `Chưa ghi hay gửi gì. Người dùng bấm "Publish" trên trang duyệt thì ${effect}. Chi tiết từng thay đổi nằm trên trang đó, không chép lại.`, '', '---', linkLine(plan, cfg));
  return lines.join('\n');
}
/** Tổng trước → sau so với trần của plan ghi sheet, mỗi loại trần một dòng. */
function sheetTotalsVi(plan) {
  const t = plan.sheet?.totals;
  const c = plan.sheet?.caps ?? {};
  if (!t) return [];
  const line = (name, [a, b], cap) => (a === b ? null : `${name}: ${formatVnd(a)} → ${formatVnd(b)} / trần ${cap === null || cap === undefined ? 'chưa khai báo' : formatVnd(cap)}`);
  return [line('Đã phân bổ (initial + adjusted)', t.pool, c.initial), line('Đã bổ sung (additional)', t.additional, c.additional)].filter(Boolean);
}

/** Kết quả plan cho Claude. Chờ duyệt: bản gọn. Đã duyệt / đã chạy / bị từ chối (get_plan): bản đầy đủ kèm kết quả. */
export function planMarkdown(plan, cfg, now = Date.now()) {
  const st = effectiveStatus(plan, now);
  if (st === 'pending_approval') return planMarkdownShort(plan, cfg);
  const lines = [
    `**PLAN ${plan.plan_id}**: ${plan.description}`,
    `Trạng thái: **${STATUS_VI[st] ?? st}** · hết hạn ${formatTimeVN(plan.expires_at)} · ${plan.ops.length} thao tác`,
    '',
    mdTable(plan.ops.map((op, i) => ({ n: i + 1, ...op.summary })), COLS),
  ];
  if (plan.budgets?.length) lines.push('', ...plan.budgets.map((b) => `- ${budgetMarkdown(b)}`));
  if (plan.warnings?.length) lines.push('', ...plan.warnings.map((w) => `⚠️ ${w}`));
  if (plan.approval) lines.push('', `Duyệt bởi ${plan.approval.by} lúc ${formatTimeVN(plan.approval.at)}.`);
  if (plan.result) lines.push('', `Kết quả: \`${redact(JSON.stringify(plan.result))}\``);
  return lines.join('\n');
}

/** Thao tác sửa: [tên việc, nhãn field, giá trị cũ, giá trị mới], lấy từ chính payload sẽ gửi. */
function editOf(op) {
  const { params: p, target: t } = op;
  if (p.campaign_name !== undefined) return ['name', 'Campaign name', t.name, p.campaign_name];
  if (Array.isArray(p.budget)) return ['daily budget', 'Daily budget', formatVnd(t.budget), formatVnd(p.budget[0].budget)];
  if (p.budget !== undefined) return ['total limit', 'Total limit for all ad groups', formatVnd(t.budget), formatVnd(p.budget)];
  return ['status', 'Status', statusName(t.status), statusName(p.operation_status)];
}

const time = (s) => (parseUtc(s) === null ? s : `${formatTimeEN(new Date(parseUtc(s)).toISOString())} (Vietnam time)`);
const ENUM_TEXT = {
  VIDEO_VIEWS: 'Video views', REACH: 'Reach', ENGAGED_VIEW: '6-second views (Focused view)', BID_TYPE_NO_BID: 'Maximum results', PLACEMENT_TIKTOK: 'TikTok',
  GENDER_UNLIMITED: 'All', GENDER_FEMALE: 'Female', GENDER_MALE: 'Male', AUTH_CODE: 'Spark Ads by ad code', BC_AUTH_TT: 'TikTok account in Business Center', TT_USER: 'Linked TikTok account',
};
const nice = (v) => ENUM_TEXT[v] ?? String(v ?? '—').replace(/^AGE_(\d+)_(\d+)$/, '$1-$2');

/** Thao tác tạo: các dòng [nhãn, giá trị] lấy từ chính payload sẽ gửi. */
function createFields(op) {
  const p = op.params;
  if (op.path === '/campaign/create/') return [['Campaign name', p.campaign_name], ['Objective', nice(p.objective_type)], ['Total limit for all ad groups', p.budget === undefined ? 'No limit' : formatVnd(p.budget)], ['Status when created', statusName(p.operation_status)]];
  if (op.path === '/adgroup/create/') {
    return [
      ['Ad group name', p.adgroup_name],
      ['Daily budget', formatVnd(p.budget)],
      ['Optimization goal', nice(p.optimization_goal)],
      ...(p.frequency ? [['Frequency cap', `${p.frequency} impressions every ${p.frequency_schedule} days`]] : []),
      ['Bid strategy', nice(p.bid_type)],
      ['Start', time(p.schedule_start_time)],
      ['End', p.schedule_end_time ? time(p.schedule_end_time) : 'No end date'],
      ['Locations', `${(op.target.location_names ?? []).join(', ')} (${p.location_ids.join(', ')})`],
      ['Age', p.age_groups.map(nice).join(', ')],
      ['Gender', nice(p.gender)],
      ['Placement', (p.placements ?? []).map(nice).join(', ')],
      ['Status when created', statusName(p.operation_status)],
    ];
  }
  if (op.path === '/ad/create/') {
    const c = p.creatives[0];
    return [['Ad name', c.ad_name], ['TikTok post', c.tiktok_item_id], ['Identity', `${nice(c.identity_type)}${c.identity_id.startsWith('$ref:') ? '' : ` (${c.identity_id})`}`], ['Status when created', statusName(c.operation_status)]];
  }
  return [['TikTok post', op.target.item_id], ['Ad code', 'Hidden. The server checks that it belongs to this post before creating anything.']];
}

const plural = (n, s) => `${n} ${s}${n === 1 ? '' : 's'}`;

/** Một dòng tiếng Anh cho phần Summary, ví dụ "Edited: 2 campaigns (status)" hoặc "Update 3 budget cells in tab m122026". */
export function planHeadline(plan) {
  const cells = sheetOpsOf(plan).length;
  const ads = adsOpsOf(plan);
  const made = ads.filter((o) => isCreate(o.path));
  const edited = ads.filter((o) => !isCreate(o.path));
  const what = [...new Set(edited.map((o) => editOf(o)[0]))].join(', ');
  return [cells ? `Update ${plural(cells, 'budget cell')} in tab ${plan.sheet?.tab ?? '?'}` : '', made.length ? `Create: ${countByType(made, plural)}` : '', edited.length ? `Edited: ${countByType(edited, plural)} (${what})` : ''].filter(Boolean).join(' · ');
}

/** Phần tài khoản quảng cáo. ID chỉ hiện trên trang đã đăng nhập, không vào markdown cho Claude. */
export function planHtmlInfo(_plan, account) {
  return `<section class="panel info info-account"><h2>Ad account</h2><div class="kv"><span>Name</span><b>${escapeHtml(account.name ?? '(name unavailable)')}</b><span>ID</span><code>${escapeHtml(account.id)}</code></div></section>`;
}

const STATUS_NAME = { ENABLE: 'On', DISABLE: 'Off' };
const statusName = (v) => STATUS_NAME[v] ?? String(v ?? '—');

function opCard(op) {
  const t = op.target;
  const f = (label, html, cls = '') => `<div class="f"><div class="fl">${escapeHtml(label)}</div><div class="fv${cls}">${html}</div></div>`;
  const lvl = `<span class="lvl lvl-${escapeHtml(t.type)}">${escapeHtml(TYPE_LABEL[t.type] ?? t.type)}</span>`;
  if (isCreate(op.path)) return `<div class="op"><div class="op-h">${lvl}<span class="stt"><i></i>New</span></div>${createFields(op).map(([l, v]) => f(l, escapeHtml(v))).join('')}</div>`;
  const [, label, from, to] = editOf(op);
  const on = t.status === 'ENABLE';
  return `<div class="op"><div class="op-h">${lvl}<span class="stt ${on ? 'stt-on' : ''}"><i></i>${escapeHtml(statusName(t.status))}</span></div>
${f('Name', escapeHtml(t.name))}
${f(label, `<span class="old">${escapeHtml(from)}</span><span class="arrow">→</span><b>${escapeHtml(to)}</b>`, ' chg')}
<div class="fid">ID ${escapeHtml(t.id)}</div></div>`;
}

const BUDGET_TEXT = {
  ok: ['ok', 'Within budget'],
  low: ['warn', 'Budget is almost used up'],
  over: ['bad', 'Spending is over the total budget'],
  used_up: ['bad', 'Total budget is zero or negative'],
  unknown_spend: ['warn', 'Spending could not be read'],
};

function budgetHtml(b) {
  if (!b.found) return `<div class="op op-budget"><div class="soft">No budget found in the budget sheet.</div></div>`;
  const [level, text] = BUDGET_TEXT[budgetState(b)];
  const vnd = (v) => (v === null ? 'Unavailable' : escapeHtml(formatVnd(v)));
  return `<div class="op op-budget"><div class="bst bst-${level}"><i></i>${text}</div><div class="kv"><span>Total budget</span><b>${b.total_before === undefined ? '' : `${vnd(b.total_before)} → `}${vnd(b.total)}${b.total_before === undefined ? '' : ' (after the sheet update)'}</b><span>Spent this month</span><b>${vnd(b.spent)}</b><span>Remaining</span><b>${vnd(b.remaining)}</b></div></div>`;
}

/** Trang duyệt của plan ghi sheet ngân sách: bảng ô sẽ ghi (dòng, cột, cũ → mới) và tổng so với trần. */
export function sheetPlanHtml(plan) {
  const t = plan.sheet?.totals;
  const c = plan.sheet?.caps ?? {};
  const cap = (v) => (v === null || v === undefined ? 'Not set' : escapeHtml(formatVnd(v)));
  const tot = t
    ? `<div class="kv"><span>Allocated (initial + adjusted)</span><b>${escapeHtml(formatVnd(t.pool[0]))} → ${escapeHtml(formatVnd(t.pool[1]))}</b><span>Initial cap</span><b>${cap(c.initial)}</b>
<span>Additional</span><b>${escapeHtml(formatVnd(t.additional[0]))} → ${escapeHtml(formatVnd(t.additional[1]))}</b><span>Additional cap</span><b>${cap(c.additional)}</b></div>`
    : '';
  const cells = sheetOpsOf(plan);
  const body = cells
    .map((op) => {
      const p = op.params;
      const d = p.new - p.old;
      return `<tr><td class="r">${escapeHtml(p.row)}</td><td>${escapeHtml(String(op.summary?.object ?? '').replace(/^Dòng \d+ /, '').replace(/^"|"$/g, ''))}</td><td><code>${escapeHtml(p.column)}</code></td><td class="r">${escapeHtml(formatVnd(p.old))}</td><td class="r chg">${escapeHtml(formatVnd(p.new))}</td><td class="r">${d > 0 ? '+' : ''}${escapeHtml(formatVnd(d))}</td></tr>`;
    })
    .join('');
  return `<section class="panel info info-sheet"><h2>Budget sheet · tab ${escapeHtml(plan.sheet?.tab ?? '')}</h2>${tot}</section>
<section class="panel sheet-ops"><h2>${cells.length} ${cells.length === 1 ? 'cell' : 'cells'} to write</h2><div class="tw"><table class="st"><thead><tr><th>Row</th><th>Line</th><th>Column</th><th>Old</th><th>New</th><th>Δ</th></tr></thead><tbody>${body}</tbody></table></div>
<div class="soft">Before writing, the server re-reads the sheet and stops without writing anything if any of these cells or rows changed.${cells.length < plan.ops.length ? ' The sheet is written first; the TikTok changes below run only after it succeeds.' : ''}</div></section>`;
}

/** Mỗi campaign một khung: ngân sách, rồi các thao tác theo thứ tự trong plan. */
export function planHtmlSections(plan) {
  const groups = new Map();
  for (const op of adsOpsOf(plan)) {
    const k = op.target.campaign_id;
    if (!groups.has(k)) groups.set(k, { name: op.target.campaign_name, ops: [] });
    groups.get(k).ops.push(op);
  }
  return [...groups.values()]
    .map((g) => {
      const b = (plan.budgets ?? []).find((x) => x.campaign === g.name);
      return `<section class="panel sec-campaign"><h2>${escapeHtml(g.name)}</h2>${b ? budgetHtml(b) : ''}${g.ops.map(opCard).join('')}</section>`;
    })
    .join('');
}
