// Trình bày plan: markdown cho Claude, HTML cho trang duyệt. Cả hai dựng từ CHÍNH bản ghi trong kho.

import { mdTable, escapeHtml, formatTimeVN } from '../format.js';
import { formatVnd } from '../guard/index.js';
import { budgetMarkdown, budgetState } from '../budget.js';
import { effectiveStatus, TYPE_LABEL } from './plans.js';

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
  stopped: 'Stopped partway',
  rejected: 'Rejected',
  expired: 'Expired',
};

export function approveUrl(cfg, planId) {
  return `${cfg.publicUrl}/approve/${encodeURIComponent(planId)}`;
}

export function planMarkdown(plan, cfg, now = Date.now()) {
  const st = effectiveStatus(plan, now);
  const lines = [
    `**PLAN ${plan.plan_id}**: ${plan.description}`,
    `Trạng thái: **${STATUS_VI[st] ?? st}** · hết hạn ${formatTimeVN(plan.expires_at)} · ${plan.ops.length} thao tác`,
    '',
    mdTable(plan.ops.map((op, i) => ({ n: i + 1, ...op.summary })), COLS),
  ];
  if (plan.budgets?.length) lines.push('', ...plan.budgets.map((b) => `- ${budgetMarkdown(b)}`));
  if (plan.warnings?.length) lines.push('', ...plan.warnings.map((w) => `⚠️ ${w}`));
  if (st === 'pending_approval') {
    lines.push('', `Chưa có gì được gửi lên TikTok. Người dùng mở link và bấm "Publish" (server chạy luôn, không cần gọi apply_plan): ${approveUrl(cfg, plan.plan_id)}`);
  }
  if (plan.approval) lines.push('', `Duyệt bởi ${plan.approval.by} lúc ${formatTimeVN(plan.approval.at)}.`);
  if (plan.result) lines.push('', `Kết quả: \`${JSON.stringify(plan.result)}\``);
  return lines.join('\n');
}

const plural = (n, s) => `${n} ${s}${n === 1 ? '' : 's'}`;

/** Một dòng tiếng Anh cho phần Summary, ví dụ "Edited: 2 campaigns (status)". */
export function planHeadline(plan) {
  const parts = Object.entries(TYPE_LABEL)
    .map(([type, label]) => [plan.ops.filter((op) => op.target.type === type).length, label.toLowerCase()])
    .filter(([n]) => n)
    .map(([n, label]) => plural(n, label));
  return `Edited: ${parts.join(', ')} (status)`;
}

/** Phần tài khoản quảng cáo. ID chỉ hiện trên trang đã đăng nhập, không vào markdown cho Claude. */
export function planHtmlInfo(_plan, account) {
  return `<section class="panel info info-account"><h2>Ad account</h2><div class="kv"><span>Name</span><b>${escapeHtml(account.name ?? '(name unavailable)')}</b><span>ID</span><code>${escapeHtml(account.id)}</code></div></section>`;
}

const STATUS_NAME = { ENABLE: 'On', DISABLE: 'Off' };
const statusName = (v) => STATUS_NAME[v] ?? String(v ?? '—');

function opCard(op) {
  const t = op.target;
  const on = t.status === 'ENABLE';
  return `<div class="op"><div class="op-h"><span class="lvl lvl-${escapeHtml(t.type)}">${escapeHtml(TYPE_LABEL[t.type] ?? t.type)}</span><span class="stt ${on ? 'stt-on' : ''}"><i></i>${escapeHtml(statusName(t.status))}</span></div>
<div class="f"><div class="fl">Name</div><div class="fv">${escapeHtml(t.name)}</div></div>
<div class="f"><div class="fl">Status</div><div class="fv chg"><span class="old">${escapeHtml(statusName(t.status))}</span><span class="arrow">→</span><b>${escapeHtml(statusName(op.params.operation_status))}</b></div></div>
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
  return `<div class="op op-budget"><div class="bst bst-${level}"><i></i>${text}</div><div class="kv"><span>Total budget</span><b>${vnd(b.total)}</b><span>Spent this month</span><b>${vnd(b.spent)}</b><span>Remaining</span><b>${vnd(b.remaining)}</b></div></div>`;
}

/** Mỗi campaign một khung: ngân sách, rồi các thao tác theo thứ tự trong plan. */
export function planHtmlSections(plan) {
  const groups = new Map();
  for (const op of plan.ops) {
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
