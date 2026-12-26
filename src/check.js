// `check`: thử từng quyền đọc mà server cần và kiểm tra tài khoản. Chỉ đọc.
import { CURRENCY } from './config.js';
import { todayVN } from './format.js';

const TZ_OK = ['Asia/Saigon', 'Asia/Ho_Chi_Minh', 'Asia/Bangkok', 'Asia/Jakarta']; // đều UTC+7

/** Trả { ok, text }. */
export async function check(client, cfg) {
  const errors = [];
  const warnings = [];
  const lines = [`**CHECK** · TikTok API ${cfg.apiVersion} · ${cfg.allowWrite ? 'được ghi (qua plan → duyệt)' : 'chỉ đọc'}`];
  const probe = async (label, fn) => {
    try {
      await fn();
      lines.push(`- ✓ ${label}`);
    } catch (e) {
      errors.push(`${label}: ${e.message}`);
    }
  };
  const day = todayVN(-1);
  await probe('Đọc thông tin tài khoản', async () => {
    const a = await client.advertiserInfo();
    if (!a) throw new Error('token không thấy advertiser này');
    lines.push(`- Tài khoản: ${a.name ?? '?'} · ${a.currency ?? '?'} · ${a.timezone ?? '?'} · ${a.status ?? '?'}`);
    if (a.currency !== CURRENCY) errors.push(`Tiền tệ tài khoản là ${a.currency ?? '?'}, công cụ chỉ hỗ trợ ${CURRENCY}.`);
    if (!TZ_OK.includes(a.timezone)) warnings.push(`Múi giờ tài khoản là ${a.timezone ?? '?'}, không chắc là UTC+7: ngày trong báo cáo có thể lệch giờ Việt Nam.`);
  });
  await probe('Đọc campaign', () => client.get('/campaign/get/', { page: 1, page_size: 1 }));
  await probe('Đọc ad group', () => client.get('/adgroup/get/', { page: 1, page_size: 1 }));
  await probe('Đọc báo cáo', () => client.report({ level: 'campaign', dimensions: ['campaign_id'], metrics: ['spend'], since: day, until: day }));
  await probe('Đọc identity (bài viết TikTok)', () => client.get('/identity/get/'));
  lines.push(...warnings.map((w) => `⚠️ ${w}`));
  lines.push('ℹ️ Chỉ thử quyền đọc. Quyền ghi của app xem ở TikTok for Business Developers → app → Scope of permission.');
  if (errors.length) lines.push('', '**CHƯA ĐẠT**', ...errors.map((e) => `- ✗ ${e}`));
  else lines.push('', '✓ Đủ quyền đọc.');
  return { ok: !errors.length, text: lines.join('\n') };
}
