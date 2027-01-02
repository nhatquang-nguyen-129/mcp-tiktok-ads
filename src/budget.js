// File ngân sách (Google Sheet): tra ngân sách tổng của campaign, đọc / ghi ô (createSheetsIO, chỉ khi allow_write: true), bảng phân loại.
// Tên tab, cột khớp, cột ngân sách, bộ lọc do rules/{COMPANY}/{DEPARTMENT}/budget-sheet.json khai báo; cấu trúc tên campaign ở naming.json.
// ID của sheet đọc từ Secret Manager (cfg.budgetSheetId), không log.

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { GoogleAuth } from 'google-auth-library';
import { formatVnd } from './guard/index.js';
import { nameParts } from './guard/scope.js';
import { mdTable, todayVN } from './format.js';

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
  const filters = Object.freeze(entries(json.filters).map(([column, value]) => ({ column, value: str(value, `filters.${column}`) })));
  return Object.freeze({
    tab,
    headerRow,
    naming,
    match,
    monthColumn: str(json.month_column, 'month_column'),
    filters,
    budgetColumns: { initial: str(bc.initial, 'budget_columns.initial'), adjusted: str(bc.adjusted, 'budget_columns.adjusted'), additional: str(bc.additional, 'budget_columns.additional') },
    lowRemainingPct: lowPct,
    manage: parseManage(json.manage, filters),
    taxonomy: parseTaxonomy(json.taxonomy),
  });
}

const intIn = (v, def, lo, hi, where) => {
  const x = v ?? def;
  if (!Number.isInteger(x) || x < lo || x > hi) bad(`${where} phải là số nguyên từ ${lo} đến ${hi}.`);
  return x;
};

/**
 * Mục manage của budget-sheet.json: quản lý ngân sách trong sheet (báo cáo, phân bổ, điều chuyển, bổ sung).
 * Không có mục này => các tool quản lý ngân sách tắt. Nền tảng của service lấy từ filters[platform_column]: chỉ đọc / ghi dòng của nền tảng đó.
 */
function parseManage(m, filters) {
  if (m === undefined || m === null) return null;
  if (typeof m !== 'object' || Array.isArray(m)) bad('manage phải là object.');
  const cap = m.cap ?? bad('thiếu manage.cap.');
  const cc = cap.columns ?? bad('thiếu manage.cap.columns.');
  const capColumns = Object.freeze(Object.fromEntries(['month', 'budget_group', 'platform', 'cap_type', 'amount'].map((k) => [k, str(cc[k], `manage.cap.columns.${k}`)])));
  const ct = cap.types ?? bad('thiếu manage.cap.types.');
  const platformColumn = str(m.platform_column, 'manage.platform_column');
  const pf = filters.find((x) => x.column === platformColumn);
  if (!pf) bad(`manage.platform_column (${platformColumn}) phải có trong filters để service chỉ đụng tới dòng của một nền tảng.`);
  if (!Array.isArray(m.budget_groups) || !m.budget_groups.length) bad('manage.budget_groups phải là danh sách.');
  const t = m.transfer ?? {};
  return Object.freeze({
    capTab: str(cap.tab, 'manage.cap.tab'),
    capColumns,
    capTypes: Object.freeze({ initial: str(ct.initial, 'manage.cap.types.initial'), additional: str(ct.additional, 'manage.cap.types.additional') }),
    groupColumn: str(m.group_column, 'manage.group_column'),
    platformColumn,
    platform: pf.value,
    budgetGroups: Object.freeze(m.budget_groups.map((g, i) => str(g, `manage.budget_groups[${i}]`))),
    labelColumns: Object.freeze((m.label_columns ?? []).map((c, i) => str(c, `manage.label_columns[${i}]`))),
    protectedTabs: Object.freeze((m.protected_tabs ?? []).map((c, i) => str(c, `manage.protected_tabs[${i}]`))),
    historyMonths: intIn(m.history_months, 3, 1, 12, 'manage.history_months'),
    keepIfSpentPct: intIn(m.keep_if_spent_pct, 50, 0, 100, 'manage.keep_if_spent_pct'),
    reservePct: intIn(m.reserve_pct, 10, 0, 90, 'manage.reserve_pct'),
    defaultAllocation: m.default_allocation
      ? Object.freeze({
          column: str(m.default_allocation.column, 'manage.default_allocation.column'),
          values: Object.freeze(m.default_allocation.values.map((v, i) => str(v, `manage.default_allocation.values[${i}]`))),
          exclude: Object.freeze(
            Object.fromEntries(Object.entries(m.default_allocation.exclude ?? {}).filter(([k]) => !k.startsWith('_')).map(([c, vs]) => [str(c, 'manage.default_allocation.exclude'), Object.freeze(vs.map((v, i) => str(v, `manage.default_allocation.exclude.${c}[${i}]`)))]))
          ),
        })
      : null,
    allocationRounding: m.allocation_rounding
      ? Object.freeze({ small: intIn(m.allocation_rounding.small, 5_000_000, 1, 1_000_000_000, 'manage.allocation_rounding.small'), step: intIn(m.allocation_rounding.step, 10_000_000, 1, 1_000_000_000, 'manage.allocation_rounding.step') })
      : null,
    roundTo: intIn(m.round_to, 100_000, 1, 100_000_000, 'manage.round_to'),
    bufferPct: intIn(t.buffer_pct, 10, 0, 100, 'manage.transfer.buffer_pct'),
    minTransfer: intIn(t.min_transfer, 500_000, 0, 1_000_000_000, 'manage.transfer.min_transfer'),
    paceDays: intIn(t.pace_days, 7, 1, 31, 'manage.transfer.pace_days'),
    maxOpsPerPlan: intIn(m.max_ops_per_plan, 200, 1, 1000, 'manage.max_ops_per_plan'),
  });
}

