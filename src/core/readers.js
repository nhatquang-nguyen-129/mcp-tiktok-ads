// Tool chỉ đọc: liệt kê campaign, tìm identity, đọc bài TikTok, đọc quy tắc của ngữ cảnh đang chạy.

import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { campaignTrack, formatVnd } from '../guard/index.js';
import { mdTable } from '../format.js';

// ---------- campaign ----------
const BUDGET_SUFFIX = { BUDGET_MODE_DAY: '/ngày', BUDGET_MODE_DYNAMIC_DAILY_BUDGET: '/ngày (trung bình)', BUDGET_MODE_TOTAL: ' trọn đời' };
function budgetText(c) {
  return Number(c.budget) > 0 ? `${formatVnd(c.budget)}${BUDGET_SUFFIX[c.budget_mode] ?? ` (${c.budget_mode ?? '?'})`}` : 'ở ad group';
}

export async function listCampaigns(client, cfg, { status = 'ENABLE', nameContains, track } = {}) {
  let rows = await client.listCampaigns();
  if (status !== 'ALL') rows = rows.filter((c) => c.operation_status === status);
  if (nameContains) rows = rows.filter((c) => String(c.campaign_name).toLowerCase().includes(String(nameContains).toLowerCase()));
  if (track) rows = rows.filter((c) => campaignTrack(c.campaign_name, cfg.naming) === track);
  if (!rows.length) return 'Không có campaign khớp điều kiện.';
  const table = mdTable(
    rows.map((c) => ({
      name: c.campaign_name,
      id: c.campaign_id,
      track: campaignTrack(c.campaign_name, cfg.naming) ?? '(sai quy ước)',
      status: [c.operation_status, c.secondary_status].filter(Boolean).join(' · '),
      objective: c.objective_type,
      kind: c.campaign_automation_type ?? '?',
      budget: budgetText(c),
    })),
    [
      { key: 'name', label: 'Campaign' },
      { key: 'id', label: 'ID' },
      { key: 'track', label: 'Track' },
      { key: 'status', label: 'Trạng thái' },
      { key: 'objective', label: 'Mục tiêu' },
      { key: 'kind', label: 'Loại' },
      { key: 'budget', label: 'Ngân sách', align: 'right' },
    ]
  );
  return `${rows.length} campaign:\n\n${table}`;
}

// ---------- identity và bài viết ----------
const IDENTITY_LIMIT = 50;
async function identities(client) {
  const d = await client.get('/identity/get/');
  return d.identity_list ?? [];
}

export async function listIdentities(client, { nameContains } = {}) {
  let rows = await identities(client);
  const total = rows.length;
  if (nameContains) rows = rows.filter((i) => String(i.display_name ?? '').toLowerCase().includes(String(nameContains).toLowerCase()));
  if (!rows.length) return `Không có identity khớp (tài khoản có ${total}).`;
  const table = mdTable(
    rows.slice(0, IDENTITY_LIMIT).map((i) => ({ name: i.display_name ?? '', type: i.identity_type, id: i.identity_id })),
    [
      { key: 'name', label: 'Tên hiển thị' },
      { key: 'type', label: 'Loại' },
      { key: 'id', label: 'identity_id' },
    ]
  );
  return `${rows.length}/${total} identity${rows.length > IDENTITY_LIMIT ? `, hiện ${IDENTITY_LIMIT} đầu, lọc bằng name_contains để thu hẹp` : ''}:\n\n${table}`;
}

