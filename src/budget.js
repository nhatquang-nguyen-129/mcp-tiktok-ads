// Đọc file ngân sách (Google Sheet) để biết ngân sách tổng của campaign: chỉ đọc, không ghi gì.
// Tên tab, cột khớp, cột ngân sách, bộ lọc do rules/{COMPANY}/{DEPARTMENT}/budget-sheet.json khai báo; cấu trúc tên campaign ở naming.json.
// ID của sheet đọc từ Secret Manager (cfg.budgetSheetId), không log.

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { GoogleAuth } from 'google-auth-library';
import { formatVnd } from './guard/index.js';
import { nameParts } from './guard/scope.js';
import { todayVN } from './format.js';

function bad(msg) {
  throw new Error(`budget-sheet.json: ${msg}`);
}
const str = (v, where) => {
  if (typeof v !== 'string' || !v.trim()) bad(`${where} phải là chuỗi.`);
  return v.trim();
};

/** Kiểm tra và chuẩn hoá budget-sheet.json. match_columns: { <thành phần tên campaign>: <cột trong sheet> }. Hàm thuần. */
export function parseBudgetSheet(json, naming) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) bad('phải là object.');
  const tab = str(json.tab, 'tab');
  if (!tab.includes('{MM}') || !tab.includes('{YYYY}')) bad('tab phải có {MM} và {YYYY}.');
  const headerRow = json.header_row ?? 1;
  if (!Number.isInteger(headerRow) || headerRow < 1) bad('header_row phải là số nguyên ≥ 1.');
  const entries = (o) => Object.entries(o ?? {}).filter(([k]) => !k.startsWith('_'));
  const match = entries(json.match_columns).map(([part, col]) => {
    const index = naming.parts.indexOf(part);
    if (index < 0 || index === naming.year || index === naming.month) bad(`match_columns.${part} không phải thành phần khớp được trong naming.json.`);
    return { index, column: str(col, `match_columns.${part}`) };
  });
  if (!match.length) bad('match_columns trống.');
  const lowPct = json.low_remaining_pct ?? 10;
  if (typeof lowPct !== 'number' || lowPct < 0 || lowPct > 100) bad('low_remaining_pct phải là số từ 0 đến 100.');
  const bc = json.budget_columns ?? bad('thiếu budget_columns.');
  return Object.freeze({
    tab,
    headerRow,
    naming,
    match,
    monthColumn: str(json.month_column, 'month_column'),
    filters: entries(json.filters).map(([column, value]) => ({ column, value: str(value, `filters.${column}`) })),
    budgetColumns: { initial: str(bc.initial, 'budget_columns.initial'), adjusted: str(bc.adjusted, 'budget_columns.adjusted'), additional: str(bc.additional, 'budget_columns.additional') },
    lowRemainingPct: lowPct,
  });
}

/** Không có file => null (tính năng tắt). */
export function loadBudgetSheet(rulesDir, naming) {
  const file = join(rulesDir, 'budget-sheet.json');
  return existsSync(file) ? parseBudgetSheet(JSON.parse(readFileSync(file, 'utf8')), naming) : null;
}

