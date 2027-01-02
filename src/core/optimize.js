// Tối ưu chi tiêu: quét các campaign đang chạy của tháng, gợi ý ngân sách ngày để các bài chi gần bằng nhau. CHỈ ĐỌC.
// Dòng ngân sách dự kiến vượt tổng hoặc bài không tiêu hết thì chỉ cảnh báo, kèm gợi ý điều chuyển trong nhóm và nền tảng của service.

import { formatVnd, campaignTrack, vnYm } from '../guard/index.js';
import { nameParts } from '../guard/scope.js';
import { mdTable } from '../format.js';
import { budgetOverview, suggestTransfers, matchOfName } from './budgetsheet.js';
import { reviewAdgroups, loadGroups, suggestionOf, nextStep, vnText, KIND } from './spendreview.js';

/**
 * filters: { <thành phần tên campaign>: giá trị }, không phân biệt hoa thường.
 * Tài khoản chưa khai báo tracks thì xét mọi track (chỉ đọc nên an toàn; guard vẫn chặn khi lập plan).
 */
export async function optimizeSpend({ client, cfg, store = null, sheets = null, now = Date.now(), campaignId = null, filters = {} }) {
  const s = suggestionOf(cfg);
  const { naming } = cfg;
  const ym = vnYm(now);
  for (const k of Object.keys(filters)) if (!naming.parts.includes(k)) throw new Error(`Không lọc được theo ${k}. Lọc được theo: ${naming.parts.join(', ')}.`);
  const out = { ym, filters, campaignId, camps: [], proposals: [], locked: [], under: [], warns: [], over: [], transfers: [], skipped: 0, warnings: [] };

  const running = (await client.listCampaigns()).filter((c) => c.operation_status === 'ENABLE');
  const wanted = (c) => {
    const p = nameParts(c.campaign_name, naming);
    if (!p || Number(p[naming.year]) !== ym.y || naming.months.indexOf(p[naming.month]) + 1 !== ym.m) return false;
    if (!naming.agentObjectives.includes(p[naming.objective])) return false;
    if (cfg.tracks.length && !cfg.tracks.includes(campaignTrack(c.campaign_name, naming))) return false;
    return Object.entries(filters).every(([k, v]) => p[naming.parts.indexOf(k)].toLowerCase() === String(v).trim().toLowerCase());
  };
  let camps = running.filter((c) => (campaignId ? String(c.campaign_id) === String(campaignId) : true)).filter(wanted);
  if (campaignId && !camps.length) throw new Error(`Campaign ${campaignId} không đang bật, không thuộc tháng này hoặc ngoài loại và track agent được làm.`);
  const all = camps.length;
  camps = camps.filter((c) => c.campaign_automation_type === 'MANUAL' && c.budget_optimize_on !== true);
  out.skipped = all - camps.length;
  if (!camps.length) return out;

  const groups = await loadGroups(client, store, s, camps.map((c) => String(c.campaign_id)), now);
  for (const c of camps) {
    const r = reviewAdgroups(s, { groups: groups.get(String(c.campaign_id)), now });
    out.daysLeft = r.daysLeft;
    const camp = { id: String(c.campaign_id), name: c.campaign_name, rows: r.rows };
    out.camps.push(camp);
    for (const a of r.rows) {
      const item = { campaign: camp, group: a };
      if (a.kind === 'under') out.under.push(item);
      else if (a.kind === 'warn') out.warns.push(item);
      else if (a.amount !== null) (a.canChangeAt ? out.locked : out.proposals).push(item);
    }
  }

  const conf = cfg.budgetSheet;
  if (sheets && conf?.manage) {
    try {
      const ov = await budgetOverview({ read: sheets.read, client, cfg, ym, now });
      const delta = new Map();
      for (const { campaign, group } of out.proposals) {
        const k = matchOfName(conf, campaign.name, ym);
        if (k) delta.set(k, (delta.get(k) ?? 0) + group.amount - group.daily);
      }
      const touched = new Set(camps.map((c) => matchOfName(conf, c.campaign_name, ym)).filter(Boolean));
      const rows = ov.rows.map((r) => {
        if (!touched.has(r.match) || r.projected === null) return r;
        const projected = Math.max(r.spent, r.projected + (delta.get(r.match) ?? 0) * ov.daysLeft);
        if (projected > r.total) out.over.push({ row: r.row, label: r.label, total: r.total, projected });
        return { ...r, projected };
      });
      const over = new Set(out.over.map((o) => o.row));
      out.transfers = suggestTransfers(cfg, { ...ov, rows, warnings: [] }).transfers.filter((t) => over.has(t.to_row));
      out.warnings.push(...ov.warnings);
    } catch (e) {
      out.warnings.push(`Không đối chiếu được ngân sách tổng trong sheet: ${e.message}`);
    }
  }
  return out;
}

