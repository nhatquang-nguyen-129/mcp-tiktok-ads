// Client TikTok API for Business tối giản. Token gửi qua header Access-Token (không nằm trong URL hay body).
// Lệnh ghi duy nhất là postGuarded(), luôn chạy assertWriteAllowed() trước khi gửi.
// advertiser_id do client tự gắn từ cấu hình: bên gọi không truyền được tài khoản khác.

import { assertWriteAllowed } from './guard/index.js';
import { guardConfig } from './config.js';
import { redact } from './redact.js';

const HOST = 'https://business-api.tiktok.com/open_api';
const RETRY_MS = 3000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Endpoint đọc được phép gọi. Thêm endpoint mới thì thêm vào đây. */
export const READ_PATHS = Object.freeze([
  '/advertiser/info/',
  '/campaign/get/',
  '/adgroup/get/',
  '/ad/get/',
  '/smart_plus/ad/get/',
  '/report/integrated/get/',
  '/identity/get/',
  '/identity/video/info/',
  '/tt_video/info/',
]);

// Cấp đối tượng → endpoint đọc, khoá lọc và trường tên.
const LEVELS = Object.freeze({
  campaign: { path: '/campaign/get/', filter: 'campaign_ids' },
  adgroup: { path: '/adgroup/get/', filter: 'adgroup_ids' },
  ad: { path: '/ad/get/', filter: 'ad_ids' },
});

export class TikTokApiError extends Error {
  constructor(status, body) {
    const b = body || {};
    super(redact(`TikTok API lỗi (HTTP ${status}, code ${b.code ?? '?'}): ${b.message || 'không có thông báo'}`));
    this.name = 'TikTokApiError';
    this.status = status;
    this.code = b.code;
    this.requestId = b.request_id;
  }
}

/**
 * Lỗi đáng thử lại một lần, CHỈ với lệnh đọc. Nghĩa của 40100 chưa kiểm chứng (các nguồn nói khác nhau: giới hạn tần suất
 * hoặc token không hợp lệ); thử lại một lần vô hại trong cả hai trường hợp.
 */
export function isRetryable(e) {
  return e instanceof TikTokApiError && (e.status === 429 || e.status >= 500 || [40100, 50000, 50001].includes(Number(e.code)));
}

/** Mảng và object gửi trên query string dưới dạng JSON. */
function encodeQuery(params) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    sp.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  }
  return sp.toString();
}