/** Đọc một tab bằng Sheets API với service account của Cloud Run (ADC). Tab không có => null. */
export function createSheetsFetcher(sheetId) {
  const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'] });
  return async (tab) => {
    const client = await auth.getClient();
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/${encodeURIComponent(`'${tab}'`)}?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`;
    try {
      const r = await client.request({ url });
      return r.data?.values ?? [];
    } catch (e) {
      const msg = String(e.response?.data?.error?.message ?? e.message ?? '');
      if (e.response?.status === 400 && /Unable to parse range/i.test(msg)) return null;
      throw new Error(`Không đọc được file ngân sách (${e.response?.status ?? 'lỗi mạng'}): kiểm tra Sheets API đã bật và service account đã được share quyền xem.`);
    }
  };
}

const norm = (v) => String(v ?? '').trim();

/** "2026-12", "2026-12-01", "12/2026", "01/12/2026" → { y, m }. */
function yearMonth(v) {
  const s = norm(v);
  let m = s.match(/^(\d{4})[-/.](\d{1,2})(?:[-/.]\d{1,2})?$/);
  if (m) return { y: Number(m[1]), m: Number(m[2]) };
  m = s.match(/^(?:\d{1,2}[-/.])?(\d{1,2})[-/.](\d{4})$/);
  return m ? { y: Number(m[2]), m: Number(m[1]) } : null;
}

function amount(v) {
  if (v === undefined || v === null || v === '') return 0;
  if (typeof v === 'number') return Math.round(v);
  const s = String(v).replace(/[.,\s₫đ]/g, '');
  return /^-?\d+$/.test(s) ? Number(s) : NaN;
}

/**
 * lookup(campaignName, { now }) →
 *   tìm được: { campaign, found: true, tab, row, initial, adjusted, additional, total, spent, remaining, campaigns, lowPct }
 *   không:    { campaign, found: false, reason, detail }
 * spent = tổng chi trong tháng của MỌI campaign trên tài khoản cùng dòng ngân sách (so theo tên). Không đọc được => null, không coi là 0.
 */
export function createBudgetLookup({ config, fetchTab, client, cacheMs = 60_000 }) {
  const { naming } = config;
  const cache = new Map();
  async function rows(tab) {
    const hit = cache.get(tab);
    if (hit && hit.exp > Date.now()) return hit.values;
    const values = await fetchTab(tab);
    cache.set(tab, { values, exp: Date.now() + cacheMs });
    return values;
  }

  async function spending(parts, year, month, now) {
    const same = (name) => {
      const p = nameParts(name, naming);
      return p && p[naming.year] === parts[naming.year] && p[naming.month] === parts[naming.month] && config.match.every((x) => p[x.index] === parts[x.index]);
    };
    const campaigns = (await client.listCampaigns()).filter((c) => same(c.campaign_name)).map((c) => ({ id: String(c.campaign_id), name: c.campaign_name, status: c.operation_status }));
    const mm = String(month).padStart(2, '0');
    const since = `${year}-${mm}-01`;
    const last = `${year}-${mm}-${String(new Date(Date.UTC(year, month, 0)).getUTCDate()).padStart(2, '0')}`;
    const today = todayVN(0, now);
    if (!campaigns.length || today < since) return { campaigns, spent: 0 };
    // Lấy cả tài khoản rồi lọc theo ID: không phụ thuộc cú pháp filtering của báo cáo.
    const ids = new Set(campaigns.map((c) => c.id));
    const report = await client.report({ level: 'campaign', dimensions: ['campaign_id'], metrics: ['spend'], since, until: today < last ? today : last });
    return { campaigns, spent: Math.round(report.filter((r) => ids.has(String(r.campaign_id))).reduce((a, r) => a + (Number(r.spend) || 0), 0)) };
  }

  return async function lookup(campaignName, { now = Date.now() } = {}) {
    const none = (reason, detail, tab) => ({ campaign: campaignName, found: false, reason, detail, ...(tab ? { tab } : {}) });
    const parts = nameParts(campaignName, naming);
    const month = parts ? naming.months.indexOf(parts[naming.month]) + 1 : 0;
    const year = parts ? Number(parts[naming.year]) : NaN;
    if (!month || !Number.isInteger(year)) return none('bad_name', 'Tên campaign không đủ thành phần hoặc sai năm / tháng.');
    const tab = config.tab.replace('{MM}', String(month).padStart(2, '0')).replace('{YYYY}', String(year));
    let values;
    try {
      values = await rows(tab);
    } catch (e) {
      return none('unavailable', e.message, tab);
    }
    if (values === null) return none('no_tab', `Không có tab ${tab}.`, tab);
    const header = (values[config.headerRow - 1] ?? []).map(norm);
    const col = (name) => header.indexOf(name);
    const needed = [...config.match.map((x) => x.column), config.monthColumn, ...config.filters.map((f) => f.column), ...Object.values(config.budgetColumns)];
    const missing = [...new Set(needed.filter((c) => col(c) < 0))];
    if (missing.length) return none('missing_columns', `Tab ${tab} thiếu cột: ${missing.join(', ')}.`, tab);

    const hits = [];
    values.slice(config.headerRow).forEach((r, i) => {
      if (config.filters.some((f) => norm(r[col(f.column)]) !== f.value)) return;
      if (config.match.some((x) => norm(r[col(x.column)]) !== parts[x.index])) return;
      const ym = yearMonth(r[col(config.monthColumn)]);
      if (ym && ym.y === year && ym.m === month) hits.push({ r, row: config.headerRow + i + 1 });
    });
    if (!hits.length) return none('no_row', `Không có dòng khớp trong tab ${tab}.`, tab);
    if (hits.length > 1) return none('ambiguous', `Có ${hits.length} dòng khớp trong tab ${tab} (dòng ${hits.map((h) => h.row).join(', ')}).`, tab);

    const { r, row } = hits[0];
    const [initial, adjusted, additional] = ['initial', 'adjusted', 'additional'].map((k) => amount(r[col(config.budgetColumns[k])]));
    if ([initial, adjusted, additional].some(Number.isNaN)) return none('unavailable', `Dòng ${row} của tab ${tab} có ô ngân sách không phải số.`, tab);
    const total = initial + adjusted + additional;
    let spend = { campaigns: [], spent: null };
    try {
      spend = await spending(parts, year, month, now);
    } catch {
      /* không đọc được số đã chi thì vẫn hiện ngân sách, spent = null */
    }
    return { campaign: campaignName, found: true, tab, row, initial, adjusted, additional, total, ...spend, remaining: spend.spent === null ? null : total - spend.spent, lowPct: config.lowRemainingPct };
  };
}

/** Trạng thái nặng nhất: ok | low | over | used_up | unknown_spend | missing. */
export function budgetState(b) {
  if (!b.found) return 'missing';
  if (b.total <= 0) return 'used_up';
  if (b.spent === null) return 'unknown_spend';
  if (b.spent > b.total) return 'over';
  return b.remaining <= b.total * (b.lowPct / 100) ? 'low' : 'ok';
}

/** Một dòng tiếng Việt cho Claude. */
export function budgetMarkdown(b) {
  if (!b.found) return `Ngân sách ${b.campaign}: KHÔNG tìm thấy dòng ngân sách. ${b.detail ?? ''}`.trim();
  const flag = { used_up: ' · ⚠️ TỔNG ≤ 0, kiểm tra lại sheet', over: ' · ⚠️ ĐÃ CHI VƯỢT TỔNG', low: ' · ⚠️ GẦN HẾT NGÂN SÁCH' }[budgetState(b)] ?? '';
  const spent = b.spent === null ? ' · chưa đọc được số đã chi' : ` · đã chi trong tháng ${formatVnd(b.spent)} (${b.campaigns.length} campaign cùng dòng) · còn ${formatVnd(b.remaining)}`;
  return `Ngân sách ${b.campaign} (tab ${b.tab}, dòng ${b.row}): tổng ${formatVnd(b.total)} = ban đầu ${formatVnd(b.initial)} + điều chỉnh ${formatVnd(b.adjusted)} + bổ sung ${formatVnd(b.additional)}${spent}${flag}`;
}

/** Gắn ngân sách vào plan (plan.budgets) cho mọi campaign plan đụng tới. Chỉ hiển thị, không chặn. */
export async function attachBudgets(plan, lookup) {
  const names = [...new Set(plan.ops.map((op) => op.target?.campaign_name).filter(Boolean))];
  plan.budgets = [];
  for (const n of names) plan.budgets.push(lookup ? await lookup(n) : { campaign: n, found: false, reason: 'unavailable', detail: 'Chưa cấu hình file ngân sách.' });
  return plan;
}
