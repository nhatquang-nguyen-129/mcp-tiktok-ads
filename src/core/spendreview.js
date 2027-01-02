// Xem chi tiêu một campaign và gợi ý ngân sách ngày từng ad group theo rule (post-ads.json budget_suggestion). CHỈ ĐỌC.
// Chỉ giữ hoặc hạ, không bao giờ gợi ý tăng. Người dùng đồng ý thì mới lập plan_set_budget.

import { formatVnd, campaignTrack } from '../guard/index.js';
import { mdTable, parseUtc, todayVN, vnParts } from '../format.js';
import { keepOrLower, simulateGlide } from './dailybudget.js';

const HOUR = 3_600_000;
const DAILY_MODES = ['BUDGET_MODE_DAY', 'BUDGET_MODE_DYNAMIC_DAILY_BUDGET'];
const pad = (n) => String(n).padStart(2, '0');
const ceilTo = (x, step) => Math.ceil(x / step) * step;
export const vnText = (ms) => {
  const p = vnParts(ms);
  return `${pad(p.h)}:${pad(p.mi)} ${pad(p.d)}/${pad(p.m)}`;
};
const dayShift = (iso, k) => new Date(Date.parse(`${iso}T00:00:00Z`) + k * 86_400_000).toISOString().slice(0, 10);

export function suggestionOf(cfg) {
  const s = cfg.postAds?.budgetSuggestion;
  if (!s) throw new Error('Rule chưa khai báo budget_suggestion trong post-ads.json: không có barem để gợi ý.');
  return s;
}

/** Ad group của TikTok → dạng dùng để xét. daily = null khi không dùng ngân sách ngày; endMs chỉ có khi lịch chạy có ngày dừng. */
export function normalizeAdgroup(a) {
  return {
    id: String(a.adgroup_id),
    name: a.adgroup_name,
    campaign_id: String(a.campaign_id),
    on: a.operation_status === 'ENABLE',
    daily: DAILY_MODES.includes(a.budget_mode) ? Math.round(Number(a.budget) || 0) : null,
    startMs: parseUtc(a.schedule_start_time),
    endMs: a.schedule_type === 'SCHEDULE_START_END' ? parseUtc(a.schedule_end_time) : null,
    createdMs: parseUtc(a.create_time),
  };
}

/**
 * Hàm thuần. groups: normalizeAdgroup kèm { spent (tháng này), lastChange (ISO | null), recentDaily? }.
 * reference = số một bài lý tưởng chạy mức chuẩn từ ngày 1 đã chi đến hết hôm qua.
 * kind: lower | ok | warn | under | skip; amount chỉ có khi gợi ý hạ.
 */
