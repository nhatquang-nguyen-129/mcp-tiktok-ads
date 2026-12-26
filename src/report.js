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
    ]
  );
  // Không cộng kết quả: mỗi mục tiêu tính kết quả một kiểu.
  return `${table}\n\nTổng chi tiêu ${formatVnd(rows.reduce((s, r) => s + r.spend, 0))}. Kết quả do TikTok tính theo mục tiêu tối ưu (mục tiêu REACH: lượt hiển thị), không cộng hay so giữa các mục tiêu khác nhau.`;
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