export function optimizeMarkdown(cfg, r) {
  const s = suggestionOf(cfg);
  const scope = r.campaignId ? `campaign ${r.campaignId}` : Object.entries(r.filters).map(([k, v]) => `${k} = ${v}`).join(', ') || (cfg.tracks.length ? `track ${cfg.tracks.join(', ')}` : 'mọi track');
  const lines = [`**Tối ưu chi tiêu (chi đều giữa các bài) · ${scope} · tháng ${String(r.ym.m).padStart(2, '0')}/${r.ym.y}**${r.daysLeft ? `, còn ${r.daysLeft} ngày` : ''}. Chỉ đọc, chưa lập plan.`];
  if (r.skipped) lines.push(`ℹ️ Bỏ qua ${r.skipped} campaign Smart+ hoặc đặt ngân sách ở campaign: không áp được barem ngân sách ngày.`);
  if (!r.camps.length) return [...lines, 'Không có campaign MANUAL đang chạy khớp phạm vi.'].join('\n');
  const rows = r.camps.flatMap((c) => c.rows);
  lines.push(`${r.camps.length} campaign · ${rows.filter((x) => x.kind !== 'skip').length} bài đang chạy · đề xuất đổi ${r.proposals.length} · giữ ${rows.filter((x) => x.kind === 'ok').length} · chưa đổi được (${s.minChangeHours} giờ) ${r.locked.length} · không tiêu hết ${r.under.length}`);
  if (r.proposals.length) {
    lines.push(
      '',
      mdTable(
        r.proposals.map(({ campaign, group: a }) => ({ camp: campaign.name, group: `${a.name} (${a.id})`, cur: formatVnd(a.daily), spent: formatVnd(a.spent), next: `${KIND.lower} ${formatVnd(a.amount)}` })),
        [
          { key: 'camp', label: 'Campaign' },
          { key: 'group', label: 'Ad group' },
          { key: 'cur', label: 'Ngày', align: 'right' },
          { key: 'spent', label: 'Đã chi', align: 'right' },
          { key: 'next', label: 'Đề xuất', align: 'right' },
        ]
      ),
      ''
    );
  }
  if (r.locked.length) lines.push(`Chưa đổi được (${s.minChangeHours} giờ){rule:budget_change}: ${r.locked.map(({ group: a }) => `${a.id} → ${formatVnd(a.amount)} từ ${vnText(a.canChangeAt)}`).join('; ')}.`);
  for (const { group: a } of [...r.under, ...r.warns]) lines.push(`⚠️ ${a.name} (${a.id}): ${a.advice}`);
  for (const o of r.over) lines.push(`⚠️ Dòng ngân sách ${o.row} "${o.label}": dự kiến chi ${formatVnd(o.projected)}, vượt tổng ${formatVnd(o.total)}.`);
  if (r.transfers.length) lines.push(`💡 Gợi ý điều chuyển: ${r.transfers.map((t) => `${t.from_row === null ? 'phần chưa phân bổ' : `dòng ${t.from_row}`} → dòng ${t.to_row} ${formatVnd(t.amount)}`).join('; ')}.`);
  else if (r.over.length) lines.push('💡 Không có dòng nào dư để điều chuyển; có thể xin thêm ngân sách bổ sung.');
  lines.push(...r.warnings.map((w) => `⚠️ ${w}`));
  lines.push('', nextStep(cfg, r.proposals.map(({ group: a }) => ({ adgroup_id: a.id, amount_vnd: a.amount }))));
  return lines.join('\n');
}