export function reviewAdgroups(s, { groups, now }) {
  const today = vnParts(now);
  const daysLeft = new Date(Date.UTC(today.y, today.m, 0)).getUTCDate() - today.d + 1; // tính cả hôm nay
  const reference = s.base * (today.d - 1);
  const rows = groups.map((a) => {
    const changes = [a.createdMs, Date.parse(a.lastChange ?? '')].filter(Number.isFinite);
    const unlock = changes.length ? Math.max(...changes) + s.minChangeHours * HOUR : null;
    const out = { ...a, amount: null, canChangeAt: unlock !== null && unlock > now ? unlock : null };
    if (!a.on) return { ...out, kind: 'skip', advice: 'Đang tắt.' };
    if (a.daily === null) return { ...out, kind: 'skip', advice: 'Không dùng ngân sách ngày ở ad group: không áp barem.' };
    if (a.endMs !== null && a.endMs <= now) return { ...out, kind: 'skip', advice: 'Đã hết lịch chạy.' };
    const r = judge(a);
    const ud = s.underDelivery;
    if (r.kind !== 'lower' && ud && Number.isFinite(a.recentDaily) && a.daily > 0 && a.recentDaily < (a.daily * ud.pct) / 100) {
      return { ...out, kind: 'under', advice: `Không tiêu hết ngân sách: ${ud.days} ngày gần nhất chi trung bình ${formatVnd(a.recentDaily)}/ngày (${Math.round((a.recentDaily / a.daily) * 100)}% của ${formatVnd(a.daily)}). Xem lại bài hoặc đối tượng.` };
    }
    return { ...out, ...r };
  });
  return { reference, daysLeft, rows };

  function judge(a) {
    if (a.endMs !== null) {
      const end = vnParts(a.endMs);
      const left = end.y === today.y && end.m === today.m ? Math.max(1, end.d - today.d + 1) : daysLeft;
      const projected = a.spent + a.daily * left;
      const want = `${formatVnd(s.shortTarget)} đến ${formatVnd(s.shortMaxTotal)}`;
      if (projected > s.shortMaxTotal && a.daily > s.base) {
        const amount = Math.max(s.base, ceilTo(Math.max(0, s.shortTarget - a.spent) / left, s.round));
        if (amount < a.daily) return { kind: 'lower', amount, advice: `Bài có ngày dừng: dự kiến ${formatVnd(projected)}, vượt mức mong muốn ${want}. Hạ còn ${formatVnd(amount)}/ngày.` };
      }
      if (projected > s.shortMaxTotal) return { kind: 'warn', advice: `Bài có ngày dừng: dự kiến ${formatVnd(projected)}, vượt ${formatVnd(s.shortMaxTotal)} nhưng đã ở mức thấp nhất.` };
      if (projected >= s.shortTarget) return { kind: 'ok', advice: `Bài có ngày dừng: dự kiến ${formatVnd(projected)} (mong muốn ${want}). Giữ.` };
      return { kind: 'ok', advice: `Bài có ngày dừng: dự kiến ${formatVnd(projected)}, chưa tới ${formatVnd(s.shortTarget)}: chấp nhận, giữ.` };
    }
    const gap = reference - a.spent;
    const vs = `đã chi ${formatVnd(a.spent)}, mốc ${formatVnd(reference)}`;
    if (a.daily > s.base) {
      const amount = keepOrLower(s, a.daily, gap);
      const sim = simulateGlide(s, amount, gap);
      const plan = `dự kiến về ${formatVnd(s.base)} sau khoảng ${sim.days} ngày`;
      if (amount < a.daily) return { kind: 'lower', amount, advice: `Hạ dần (${vs}): ${formatVnd(a.daily)} → ${formatVnd(amount)}, ${plan}.` };
      return { kind: 'ok', advice: `Đang đuổi (${vs}): giữ, ${plan}.` };
    }
    if (gap > s.nearGap) return { kind: 'ok', advice: `Ở mức chuẩn, chi ít hơn mốc ${formatVnd(gap)}: giữ, không tăng{rule:glide}.` };
    return { kind: 'ok', advice: `Ở mức chuẩn (${vs}). Giữ.` };
  }
}

/**
 * Đọc ad group của các campaign kèm số đã chi trong tháng, mức chi gần đây và lần đổi ngân sách gần nhất của agent.
 * Trả Map campaign_id → danh sách cho reviewAdgroups.
 */