export function createClient(cfg, { fetchImpl = (...a) => fetch(...a) } = {}) {
  const base = `${HOST}/${cfg.apiVersion}`;

  async function request(method, path, params) {
    const headers = { 'Access-Token': cfg.token };
    let url = base + path;
    let body;
    if (method === 'GET') url += `?${encodeQuery(params)}`;
    else {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(params);
    }
    let res;
    let text;
    try {
      res = await fetchImpl(url, { method, headers, body, signal: AbortSignal.timeout(60_000) });
      text = await res.text();
    } catch (e) {
      const unknown = method === 'POST' ? ' KHÔNG RÕ TikTok đã nhận lệnh chưa: kiểm tra trên TikTok Ads Manager trước khi làm lại.' : '';
      throw new Error(redact(`Không gọi được TikTok API: ${e.message}.${unknown}`));
    }
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new TikTokApiError(res.status, { message: text.slice(0, 300) });
    }
    // TikTok có thể trả HTTP 200 kèm code khác 0: đó vẫn là lỗi.
    if (!res.ok || json?.code !== 0) throw new TikTokApiError(res.status, json);
    return json.data ?? {};
  }

  async function get(path, params = {}) {
    if (!READ_PATHS.includes(path)) throw new Error(`Endpoint đọc không được phép: ${path}`);
    const full = path === '/advertiser/info/' ? { ...params, advertiser_ids: [cfg.accountId] } : { ...params, advertiser_id: cfg.accountId };
    try {
      return await request('GET', path, full);
    } catch (e) {
      if (!isRetryable(e)) throw e;
      await sleep(cfg.retryMs ?? RETRY_MS);
      return request('GET', path, full);
    }
  }

  /** Lấy hết các trang. Quá maxPages thì báo lỗi, không trả danh sách thiếu. */
  async function getAll(path, params = {}, { pageSize = 1000, maxPages = 50 } = {}) {
    const out = [];
    for (let page = 1; ; page++) {
      const d = await get(path, { ...params, page, page_size: pageSize });
      const list = d.list ?? [];
      out.push(...list);
      const total = d.page_info?.total_page;
      if (!list.length || (total === undefined ? list.length < pageSize : page >= total)) return out;
      if (page >= maxPages) throw new Error(`Danh sách ${path} dài quá ${maxPages} trang, thu hẹp điều kiện.`);
    }
  }

  async function advertiserInfo() {
    const d = await get('/advertiser/info/');
    return d.list?.[0] ?? null;
  }

  async function listCampaigns() {
    return getAll('/campaign/get/');
  }

  /** Dòng báo cáo đã làm phẳng: { ...dimensions, ...metrics }. */
  async function report({ level, dimensions, metrics, since, until, filtering }) {
    const rows = await getAll('/report/integrated/get/', {
      report_type: 'BASIC',
      data_level: `AUCTION_${level.toUpperCase()}`,
      dimensions,
      metrics,
      start_date: since,
      end_date: until,
      filtering,
    });
    return rows.map((r) => ({ ...r.metrics, ...r.dimensions }));
  }

  async function readOne(level, id) {
    const d = await get(LEVELS[level].path, { filtering: { [LEVELS[level].filter]: [String(id)] } });
    const o = (d.list ?? []).find((x) => String(x[`${level}_id`]) === String(id));
    if (!o) throw new Error(`Không có ${level} ${id} trong tài khoản này.`);
    return o;
  }

  /** Đọc đối tượng để guard xác minh cấp, tài khoản, campaign cha và trạng thái hiện tại. */
  async function fetchTarget(level, id) {
    if (!Object.hasOwn(LEVELS, level)) throw new Error('level phải là campaign | adgroup | ad');
    if (!/^\d+$/.test(String(id))) throw new Error(`ID không hợp lệ: ${id}`);
    const o = await readOne(level, id);
    const c = level === 'campaign' ? o : await readOne('campaign', o.campaign_id);
    return {
      id: String(id),
      type: level,
      name: o[`${level}_name`],
      account_id: String(o.advertiser_id ?? ''),
      status: o.operation_status,
      campaign_id: String(c.campaign_id),
      campaign_name: c.campaign_name,
      automation: c.campaign_automation_type ?? null,
      objective_type: c.objective_type ?? null,
      // Thiếu budget_optimize_on thì coi là không rõ (null): guard không cho đổi ngân sách.
      campaign_cbo: typeof c.budget_optimize_on === 'boolean' ? c.budget_optimize_on : null,
      ...(level === 'ad' ? {} : { budget: Number(o.budget) || 0, budget_mode: o.budget_mode ?? null, create_time: o.create_time ?? null }),
      ...(o.adgroup_id && level === 'ad' ? { adgroup_id: String(o.adgroup_id) } : {}),
    };
  }

  /** Ad group hoặc ad của các campaign. Lọc lại theo campaign_id, không phụ thuộc việc TikTok có áp bộ lọc hay không. */
  async function listChildren(level, campaignIds) {
    const ids = new Set(campaignIds.map(String));
    if (!ids.size) return [];
    // Bộ lọc nhận tối đa 100 ID; nhiều hơn thì đọc cả tài khoản.
    const filtering = ids.size <= 100 ? { campaign_ids: [...ids] } : undefined;
    return (await getAll(LEVELS[level].path, { filtering })).filter((o) => ids.has(String(o.campaign_id)));
  }

  /** Lệnh ghi duy nhất. Guard chạy ngay trước khi gửi, không có đường vòng, không tự gửi lại. */
  async function postGuarded(path, params, { target } = {}) {
    assertWriteAllowed({ method: 'POST', path, params }, { config: guardConfig(cfg), target });
    return request('POST', path, { ...params, advertiser_id: cfg.accountId });
  }

  return { get, getAll, advertiserInfo, listCampaigns, report, fetchTarget, listChildren, postGuarded };
}
