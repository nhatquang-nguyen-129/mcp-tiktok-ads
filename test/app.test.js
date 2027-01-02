// Luồng HTTP đầu cuối, không gọi TikTok hay Google thật:
// connector đăng ký → OAuth (Google giả) → tool MCP → người bấm "Duyệt và chạy" trên /approve; kèm kill switch.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { createMemoryStore } from '../src/store/memory.js';
import { pkceS256, verifyToken } from '../src/auth/tokens.js';
import { testConfig, fakeTikTok, fakeGoogle } from './helpers.js';

const OWNER = 'owner@example.com';
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
let server, base, cfg, store, tiktok;

before(async () => {
  store = createMemoryStore();
  await new Promise((resolve) => {
    server = createApp({ cfg: testConfig({ publicUrl: 'http://localhost:1' }), store, client: null, google: fakeGoogle() }).listen(0, resolve);
  });
  // dựng lại với đúng cổng để publicUrl khớp
  const port = server.address().port;
  server.close();
  cfg = testConfig({ publicUrl: `http://localhost:${port}` });
  tiktok = fakeTikTok(cfg);
  await new Promise((resolve) => {
    server = createApp({ cfg, store, client: tiktok.client, google: fakeGoogle() }).listen(port, resolve);
  });
  base = cfg.publicUrl;
});
after(() => server?.close());

const get = (path, headers = {}) => fetch(base + path, { redirect: 'manual', headers });
const postForm = (path, body, headers = {}) =>
  fetch(base + path, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(body) });

async function connectorToken(email = OWNER) {
  const reg = await fetch(base + '/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], client_name: 'Claude' }),
  });
  assert.equal(reg.status, 201);
  const { client_id } = await reg.json();
  const verifier = 'v'.repeat(64);
  const q = new URLSearchParams({ response_type: 'code', client_id, redirect_uri: REDIRECT, code_challenge: pkceS256(verifier), code_challenge_method: 'S256', state: 'st1', scope: 'ads' });
  const auth = await get('/authorize?' + q);
  assert.equal(auth.status, 302);
  const g = new URL(auth.headers.get('location'));
  assert.equal(g.host, 'accounts.example');
  const cb = await get(`/oauth/google/callback?state=${g.searchParams.get('state')}&code=${encodeURIComponent(`${email}|${g.searchParams.get('nonce')}`)}`);
  assert.equal(cb.status, 302);
  const back = new URL(cb.headers.get('location'));
  if (back.searchParams.get('error')) return { error: back.searchParams.get('error') };
  assert.equal(back.origin + back.pathname, REDIRECT);
  assert.equal(back.searchParams.get('state'), 'st1');
  const tok = await postForm('/token', { grant_type: 'authorization_code', code: back.searchParams.get('code'), code_verifier: verifier, client_id, redirect_uri: REDIRECT });
  assert.equal(tok.status, 200);
  return { ...(await tok.json()), client_id };
}