/** Link tiktok.com/@…/video/<số> (hoặc /photo/) hoặc chính ID bài. Link rút gọn phải qua expandShareLink trước. */
export function parsePostId(post) {
  const s = String(post ?? '').trim();
  if (/^\d{10,25}$/.test(s)) return s;
  const m = s.match(/^https?:\/\/(?:www\.|m\.)?tiktok\.com\/@[^/]*\/(?:video|photo)\/(\d{10,25})(?:[/?#]|$)/);
  if (m) return m[1];
  throw new Error('Không nhận ra bài. Đưa link đầy đủ dạng https://www.tiktok.com/@tên/video/<số> hoặc ID bài.');
}

const SHARE_MAX_HOPS = 4;
const SHARE_TIMEOUT_MS = 5000;

const tiktokUrl = (v, base) => {
  try {
    const u = new URL(v, base);
    return u.protocol === 'https:' && /(^|\.)tiktok\.com$/.test(u.hostname) && !u.port && !u.username ? u : null;
  } catch {
    return null;
  }
};
const isShareLink = (u) => /^(vt|vm)\.tiktok\.com$/.test(u.hostname) || /^\/t\/[^/]+/.test(u.pathname);

/**
 * Link chia sẻ từ app (vt.tiktok.com/…, vm.tiktok.com/…, tiktok.com/t/…) → link đầy đủ, bằng cách đi theo chuyển hướng.
 * Chỉ đọc trang công khai, không gửi token, chỉ đi tới host tiktok.com. Không phải link chia sẻ thì trả nguyên.
 * Chưa thử với link thật.
 */
export async function expandShareLink(input, fetchImpl = globalThis.fetch) {
  let u = tiktokUrl(String(input ?? '').trim());
  if (!u || !isShareLink(u)) return input;
  for (let hop = 0; hop < SHARE_MAX_HOPS && u && isShareLink(u); hop++) {
    let loc = null;
    try {
      const res = await fetchImpl(u.href, { method: 'GET', redirect: 'manual', headers: { 'user-agent': 'Mozilla/5.0 (compatible)' }, signal: AbortSignal.timeout(SHARE_TIMEOUT_MS) });
      if (res.status >= 300 && res.status < 400) loc = res.headers.get('location');
      await res.body?.cancel();
    } catch {
      /* rơi xuống báo lỗi */
    }
    u = loc ? tiktokUrl(loc, u) : null;
  }
  if (u && !isShareLink(u)) return u.href;
  throw new Error('Không mở được link rút gọn này ra link bài. Hỏi người dùng link đầy đủ dạng https://www.tiktok.com/@tên/video/<số> hoặc ID bài, ngay trong chat; không mở trình duyệt.');
}

export async function readPost(client, post, identityId, { fetchImpl } = {}) {
  const itemId = parsePostId(await expandShareLink(post, fetchImpl));
  const idn = (await identities(client)).find((i) => String(i.identity_id) === String(identityId));
  if (!idn) throw new Error(`Không có identity ${identityId} trên tài khoản này: tìm bằng list_identities.`);
  let d;
  try {
    d = await client.get('/identity/video/info/', {
      identity_type: idn.identity_type,
      identity_id: idn.identity_id,
      identity_authorized_bc_id: idn.identity_type === 'BC_AUTH_TT' ? idn.identity_authorized_bc_id : undefined,
      item_id: itemId,
    });
  } catch (e) {
    // 40000: không tìm thấy bài dưới identity này, hoặc ủy quyền Spark Ads đã hết hạn (kiểm chứng ở etl-tiktok-ads).
    if (Number(e.code) === 40000) return `**KHÔNG DÙNG ĐƯỢC** bài ${itemId} với identity "${idn.display_name}": bài không thuộc identity này hoặc ủy quyền Spark Ads đã hết hạn.\n${e.message}`;
    throw e;
  }
  const v = d.video_detail ?? {};
  const auth = v.auth_info ?? {};
  return [
    `**Bài TikTok** \`${itemId}\``,
    `- Identity: ${idn.display_name ?? '?'} (${idn.identity_type}, ${idn.identity_id})`,
    `- Định dạng: ${v.item_type ?? 'không rõ'}${v.video_info?.duration ? ` · ${v.video_info.duration} giây` : ''}`,
    `- Trạng thái bài: ${v.status ?? 'không rõ'}`,
    `- Ủy quyền đến: ${auth.auth_end_time ?? 'TikTok không trả hạn'}`,
    '',
    `Nội dung (300 ký tự đầu): ${String(v.text ?? '').slice(0, 300) || '(trống)'}`,
  ].join('\n');
}

// ---------- quy tắc ----------
const ruleFiles = (d) => (existsSync(d) ? readdirSync(d).filter((f) => f.endsWith('.md') || f.endsWith('.json')) : []);
const topicOf = (f) => (f.endsWith('.json') ? f : f.replace(/\.md$/, ''));

/**
 * Chủ đề rule của service: file dùng chung trong rules/{COMPANY}/{DEPARTMENT} và file riêng của tài khoản
 * (accounts/{ACCOUNT}: account.json). File riêng của tài khoản được ưu tiên.
 */
export function listRuleTopics(rules) {
  if (!rules?.dir || !existsSync(rules.dir)) throw new Error('Không có bộ quy tắc cho ngữ cảnh này.');
  return [...new Set([...ruleFiles(rules.dir), ...ruleFiles(rules.accountDir)].map(topicOf))].sort();
}

export function getRules(rules, topic) {
  const topics = listRuleTopics(rules);
  if (!topic) {
    const readme = readFileSync(join(rules.dir, 'README.md'), 'utf8');
    return `Các chủ đề: ${topics.join(', ')}. Gọi lại với topic để đọc từng file.\n\n${readme}`;
  }
  if (!topics.includes(topic)) throw new Error(`Không có chủ đề "${topic}". Có: ${topics.join(', ')}.`);
  const file = topic.endsWith('.json') ? topic : `${topic}.md`;
  const own = join(rules.accountDir, file);
  return readFileSync(existsSync(own) ? own : join(rules.dir, file), 'utf8');
}

