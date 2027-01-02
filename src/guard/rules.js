// Allowlist cho MỌI lệnh ghi lên TikTok API.
// Nguyên tắc: không khớp rõ ràng một quy tắc cho phép => từ chối.
// Khác Meta (ghi vào /{id}): TikTok có endpoint riêng cho từng việc và ID nằm trong body, nên guard kiểm tra cả hai.

import { GuardError } from './errors.js';
import { assertTrackInScope } from './scope.js';
import { checkAdgroupBudget, checkCampaignUpdate, checkCampaignCreate, checkAdgroupCreate, checkAdCreate, checkAuthorize } from './create.js';

/**
 * Endpoint ghi được phép → cấp đối tượng. idsKey: endpoint đổi trạng thái. update: sửa đối tượng có sẵn. creates: tạo đối tượng mới
 * (target là đối tượng cha đã đọc hoặc vừa tạo trong plan). Mở thêm việc thì thêm ở đây kèm test.
 */
export const WRITE_ENDPOINTS = Object.freeze({
  '/campaign/status/update/': Object.freeze({ type: 'campaign', idsKey: 'campaign_ids' }),
  '/adgroup/status/update/': Object.freeze({ type: 'adgroup', idsKey: 'adgroup_ids' }),
  '/ad/status/update/': Object.freeze({ type: 'ad', idsKey: 'ad_ids' }),
  '/campaign/update/': Object.freeze({ type: 'campaign', update: checkCampaignUpdate }),
  '/adgroup/budget/update/': Object.freeze({ type: 'adgroup', update: checkAdgroupBudget }),
  '/campaign/create/': Object.freeze({ type: 'campaign', creates: checkCampaignCreate }),
  '/adgroup/create/': Object.freeze({ type: 'adgroup', creates: checkAdgroupCreate }),
  '/ad/create/': Object.freeze({ type: 'ad', creates: checkAdCreate }),
  '/tt_video/authorize/': Object.freeze({ type: 'post', creates: checkAuthorize }),
});
export const STATUSES = Object.freeze(['ENABLE', 'DISABLE']); // DELETE không bao giờ được phép

export function statusEndpoint(type) {
  const hit = Object.entries(WRITE_ENDPOINTS).find(([, e]) => e.type === type && e.idsKey);
  return hit ? { path: hit[0], idsKey: hit[1].idsKey } : null;
}

export const isCreate = (path) => Boolean(Object.hasOwn(WRITE_ENDPOINTS, path) && WRITE_ENDPOINTS[path].creates);

function fail(code, msg) {
  throw new GuardError(code, msg);
}

/** Endpoint đổi trạng thái: đúng một ID, chỉ ENABLE / DISABLE. */
function checkStatus(params, ep, path) {
  for (const k of Object.keys(params)) {
    if (k !== ep.idsKey && k !== 'operation_status') fail('FORBIDDEN_FIELD', `Field "${k}" bị cấm ở ${path}.`);
  }
  // Mỗi thao tác đúng một đối tượng: không có chuyện TikTok nhận một phần danh sách.
  const ids = params[ep.idsKey];
  if (!Array.isArray(ids) || ids.length !== 1) fail('INVALID_PARAMS', `${ep.idsKey} phải là mảng đúng một ID dạng chuỗi số.`);
  if (!STATUSES.includes(params.operation_status)) fail('FORBIDDEN_FIELD', `operation_status=${params.operation_status} bị cấm (chỉ ${STATUSES.join(' / ')}).`);
  return ids[0];
}

/** Đối tượng thật trên TikTok: đúng tài khoản, campaign MANUAL, loại và track trong phạm vi. */
function assertTarget(cfg, t, what) {
  if (String(t.account_id) !== String(cfg.accountId)) fail('FORBIDDEN_ENDPOINT', `${what} thuộc tài khoản khác.`);
  // Camp Smart+ dùng nhóm endpoint /smart_plus/ và ID ad khác; chưa kiểm chứng nên chặn. Thiếu thông tin cũng chặn.
  if (t.automation !== 'MANUAL') fail('SMART_PLUS_UNSUPPORTED', `${what}: campaign loại ${t.automation ?? 'không rõ'}, agent mới chỉ ghi được campaign MANUAL. Làm tay trên TikTok Ads Manager.`);
  assertTrackInScope(cfg, t.campaign_name, `Campaign của ${what}`);
}

/**
 * Kiểm tra một lệnh ghi. Ném GuardError nếu không được phép.
 * req: { method, path, params }
 * ctx: { config: guardConfig(cfg), target, allowRefs? }. allowRefs: chấp nhận $ref tới đối tượng tạo trong cùng plan, chỉ lúc lập plan và
 * preflight; client không bao giờ truyền nên lúc gửi mọi ID phải là ID thật.
 */
export function assertWriteAllowed(req, ctx) {
  const cfg = ctx?.config;
  if (!cfg || !/^\d+$/.test(String(cfg.accountId ?? ''))) fail('CONFIG', 'Cấu hình guard thiếu hoặc sai advertiser ID.');
  if (cfg.allowWrite !== true) fail('WRITE_DISABLED', 'Tài khoản này đang ở chế độ chỉ đọc (account.json allow_write).');

  const { method, path, params } = req ?? {};
  if (method !== 'POST') fail('FORBIDDEN_METHOD', `Phương thức ${method} bị cấm.`);
  if (typeof path !== 'string' || !Object.hasOwn(WRITE_ENDPOINTS, path)) fail('FORBIDDEN_ENDPOINT', `Endpoint bị cấm: POST ${String(path)}`);
  if (!params || typeof params !== 'object' || Array.isArray(params)) fail('INVALID_PARAMS', 'Payload phải là object.');
  // advertiser_id không nằm trong danh sách field nào: client tự gắn từ cấu hình.

  const ep = WRITE_ENDPOINTS[path];
  const t = ctx.target;
  if (ep.creates) {
    if (ep.type !== 'campaign' && !t) fail('TARGET_UNKNOWN', `POST ${path}: chưa xác minh được đối tượng cha.`);
    ep.creates(params, { config: cfg, target: t, allowRefs: ctx.allowRefs === true });
    if (ep.type !== 'campaign') assertTarget(cfg, t, `đối tượng cha của ${ep.type} mới`);
    return { type: ep.type, id: null };
  }

  const id = ep.idsKey ? checkStatus(params, ep, path) : ep.update(params, { config: cfg, target: t });
  if (typeof id !== 'string' || !/^\d+$/.test(id)) fail('INVALID_PARAMS', 'ID phải là chuỗi số.');
  if (!t || String(t.id) !== id || t.type !== ep.type) fail('TARGET_UNKNOWN', `POST ${path}: chưa xác minh được đối tượng (phải đọc từ API trước).`);
  assertTarget(cfg, t, `${ep.type} ${t.id}`);
  if (params.operation_status === 'ENABLE' && cfg.allowActivate !== true) fail('ACTIVATE_DISABLED', 'Tài khoản này không cho agent bật (account.json allow_activate).');
  return { type: ep.type, id };
}