/** Mục taxonomy: tab bảng phân loại sản phẩm và các cột được hiện (read_taxonomy). Không có => null. */
function parseTaxonomy(t) {
  if (!t) return null;
  if (!Array.isArray(t.show_columns) || !t.show_columns.length) bad('taxonomy.show_columns phải là danh sách cột.');
  return Object.freeze({ tab: str(t.tab, 'taxonomy.tab'), showColumns: Object.freeze(t.show_columns.map((c, i) => str(c, `taxonomy.show_columns[${i}]`))), maxRows: intIn(t.max_rows, 60, 1, 500, 'taxonomy.max_rows') });
}

/** Không có file => null (tính năng tắt). */
export function loadBudgetSheet(rulesDir, naming) {
  const file = join(rulesDir, 'budget-sheet.json');
  return existsSync(file) ? parseBudgetSheet(JSON.parse(readFileSync(file, 'utf8')), naming) : null;
}

/** Đọc một tab bằng Sheets API với service account của Cloud Run (ADC). Tab không có => null. */
export function createSheetsFetcher(sheetId, { scopes = ['https://www.googleapis.com/auth/spreadsheets.readonly'] } = {}) {
  const auth = new GoogleAuth({ scopes });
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

/**
 * Đọc và ghi sheet ngân sách cho plan ngân sách đã được người duyệt. Chỉ ghi giá trị ô (values:batchUpdate, RAW), không thêm / xoá dòng hay tab.
 * Giới hạn ô nào được ghi nằm ở guard (src/guard/sheet.js), kiểm tra lại ngay trước khi gọi hàm này.
 */
export function createSheetsIO(sheetId, { allowWrite = false } = {}) {
  if (allowWrite !== true) return { read: createSheetsFetcher(sheetId) }; // chỉ đọc: scope readonly, không có hàm write
  const scopes = ['https://www.googleapis.com/auth/spreadsheets'];
  const read = createSheetsFetcher(sheetId, { scopes });
  const auth = new GoogleAuth({ scopes });
  async function write(updates) {
    const client = await auth.getClient();
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values:batchUpdate`;
    try {
      const r = await client.request({ url, method: 'POST', data: { valueInputOption: 'RAW', data: updates.map((u) => ({ range: `'${u.tab}'!${u.a1}`, values: [[u.value]] })) } });
      return { updated: r.data?.totalUpdatedCells ?? null };
    } catch (e) {
      throw new Error(`Không ghi được file ngân sách (${e.response?.status ?? 'lỗi mạng'}): kiểm tra service account đã được share quyền chỉnh sửa (Editor).`);
    }
  }
  return { read, write };
}

/** Số ngày còn lại của tháng, tính cả hôm nay (giờ VN). Tháng đã qua => 0, tháng chưa tới => cả tháng. */
export function daysLeftIn({ y, m }, now) {
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const [ty, tm, td] = todayVN(0, now).split('-').map(Number);
  const diff = ty * 12 + tm - (y * 12 + m);
  return diff < 0 ? last : diff > 0 ? 0 : last - td + 1;
}

export const norm = (v) => String(v ?? '').trim();

/** "2026-12", "2026-12-01", "12/2026", "01/12/2026" → { y, m }. */
export function yearMonth(v) {
  const s = norm(v);
  let m = s.match(/^(\d{4})[-/.](\d{1,2})(?:[-/.]\d{1,2})?$/);
  if (m) return { y: Number(m[1]), m: Number(m[2]) };
  m = s.match(/^(?:\d{1,2}[-/.])?(\d{1,2})[-/.](\d{4})$/);
  return m ? { y: Number(m[2]), m: Number(m[1]) } : null;
}

export function amount(v) {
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
    const campaigns = (await client.listCampaigns()).filter((c) => same(c.campaign_name)).map((c) => ({
      id: String(c.campaign_id),
      name: c.campaign_name,
      status: c.operation_status,
      automation: c.campaign_automation_type ?? null,
      cbo: typeof c.budget_optimize_on === 'boolean' ? c.budget_optimize_on : null,
      limit: c.budget_mode === 'BUDGET_MODE_TOTAL' ? Math.round(Number(c.budget) || 0) : 0, // Total limit, 0 = không đặt
      create_time: c.create_time ?? '',
      spent: 0,
    }));
    const mm = String(month).padStart(2, '0');
    const since = `${year}-${mm}-01`;
    const last = `${year}-${mm}-${String(new Date(Date.UTC(year, month, 0)).getUTCDate()).padStart(2, '0')}`;
    const today = todayVN(0, now);
    if (!campaigns.length || today < since) return { campaigns, spent: 0 };
    // Lấy cả tài khoản rồi lọc theo ID: không phụ thuộc cú pháp filtering của báo cáo.
    const ids = new Set(campaigns.map((c) => c.id));
    const report = await client.report({ level: 'campaign', dimensions: ['campaign_id'], metrics: ['spend'], since, until: today < last ? today : last });
    const by = new Map();
    for (const r of report) if (ids.has(String(r.campaign_id))) by.set(String(r.campaign_id), (by.get(String(r.campaign_id)) ?? 0) + (Number(r.spend) || 0));
    for (const c of campaigns) c.spent = Math.round(by.get(c.id) ?? 0);
    return { campaigns, spent: campaigns.reduce((a, c) => a + c.spent, 0) };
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

/** Total limit và số đã chi của từng campaign cùng dòng, cho read_budget. */
export function budgetCampaignsMarkdown(b) {
  if (!b.found || !b.campaigns?.length || b.spent === null) return '';
  return b.campaigns.map((c) => `- ${c.id} (${c.status === 'ENABLE' ? 'bật' : 'tắt'}): Total limit ${c.limit ? formatVnd(c.limit) : 'chưa đặt'} · đã chi ${formatVnd(c.spent)}`).join('\n');
}

/** Một dòng ngắn cho bản gọn của plan. */
export function budgetShort(b) {
  if (!b.found) return `Ngân sách ${b.campaign}: không tìm thấy dòng trên sheet`;
  const flag = { used_up: ' · ⚠️ TỔNG ≤ 0', over: ' · ⚠️ ĐÃ CHI VƯỢT TỔNG', low: ' · ⚠️ GẦN HẾT NGÂN SÁCH' }[budgetState(b)] ?? '';
  const total = b.total_before === undefined ? formatVnd(b.total) : `${formatVnd(b.total_before)} → ${formatVnd(b.total)} sau khi ghi sheet`;
  return `Ngân sách ${b.campaign}: ${b.remaining === null ? 'chưa đọc được số đã chi' : `còn ${formatVnd(b.remaining)}`} / tổng ${total}${flag}`;
}

/** Gắn ngân sách vào plan (plan.budgets) cho mọi campaign plan đụng tới. Chỉ hiển thị, không chặn. */
export async function attachBudgets(plan, lookup) {
  const names = [...new Set(plan.ops.map((op) => op.target?.campaign_name).filter(Boolean))];
  plan.budgets = [];
  for (const n of names) plan.budgets.push(lookup ? await lookup(n) : { campaign: n, found: false, reason: 'unavailable', detail: 'Chưa cấu hình file ngân sách.' });
  return plan;
}

/** Chữ thường, bỏ dấu tiếng Việt, để tìm không phân biệt dấu. */
const fold = (v) => norm(v).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd');

/**
 * Tra bảng phân loại sản phẩm (tab taxonomy của file ngân sách, người dùng quản lý; repo chỉ giữ phần giải thích).
 * query: chữ cần tìm (không phân biệt hoa thường, dấu) trong mọi cột hiển thị. Không có query: số nhóm theo cột đầu tiên.
 */
export async function readTaxonomy(read, conf, { query = '' } = {}) {
  const t = conf?.taxonomy;
  if (!t) throw new Error('Chưa cấu hình bảng phân loại (mục taxonomy của budget-sheet.json).');
  const values = await read(t.tab);
  if (values === null) return `Không có tab ${t.tab} trong file ngân sách.`;
  const header = (values[0] ?? []).map(norm);
  const idx = t.showColumns.map((c) => header.indexOf(c));
  const missing = t.showColumns.filter((_, i) => idx[i] < 0);
  if (missing.length) return `Tab ${t.tab} thiếu cột: ${missing.join(', ')}.`;
  const rows = values.slice(1).map((r) => idx.map((i) => norm(r[i]))).filter((r) => r.some(Boolean));
  const q = fold(query).trim();
  if (!q) {
    const by = new Map();
    for (const r of rows) by.set(r[0], (by.get(r[0]) ?? 0) + 1);
    return [`Bảng phân loại (tab ${t.tab}): ${rows.length} nhóm.`, ...[...by].map(([k, n]) => `- ${k || '(trống)'}: ${n}`), 'Truyền query (tên sản phẩm, mã, pillar…) để xem chi tiết.'].join('\n');
  }
  const hit = rows.filter((r) => r.some((v) => fold(v).includes(q)));
  if (!hit.length) return `Không có nhóm nào khớp "${query}" trong tab ${t.tab}.`;
  const cols = t.showColumns.map((c, i) => ({ key: String(i), label: c }));
  const shown = hit.slice(0, t.maxRows).map((r) => Object.fromEntries(r.map((v, i) => [String(i), v])));
  return [`${hit.length} nhóm khớp "${query}" (tab ${t.tab})${hit.length > t.maxRows ? `, hiện ${t.maxRows} nhóm đầu: thu hẹp query` : ''}:`, '', mdTable(shown, cols)].join('\n');
}