export async function loadGroups(client, store, s, campaignIds, now) {
  const today = todayVN(0, now);
  const raw = (await client.listChildren('adgroup', campaignIds)).filter((a) => a.operation_status !== 'DELETE').map(normalizeAdgroup);
  const spend = async (since, until) => {
    const rows = await client.report({ level: 'adgroup', dimensions: ['adgroup_id'], metrics: ['spend'], since, until });
    return new Map(rows.map((r) => [String(r.adgroup_id), Math.round(Number(r.spend) || 0)]));
  };
  const month = await spend(`${today.slice(0, 8)}01`, today);
  const ud = s.underDelivery;
  const from = ud ? dayShift(today, -ud.days) : null;
  const recent = ud ? await spend(from, dayShift(today, -1)) : null;
  const out = new Map(campaignIds.map((id) => [String(id), []]));
  for (const a of raw) {
    // Chỉ xét không tiêu hết khi bài đã chạy trọn đủ số ngày.
    const began = Math.max(a.createdMs ?? Infinity, a.startMs ?? 0);
    const full = ud && began <= Date.parse(`${from}T00:00:00+07:00`);
    out.get(a.campaign_id).push({ ...a, spent: month.get(a.id) ?? 0, lastChange: a.on && store?.lastBudgetChange ? await store.lastBudgetChange(a.id) : null, recentDaily: full ? Math.round((recent.get(a.id) ?? 0) / ud.days) : undefined });
  }
  return out;
}

export async function reviewCampaignSpend(client, cfg, store, campaignId, { now = Date.now() } = {}) {
  const s = suggestionOf(cfg);
  const t = await client.fetchTarget('campaign', campaignId);
  if (t.automation !== 'MANUAL') throw new Error(`Campaign ${campaignId} là loại ${t.automation ?? 'không rõ'}: barem ngân sách ngày chỉ áp cho campaign MANUAL.`);
  const groups = (await loadGroups(client, store, s, [t.id], now)).get(t.id);
  return { campaign: { id: t.id, name: t.name, status: t.status, track: campaignTrack(t.name, cfg.naming) }, ...reviewAdgroups(s, { groups, now }) };
}

export const KIND = { lower: '⬇ Hạ', ok: '✓ Giữ', warn: '⚠', under: '⚠ Không tiêu hết', skip: '–' };
const NO_WRITE = 'Server đang chỉ đọc: người dùng đồng ý thì tự sửa trên TikTok Ads Manager.';

export function nextStep(cfg, items) {
  if (!items.length) return 'Không có đề xuất đổi ngân sách.';
  return cfg.allowWrite ? `Người dùng đồng ý (có thể bỏ bớt) thì gọi plan_set_budget với items = ${JSON.stringify(items)} (một plan, một link duyệt).` : NO_WRITE;
}

export function spendReviewMarkdown(cfg, r) {
  const s = cfg.postAds.budgetSuggestion;
  const lines = [
    `**Chi tiêu campaign "${r.campaign.name}" (${r.campaign.id})** từ đầu tháng (giờ VN), còn ${r.daysLeft} ngày tính cả hôm nay.`,
    `Mốc so sánh (một bài chạy ${formatVnd(s.base)}/ngày từ ngày 1, đến hết hôm qua): **${formatVnd(r.reference)}**. Chỉ giữ hoặc hạ, không tăng.`,
  ];
  if (r.campaign.status !== 'ENABLE') lines.push('⚠️ Campaign đang tắt: không bài nào chạy.');
  if (!r.rows.length) return [...lines, 'Campaign chưa có ad group.'].join('\n');
  lines.push(
    '',
    mdTable(
      r.rows.map((a) => ({
        name: `${a.name} (${a.id})`,
        daily: a.daily === null ? '—' : formatVnd(a.daily),
        spent: formatVnd(a.spent),
        advice: `${KIND[a.kind]} ${a.advice}${a.amount !== null && a.canChangeAt ? ` Chưa đổi được đến ${vnText(a.canChangeAt)} (${s.minChangeHours} giờ){rule:budget_change}.` : ''}`,
      })),
      [
        { key: 'name', label: 'Ad group' },
        { key: 'daily', label: 'Ngân sách ngày', align: 'right' },
        { key: 'spent', label: 'Đã chi tháng', align: 'right' },
        { key: 'advice', label: 'Gợi ý' },
      ]
    ),
    '',
    nextStep(cfg, r.rows.filter((a) => a.amount !== null && !a.canChangeAt).map((a) => ({ adgroup_id: a.id, amount_vnd: a.amount })))
  );
  return lines.join('\n');
}
