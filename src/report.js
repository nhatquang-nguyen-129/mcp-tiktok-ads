// `report`: chỉ đọc báo cáo tích hợp của TikTok.
import { formatVnd } from './guard/index.js';
import { mdTable, formatNum, todayVN } from './format.js';

export const LEVELS = Object.freeze(['campaign', 'adgroup', 'ad']);
const LEVEL_LABEL = { campaign: 'Campaign', adgroup: 'Ad group', ad: 'Ad' };
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function resolveRange({ since, until, days } = {}) {
  if (since || until) {
    if (!DATE_RE.test(since || '') || !DATE_RE.test(until || '')) throw new Error('since/until phải dạng YYYY-MM-DD (cả hai).');
    if (since > until) throw new Error('since phải ≤ until.');
    return { since, until };
  }
  const n = days === undefined ? 7 : Number(days);
  if (!Number.isInteger(n) || n < 1 || n > 90) throw new Error('days từ 1 đến 90.');
  return { since: todayVN(-n), until: todayVN(-1) }; // n ngày gần nhất, không gồm hôm nay (giờ VN)
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0); // TikTok trả '-' khi không có số

/** Hàm thuần. adgroupResults: Map campaign_id → tổng result, chỉ dùng ở cấp campaign. */
export function enrich(rows, level, adgroupResults = null) {
  return rows.map((r) => {
    const id = String(r[`${level}_id`]);
    const isReach = r.objective_type === 'REACH';
    // Mục tiêu REACH: reach cộng dồn sai, team tính kết quả bằng lượt hiển thị (cùng cách với etl-tiktok-ads).
    const results = isReach ? num(r.impressions) : level === 'campaign' ? (adgroupResults?.get(id) ?? 0) : num(r.result);
    const spend = num(r.spend);
    return {
      id,
      name: r[`${level}_name`] ?? '',
      parent: level === 'campaign' ? '' : (r.campaign_name ?? ''),
      objective: r.objective_type ?? '',
      spend,
      impressions: num(r.impressions),
      reach: num(r.reach),
      frequency: num(r.frequency),
      clicks: num(r.clicks),
      ctr: num(r.ctr),
      cpm: num(r.cpm),
      results,
      cpr: results > 0 ? spend / results : null,
      // Chỉ mục tiêu REACH. Reach là của riêng dòng này trên cả khoảng ngày: không cộng giữa các dòng.
      costPerReach: isReach && num(r.reach) > 0 ? (spend / num(r.reach)) * 1000 : null,
    };
  });
}

async function fetchRows(client, level, range) {
  const names = { campaign: ['campaign_name'], adgroup: ['adgroup_name', 'campaign_name'], ad: ['ad_name', 'campaign_name'] }[level];
  const main = client.report({
    level,
    dimensions: [`${level}_id`],
    metrics: [...names, 'objective_type', 'spend', 'impressions', 'reach', 'frequency', 'clicks', 'ctr', 'cpm', 'result'],
    ...range,
  });
  if (level !== 'campaign') return enrich(await main, level);
  // Cấp campaign TikTok luôn trả result = 0: cộng result của các ad group (kiểm chứng ở etl-tiktok-ads).
  const [rows, groups] = await Promise.all([main, client.report({ level: 'adgroup', dimensions: ['adgroup_id'], metrics: ['campaign_id', 'result'], ...range })]);
  const sums = new Map();
  for (const g of groups) sums.set(String(g.campaign_id), (sums.get(String(g.campaign_id)) ?? 0) + num(g.result));
  return enrich(rows, level, sums);
}

export function rowsMarkdown(rows, level) {
  const table = mdTable(
    [...rows].sort((a, b) => b.spend - a.spend).map((r) => ({
      ...r,
      spend: formatVnd(r.spend),
      impressions: formatNum(r.impressions),
      reach: formatNum(r.reach),
      frequency: formatNum(r.frequency, 2),
      ctr: `${formatNum(r.ctr, 2)}%`,
      cpm: formatVnd(r.cpm),
      results: formatNum(r.results),
      cpr: r.cpr === null ? '—' : r.cpr < 100 ? `${formatNum(r.cpr, 2)} ₫` : formatVnd(r.cpr),
      costPerReach: r.costPerReach === null ? '—' : formatVnd(Math.round(r.costPerReach)),
    })),
    [
      { key: 'name', label: LEVEL_LABEL[level] },
      ...(level === 'campaign' ? [] : [{ key: 'parent', label: 'Campaign' }]),
      { key: 'id', label: 'ID' },
      { key: 'objective', label: 'Mục tiêu' },
      { key: 'spend', label: 'Chi tiêu', align: 'right' },
      { key: 'impressions', label: 'Hiển thị', align: 'right' },
      { key: 'reach', label: 'Tiếp cận', align: 'right' },
      { key: 'frequency', label: 'Tần suất', align: 'right' },
      { key: 'ctr', label: 'CTR', align: 'right' },
      { key: 'cpm', label: 'CPM', align: 'right' },
      { key: 'results', label: 'Kết quả', align: 'right' },
      { key: 'cpr', label: 'Giá/KQ', align: 'right' },
      { key: 'costPerReach', label: 'Chi phí/1.000 tiếp cận', align: 'right' },
    ]
  );
  // Không cộng kết quả: mỗi mục tiêu tính kết quả một kiểu.
  return `${table}\n\nTổng chi tiêu ${formatVnd(rows.reduce((s, r) => s + r.spend, 0))}. Kết quả do TikTok tính theo mục tiêu tối ưu (mục tiêu REACH: lượt hiển thị), không cộng hay so giữa các mục tiêu khác nhau.`;
}

