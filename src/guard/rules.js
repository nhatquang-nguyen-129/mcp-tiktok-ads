// Allowlist cho MỌI lệnh ghi lên TikTok API.
// Nguyên tắc: không khớp rõ ràng một quy tắc cho phép => từ chối.
// Khác Meta (ghi vào /{id}): TikTok có endpoint riêng cho từng việc và ID nằm trong body, nên guard kiểm tra cả hai.

import { GuardError } from './errors.js';
import { assertTrackInScope } from './scope.js';

/** Endpoint ghi được phép → cấp đối tượng và khoá ID trong body. Mở thêm việc (ngân sách, tạo mới…) thì thêm ở đây kèm test. */
export const WRITE_ENDPOINTS = Object.freeze({
  '/campaign/status/update/': Object.freeze({ type: 'campaign', idsKey: 'campaign_ids' }),
  '/adgroup/status/update/': Object.freeze({ type: 'adgroup', idsKey: 'adgroup_ids' }),
  '/ad/status/update/': Object.freeze({ type: 'ad', idsKey: 'ad_ids' }),
});
export const STATUSES = Object.freeze(['ENABLE', 'DISABLE']); // DELETE không bao giờ được phép

export function statusEndpoint(type) {
  const hit = Object.entries(WRITE_ENDPOINTS).find(([, e]) => e.type === type);
  return hit ? { path: hit[0], idsKey: hit[1].idsKey } : null;
}

function fail(code, msg) {
  throw new GuardError(code, msg);
}

/**
 * Kiểm tra một lệnh ghi. Ném GuardError nếu không được phép.
 * req: { method, path, params }
 * ctx: { config: { accountId, allowWrite, allowActivate, tracks, nameShape }, target: { id, type, account_id, campaign_name, automation } }
 */
export function assertWriteAllowed(req, ctx) {
  const cfg = ctx?.config;
  if (!cfg || !/^\d+$/.test(String(cfg.accountId ?? ''))) fail('CONFIG', 'Cấu hình guard thiếu hoặc sai advertiser ID.');
  if (cfg.allowWrite !== true) fail('WRITE_DISABLED', 'Tài khoản này đang ở chế độ chỉ đọc (account.json allow_write).');

  const { method, path, params } = req ?? {};
  if (method !== 'POST') fail('FORBIDDEN_METHOD', `Phương thức ${method} bị cấm.`);
  if (typeof path !== 'string' || !Object.hasOwn(WRITE_ENDPOINTS, path)) fail('FORBIDDEN_ENDPOINT', `Endpoint bị cấm: POST ${String(path)}`);
  if (!params || typeof params !== 'object' || Array.isArray(params)) fail('INVALID_PARAMS', 'Payload phải là object.');

  const ep = WRITE_ENDPOINTS[path];
  // advertiser_id cũng bị cấm ở đây: client tự gắn từ cấu hình.
  for (const k of Object.keys(params)) {
    if (k !== ep.idsKey && k !== 'operation_status') fail('FORBIDDEN_FIELD', `Field "${k}" bị cấm ở ${path}.`);
  }
  // Mỗi thao tác đúng một đối tượng: không có chuyện TikTok nhận một phần danh sách.
  const ids = params[ep.idsKey];
  if (!Array.isArray(ids) || ids.length !== 1 || typeof ids[0] !== 'string' || !/^\d+$/.test(ids[0])) {
    fail('INVALID_PARAMS', `${ep.idsKey} phải là mảng đúng một ID dạng chuỗi số.`);
  }
  if (!STATUSES.includes(params.operation_status)) fail('FORBIDDEN_FIELD', `operation_status=${params.operation_status} bị cấm (chỉ ${STATUSES.join(' / ')}).`);

  const t = ctx.target;
  if (!t || String(t.id) !== ids[0] || t.type !== ep.type) fail('TARGET_UNKNOWN', `POST ${path}: chưa xác minh được đối tượng (phải đọc từ API trước).`);
  if (String(t.account_id) !== String(cfg.accountId)) fail('FORBIDDEN_ENDPOINT', `${ep.type} ${t.id} thuộc tài khoản khác.`);
  // Camp Smart+ dùng nhóm endpoint /smart_plus/ và ID ad khác; chưa kiểm chứng nên chặn. Thiếu thông tin cũng chặn.
  if (t.automation !== 'MANUAL') fail('SMART_PLUS_UNSUPPORTED', `${ep.type} ${t.id}: campaign loại ${t.automation ?? 'không rõ'}, agent mới chỉ ghi được campaign MANUAL. Làm tay trên TikTok Ads Manager.`);
  assertTrackInScope(cfg, t.campaign_name, `Campaign của ${ep.type} ${t.id}`);
  if (params.operation_status === 'ENABLE' && cfg.allowActivate !== true) fail('ACTIVATE_DISABLED', 'Tài khoản này không cho agent bật (account.json allow_activate).');
  return { type: ep.type, id: ids[0] };
}
