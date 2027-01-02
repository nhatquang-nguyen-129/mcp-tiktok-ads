// Tool chỉ đọc: liệt kê campaign, tìm identity, đọc bài TikTok, đọc quy tắc của ngữ cảnh đang chạy.

import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { campaignTrack, formatVnd } from '../guard/index.js';
import { mdTable, parseUtc, formatTimeVN } from '../format.js';
import { registerSecret } from '../redact.js';

// ---------- campaign ----------
const BUDGET_SUFFIX = { BUDGET_MODE_DAY: '/ngày', BUDGET_MODE_DYNAMIC_DAILY_BUDGET: '/ngày (trung bình)', BUDGET_MODE_TOTAL: ' (Total limit)' };
function budgetText(c) {
  if (c.budget_optimize_on === true && Number(c.budget) > 0) return `${formatVnd(c.budget)} (ngân sách ở campaign)`;
  return Number(c.budget) > 0 ? `${formatVnd(c.budget)}${BUDGET_SUFFIX[c.budget_mode] ?? ` (${c.budget_mode ?? '?'})`}` : 'không có Total limit';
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
      { key: 'budget', label: 'Ngân sách / Total limit', align: 'right' },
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

/** Đọc một bài dưới một identity. usable: false kèm reason khi bài không thuộc identity hoặc ủy quyền đã hết hạn. */
export async function fetchPost(client, itemId, identityId) {
  const identity = (await identities(client)).find((i) => String(i.identity_id) === String(identityId));
  if (!identity) throw new Error(`Không có identity ${identityId} trên tài khoản này: tìm bằng list_identities.`);
  let d;
  try {
    d = await client.get('/identity/video/info/', {
      identity_type: identity.identity_type,
      identity_id: identity.identity_id,
      identity_authorized_bc_id: identity.identity_type === 'BC_AUTH_TT' ? identity.identity_authorized_bc_id : undefined,
      item_id: itemId,
    });
  } catch (e) {
    // 40000: không tìm thấy bài dưới identity này, hoặc ủy quyền Spark Ads đã hết hạn (kiểm chứng ở etl-tiktok-ads).
    if (Number(e.code) === 40000) return { usable: false, identity, reason: `bài không thuộc identity này hoặc ủy quyền Spark Ads đã hết hạn. ${e.message}` };
    throw e;
  }
  const v = d.video_detail ?? {};
  return { usable: true, identity, type: v.item_type ?? null, duration: v.video_info?.duration, status: v.status, text: v.text, authEnd: parseUtc(v.auth_info?.auth_end_time) };
}

/** Bài ứng với một ad code. Không trả lại mã. */
export async function sparkInfo(client, authCode) {
  const d = await client.get('/tt_video/info/', { auth_code: authCode });
  const { item_info: item = {}, auth_info: auth = {}, user_info: user = {} } = d;
  return {
    itemId: item?.item_id ? String(item.item_id) : null,
    type: item?.item_type ?? null,
    status: item?.status,
    text: item?.text,
    duration: d.video_info?.duration,
    authorized: auth?.ad_auth_status === 'AUTHORIZED',
    authStatus: auth?.ad_auth_status ?? null,
    authEnd: parseUtc(auth?.auth_end_time),
    identityId: user?.identity_id ? String(user.identity_id) : null,
    identityType: user?.identity_type ?? null,
    identityName: user?.tiktok_name ?? null,
  };
}

const until = (ms) => (ms === null ? 'TikTok không trả hạn' : formatTimeVN(new Date(ms).toISOString()));
const postLines = (itemId, who, p) => [
  `**Bài TikTok** \`${itemId}\``,
  `- Identity: ${who}`,
  `- Định dạng: ${p.type ?? 'không rõ'}${p.duration ? ` · ${p.duration} giây` : ''}${p.type && p.type !== 'VIDEO' ? ' · ⚠️ không phải video, agent không chạy được' : ''}`,
  `- Trạng thái bài: ${p.status ?? 'không rõ'}`,
  `- Ủy quyền đến: ${until(p.authEnd)}`,
  '',
  `Nội dung (300 ký tự đầu): ${String(p.text ?? '').slice(0, 300) || '(trống)'}`,
];

/** Đọc bài theo identity, hoặc theo ad code (so với link nếu có). */
export async function readPost(client, post, identityId, { fetchImpl, authCode } = {}) {
  if (Boolean(identityId) === Boolean(authCode)) throw new Error('Cần đúng một trong hai: identity_id hoặc auth_code.');
  const itemId = post ? parsePostId(await expandShareLink(post, fetchImpl)) : null;
  if (authCode) {
    registerSecret(String(authCode).trim());
    const p = await sparkInfo(client, String(authCode).trim());
    if (!p.itemId) throw new Error('TikTok không trả bài cho ad code này.');
    const lines = postLines(p.itemId, `${p.identityName ?? '?'} (ad code, ${p.authorized ? 'đã nhập vào tài khoản' : 'chưa nhập vào tài khoản'})`, p);
    if (itemId && itemId !== p.itemId) lines.unshift(`⚠️ **AD CODE KHÔNG KHỚP LINK**: link là bài ${itemId}, mã là của bài ${p.itemId}. Hỏi lại người dùng.`, '');
    return lines.join('\n');
  }
  if (!itemId) throw new Error('Thiếu post.');
  const p = await fetchPost(client, itemId, identityId);
  if (!p.usable) return `**KHÔNG DÙNG ĐƯỢC** bài ${itemId} với identity "${p.identity.display_name}": ${p.reason}`;
  return postLines(itemId, `${p.identity.display_name ?? '?'} (${p.identity.identity_type}, ${p.identity.identity_id})`, p).join('\n');
}

// ---------- mã khu vực ----------
/**
 * location_id của TikTok đang dùng trong các ad group có sẵn, gom theo mã location trong tên ad group.
 * App chưa có quyền tra danh mục khu vực nên suy từ camp người dùng đã set tay. Chỉ ad group có đúng một mã thì chắc là mã của tỉnh đó.
 */
export async function searchLocations(client, cfg, { code } = {}) {
  const pa = cfg.postAds;
  if (!pa) throw new Error('Chưa có post-ads.json.');
  const groups = new Map();
  for (const g of await client.getAll('/adgroup/get/')) {
    const parts = String(g.adgroup_name ?? '').split('|');
    const loc = parts.length === pa.adgroupName.segments ? parts[pa.adgroupName.location] : null;
    const ids = (g.location_ids ?? []).map(String).sort();
    if (!loc || !ids.length || (code && loc !== code)) continue;
    const k = `${loc} ${ids.join(',')}`;
    const hit = groups.get(k) ?? { loc, ids, n: 0, sample: String(g.adgroup_id) };
    hit.n++;
    groups.set(k, hit);
  }
  const known = new Map(Object.values(pa.locations).flat().filter((p) => p.id).map((p) => [p.id, p.name]));
  const missing = [...new Set(Object.values(pa.locations).flat().filter((p) => !p.id).map((p) => `${p.name} (${p.code})`))];
  const lines = [missing.length ? `Còn thiếu location_id trong post-ads.json: ${missing.join(', ')}.` : 'post-ads.json đã đủ location_id.'];
  if (!groups.size) return [...lines, `Không có ad group nào đúng quy ước tên${code ? ` với location ${code}` : ''} để lấy mã.`].join('\n');
  lines.push(
    '',
    mdTable(
      [...groups.values()].sort((a, b) => a.ids.length - b.ids.length || b.n - a.n).slice(0, 60).map((g) => ({ loc: g.loc, n: g.n, count: g.ids.length, ids: g.ids.map((i) => (known.has(i) ? `${i} (${known.get(i)})` : i)).join(', '), sample: g.sample })),
      [
        { key: 'loc', label: 'Location trong tên' },
        { key: 'n', label: 'Số ad group', align: 'right' },
        { key: 'count', label: 'Số mã', align: 'right' },
        { key: 'ids', label: 'location_id' },
        { key: 'sample', label: 'Ad group mẫu' },
      ]
    ),
    '',
    'Mã lấy từ ad group có sẵn, TikTok không trả tên tỉnh: người dùng đối chiếu trên TikTok Ads Manager rồi mới điền post-ads.json.'
  );
  return lines.join('\n');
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