let rpcId = 0;
async function mcp(token, method, params = {}) {
  const res = await fetch(base + '/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}`, 'MCP-Protocol-Version': '2025-06-18' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  return (await res.json()).result;
}
const callTool = async (token, name, args) => mcp(token, 'tools/call', { name, arguments: args });

async function webSession(email = OWNER) {
  const login = await get('/login?return=/halt');
  const g = new URL(login.headers.get('location'));
  const cb = await get(`/oauth/google/callback?state=${g.searchParams.get('state')}&code=${encodeURIComponent(`${email}|${g.searchParams.get('nonce')}`)}`);
  const cookie = cb.headers.get('set-cookie');
  return { status: cb.status, cookie: cookie ? cookie.split(';')[0] : null };
}

describe('OAuth cho connector', () => {
  test('metadata công bố đủ endpoint', async () => {
    const r = await get('/.well-known/oauth-authorization-server');
    const m = await r.json();
    for (const k of ['authorization_endpoint', 'token_endpoint', 'registration_endpoint']) assert.ok(m[k], k);
    const pr = await (await get('/.well-known/oauth-protected-resource/mcp')).json();
    assert.equal(pr.resource, `${base}/mcp`);
  });
  test('/mcp không có token => 401 kèm chỉ dẫn metadata', async () => {
    const r = await fetch(base + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(r.status, 401);
    assert.match(r.headers.get('www-authenticate') || '', /resource_metadata/);
  });
  test('email không nằm trong danh sách => access_denied, không cấp code', async () => {
    const r = await connectorToken('nguoila@example.com');
    assert.equal(r.error, 'access_denied');
  });
  test('token giả mạo / sai khoá => 401', async () => {
    const r = await fetch(base + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer abc.def' }, body: '{}' });
    assert.equal(r.status, 401);
  });
  test('refresh token xoay vòng: dùng lại token cũ bị từ chối', async () => {
    const t = await connectorToken();
    const r1 = await postForm('/token', { grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: t.client_id });
    assert.equal(r1.status, 200);
    const r2 = await postForm('/token', { grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: t.client_id });
    assert.equal(r2.status, 400);
  });
});

const planIdOf = (r) => r.content[0].text.match(/\/approve\/(pl_[A-Za-z0-9_]+)/)[1];
async function openPlan(planId, cookie) {
  const html = await (await get(`/approve/${planId}`, { Cookie: cookie })).text();
  return { html, csrf: html.match(/name="csrf" value="([^"]+)"/)?.[1], sha256: html.match(/name="sha256" value="([0-9a-f]{64})"/)?.[1] };
}

describe('Luồng plan → duyệt → apply qua HTTP', () => {
  test('đủ luồng, và không có tool nào tự duyệt hay dừng khẩn cấp', async () => {
    const t = await connectorToken();
    assert.equal(verifyToken(t.access_token, cfg.signingKey).sub, OWNER);
    const tools = (await mcp(t.access_token, 'tools/list')).tools.map((x) => x.name);
    for (const n of ['get_rules', 'report', 'read_post', 'read_budget', 'plan_set_status', 'plan_budget_transfer', 'plan_combine', 'apply_plan', 'get_plan']) assert.ok(tools.includes(n), n);
    assert.ok(!tools.some((n) => /approve|halt|panic|secret/i.test(n)), tools.join(','));

    const planned = await callTool(t.access_token, 'plan_set_status', { level: 'campaign', status: 'DISABLE', ids: ['101'] });
    assert.ok(!planned.isError, planned.content[0].text);
    assert.doesNotMatch(planned.content[0].text, new RegExp(cfg.accountId), 'advertiser ID không vào kết quả tool');
    const planId = planIdOf(planned);
    assert.match((await callTool(t.access_token, 'apply_plan', { plan_id: planId })).content[0].text, /NOT_APPROVED/);
    assert.equal(tiktok.posts().length, 0);

    assert.match((await get(`/approve/${planId}`)).headers.get('location'), /^\/login\?return=/);
    const { cookie } = await webSession();
    const p = await openPlan(planId, cookie);
    assert.match(p.html, /KidsPlaza TikTok/);
    assert.match(p.html, /Edited: 1 campaign \(status\)/);
    assert.match(p.html, /<span class="old">On<\/span>[\s\S]*<b>Off<\/b>/);
    assert.equal((await postForm(`/approve/${planId}`, { ...p, html: '', csrf: 'x', decision: 'approve' }, { Cookie: cookie })).status, 403);

    const form = { csrf: p.csrf, sha256: p.sha256, decision: 'approve' };
    const ok = await postForm(`/approve/${planId}`, form, { Cookie: cookie });
    assert.equal(ok.headers.get('location'), `/approve/${planId}?published=1`);
    assert.deepEqual(tiktok.posts(), [{ path: '/campaign/status/update/', body: { campaign_ids: ['101'], operation_status: 'DISABLE', advertiser_id: cfg.accountId } }]);
    assert.match(await (await get(ok.headers.get('location'), { Cookie: cookie })).text(), /has been successfully published/);

    // bấm hai lần và apply lại: không gửi thêm
    assert.equal((await postForm(`/approve/${planId}`, form, { Cookie: cookie })).status, 303);
    assert.match((await callTool(t.access_token, 'apply_plan', { plan_id: planId })).content[0].text, /PLAN_STATE/);
    assert.equal(tiktok.posts().length, 1);
    assert.match((await callTool(t.access_token, 'get_plan', { plan_id: planId })).content[0].text, /Xong/);
  });

  test('duyệt lúc đang dừng khẩn cấp: không chạy; tắt dừng rồi bấm chạy', async () => {
    const t = await connectorToken();
    const { cookie } = await webSession();
    const planId = planIdOf(await callTool(t.access_token, 'plan_set_status', { level: 'adgroup', status: 'DISABLE', ids: ['201'] }));
    const before = tiktok.posts().length;
    const halt = async (body) => postForm('/halt', { csrf: (await (await get('/halt', { Cookie: cookie })).text()).match(/name="csrf" value="([^"]+)"/)[1], ...body }, { Cookie: cookie });
    assert.equal((await halt({ action: 'on', reason: 'test' })).status, 303);
    assert.match((await callTool(t.access_token, 'plan_set_status', { level: 'ad', status: 'DISABLE', ids: ['301'] })).content[0].text, /DỪNG KHẨN CẤP/);
    const p = await openPlan(planId, cookie);
    assert.equal((await postForm(`/approve/${planId}`, { csrf: p.csrf, sha256: p.sha256, decision: 'approve' }, { Cookie: cookie })).status, 409);
    assert.equal(tiktok.posts().length, before);
    assert.equal((await store.getPlan(planId)).status, 'approved');
    assert.equal((await halt({ action: 'off', confirm: 'yes' })).status, 303);
    assert.equal((await postForm(`/approve/${planId}`, { csrf: p.csrf, sha256: p.sha256, decision: 'apply' }, { Cookie: cookie })).status, 303);
    assert.equal(tiktok.posts().length, before + 1);
  });

  test('email ngoài danh sách không vào được trang duyệt', async () => {
    assert.deepEqual(await webSession('nguoila@example.com'), { status: 403, cookie: null });
  });
});

describe('Chế độ chỉ đọc', () => {
  test('không có tool thay đổi nào, tool đọc vẫn chạy', async () => {
    const { createMcpServer } = await import('../src/mcp/server.js');
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const ro = testConfig({ allowWrite: false });
    const s = createMcpServer({ store: createMemoryStore(), client: fakeTikTok(ro).client, cfg: ro });
    const c = new Client({ name: 't', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([s.connect(a), c.connect(b)]);
    const { tools } = await c.listTools();
    assert.deepEqual(tools.map((x) => x.name).sort(), ['analyze', 'check', 'get_rules', 'get_status', 'list_campaigns', 'list_identities', 'optimize_spend', 'read_budget', 'read_post', 'read_taxonomy', 'report', 'report_budget', 'review_spend', 'search_locations', 'suggest_budget_allocation', 'suggest_budget_transfers']);
    assert.ok(tools.every((x) => x.annotations.readOnlyHint));
    assert.match(c.getInstructions(), /CHỈ ĐỌC/);
    assert.match((await c.callTool({ name: 'get_status', arguments: {} })).content[0].text, /CHỈ ĐỌC/);
    await c.close();
  });
});