function median(nums) {
  const s = [...nums].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return !s.length ? null : s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Hàm thuần. Campaign đắt so với trung vị CÙNG mục tiêu (mỗi mục tiêu tính kết quả một kiểu); đối tượng có tần suất cao. */
export function analyzeRows(campaigns, adgroups, { expensiveRatio = 1.5, freqThreshold = 3 } = {}) {
  const medians = new Map();
  for (const o of new Set(campaigns.map((c) => c.objective))) medians.set(o, median(campaigns.filter((c) => c.objective === o && c.cpr !== null).map((c) => c.cpr)));
  const price = (v) => `${formatNum(v, 2)} ₫`;
  const expensive = [];
  for (const c of campaigns) {
    const med = medians.get(c.objective);
    if (c.cpr !== null && med !== null && c.cpr > med * expensiveRatio) expensive.push({ ...c, reason: `Giá/KQ ${price(c.cpr)}, trên ${formatNum(expensiveRatio, 1)} lần trung vị ${price(med)} của ${c.objective || 'cùng mục tiêu'}` });
    else if (c.results === 0 && c.spend > 0) expensive.push({ ...c, reason: `chi ${formatVnd(c.spend)} nhưng 0 kết quả` });
  }
  const highFreq = [...campaigns.map((r) => ({ ...r, level: 'campaign' })), ...adgroups.map((r) => ({ ...r, level: 'adgroup' }))].filter((r) => r.frequency >= freqThreshold);
  return { medians, expensive, highFreq, freqThreshold };
}

/** Tổng hợp campaign đắt và tần suất cao. Chỉ đọc. */
export async function analyze(client, opts = {}) {
  const range = resolveRange(opts);
  const [campaigns, adgroups] = await Promise.all([fetchRows(client, 'campaign', range), fetchRows(client, 'adgroup', range)]);
  const head = `**PHÂN TÍCH** · ${range.since} → ${range.until} (giờ tài khoản, UTC+7)`;
  if (!campaigns.length) return `${head}\n\nKhông có số liệu trong khoảng này.`;
  const a = analyzeRows(campaigns, adgroups);
  const list = (rows, f) => (rows.length ? rows.map(f) : ['- Không có.']);
  return [
    head,
    '',
    rowsMarkdown(campaigns, 'campaign'),
    '',
    '**Campaign đắt** (so trong cùng mục tiêu)',
    ...list(a.expensive, (e) => `- ${e.name} (${e.id}): ${e.reason}`),
    '',
    `**Tần suất từ ${formatNum(a.freqThreshold, 1)} trở lên**`,
    ...list(a.highFreq, (r) => `- [${LEVEL_LABEL[r.level]}] ${r.name} (${r.id}): tần suất ${formatNum(r.frequency, 2)}, chi ${formatVnd(r.spend)}`),
    '',
    'Chỉ là gợi ý để xem lại.',
  ].join('\n');
}

export async function report(client, opts = {}) {
  const range = resolveRange(opts);
  const level = opts.level ?? 'campaign';
  if (!LEVELS.includes(level)) throw new Error(`level phải là ${LEVELS.join(' | ')}`);
  let rows = await fetchRows(client, level, range);
  if (opts.nameContains) {
    const q = String(opts.nameContains).toLowerCase();
    rows = rows.filter((r) => `${r.name} ${r.parent}`.toLowerCase().includes(q));
  }
  const head = `**BÁO CÁO ${LEVEL_LABEL[level].toUpperCase()}** · ${range.since} → ${range.until} (giờ tài khoản, UTC+7)`;
  if (!rows.length) return `${head}\n\nKhông có số liệu trong khoảng này.`;
  const note = level === 'ad' ? '\n\nAd Smart+: ID và tên ở đây là của creative do TikTok ghép, khác ID và tên hiện trên TikTok Ads Manager.' : '';
  return `${head}\n\n${rowsMarkdown(rows, level)}${note}`;
}
