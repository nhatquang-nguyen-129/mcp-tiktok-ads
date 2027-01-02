// Dụng cụ test dùng chung: cấu hình giả, TikTok giả (chặn ở tầng fetch nên client và guard thật vẫn chạy), Google giả.
import { PATHS } from '../src/config.js';
import { rulePaths, deploymentLabel } from '../src/deployment.js';
import { loadNaming } from '../src/rules-config.js';
import { loadBudgetSheet } from '../src/budget.js';
import { loadAgent } from '../src/agent-config.js';
import { parsePostAds } from '../src/postads-config.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createClient } from '../src/tiktok.js';

export const ACCOUNT_ID = '7000000000000000001';
export const CAT = 'Video|KIDS|NAT|Nutrition|2026|Dec|6sView|Category|SuaBot|SuaBot';
export const HERO = 'Video|KIDS|NAT|Nutrition|2026|Dec|6sView|HeroSKU|Hoppi|Hoppi';
export const DEPLOYMENT = Object.freeze({ company: 'kids', project: 'mcp-test-project', department: 'mkt', account: 'general' });
const rules = rulePaths(PATHS.rules, DEPLOYMENT);
export const NAMING = loadNaming(rules.dir);

/** post-ads.json thật, điền location_id giả cho mọi tỉnh. */
export function testPostAds(edit = () => {}) {
  const json = JSON.parse(readFileSync(join(rules.dir, 'post-ads.json'), 'utf8'));
  let n = 1000;
  for (const [k, list] of Object.entries(json.provinces)) if (!k.startsWith('_')) for (const p of list) p.id = String(++n);
  edit(json);
  return parsePostAds(json, NAMING);
}

export function testConfig(over = {}) {
  return {
    deployment: DEPLOYMENT,
    label: deploymentLabel(DEPLOYMENT),
    environment: 'prod',
    accountLabel: 'KidsPlaza',
    rules,
    token: 'TOKEN_GIA_123456789',
    accountId: ACCOUNT_ID,
    allowWrite: true,
    allowActivate: true,
    allowCreate: true,
    createStatus: 'DISABLE',
    postAds: testPostAds(),
    tracks: ['Category'],
    naming: NAMING,
    budgetSheet: loadBudgetSheet(rules.dir, NAMING),
    agent: loadAgent(rules.dir),
    apiVersion: 'v1.3',
    retryMs: 0,
    publicUrl: 'http://localhost:8080',
    allowedEmails: ['owner@example.com'],
    planTtlMinutes: 5,
    maxAppliesPerDay: 20,
    policyVersion: '1.1.0+test',
    googleClientId: 'gid',
    googleClientSecret: 'gsecret',
    signingKey: 'k'.repeat(40),
    ...over,
  };
}

const camp = (id, name, o = {}) => ({ advertiser_id: ACCOUNT_ID, campaign_id: id, campaign_name: name, operation_status: 'ENABLE', objective_type: 'VIDEO_VIEWS', campaign_automation_type: 'MANUAL', budget_optimize_on: false, budget: 0, budget_mode: 'BUDGET_MODE_INFINITE', create_time: '2026-12-01 02:00:00', ...o });

/** TikTok giả ở tầng fetch. calls ghi mọi request; on(path, fn) thay phản hồi: fn({ params, body }) → { status?, json }. */
export function fakeTikTok(cfg) {
  const db = {
    campaigns: [camp('101', CAT), camp('102', CAT, { campaign_automation_type: 'UPGRADED_SMART_PLUS', operation_status: 'DISABLE' }), camp('103', HERO)],
    adgroups: [{ advertiser_id: ACCOUNT_ID, adgroup_id: '201', adgroup_name: 'NAT|All', campaign_id: '101', operation_status: 'ENABLE', budget: 300000, budget_mode: 'BUDGET_MODE_DAY', schedule_type: 'SCHEDULE_FROM_NOW', create_time: '2026-12-01 02:00:00' }],
    ads: [{ advertiser_id: ACCOUNT_ID, ad_id: '301', ad_name: 'Ad 1', adgroup_id: '201', campaign_id: '101', operation_status: 'ENABLE' }],
    reports: { AUCTION_CAMPAIGN: [], AUCTION_ADGROUP: [], AUCTION_AD: [] },
    identities: [
      { identity_id: 'idn-1', identity_type: 'BC_AUTH_TT', display_name: 'KidsPlaza', identity_authorized_bc_id: 'bc-9' },
      { identity_id: 'idn-2', identity_type: 'AUTH_CODE', display_name: 'Mẹ Bỉm' },
    ],
  };
  const calls = [];
  const overrides = {};
  const page = (list) => ({ list, page_info: { page: 1, total_page: 1 } });
  const byId = (list, key) => ({ params }) => {
    const ids = params.filtering?.[`${key}s`];
    return page(ids ? list().filter((x) => ids.includes(x[key])) : list());
  };
  const setStatus = (list, key) => ({ body }) => {
    for (const o of list()) if (body[`${key}s`].includes(o[key])) o.operation_status = body.operation_status;
    return {};
  };
  let next = 9000;
  const create = (list, key, extra = () => ({})) => ({ body }) => {
    const id = String(++next);
    list().push({ create_time: '2026-12-15 03:00:00', ...body, [key]: id, ...extra(body) });
    return { [key]: id };
  };
  // Ad code giả: mã → bài. authorized chỉ thành true sau khi nhập mã.
  const spark = { 'CODE+video/1=': { item_id: '7111111111111111111', authorized: false }, 'CODE+video/2=': { item_id: '7222222222222222222', authorized: true } };
  const routes = {
    '/advertiser/info/': () => ({ list: [{ advertiser_id: ACCOUNT_ID, name: 'KidsPlaza TikTok', currency: 'VND', timezone: 'Asia/Jakarta', status: 'STATUS_ENABLE' }] }),
    '/campaign/get/': byId(() => db.campaigns, 'campaign_id'),
    '/adgroup/get/': byId(() => db.adgroups, 'adgroup_id'),
    '/ad/get/': byId(() => db.ads, 'ad_id'),
    '/report/integrated/get/': ({ params }) => page(db.reports[params.data_level]),
    '/identity/get/': () => ({ identity_list: db.identities }),
    '/identity/video/info/': ({ params }) => ({ video_detail: { text: `Bài ${params.item_id}`, item_type: 'VIDEO' } }),
    '/tt_video/info/': ({ params }) => {
      const s = spark[params.auth_code];
      return {
        item_info: { item_id: s.item_id, item_type: s.type ?? 'VIDEO', text: 'Bài Spark', status: 'PUBLIC' },
        auth_info: { ad_auth_status: s.authorized ? 'AUTHORIZED' : 'UNAUTHORIZED', auth_end_time: s.end ?? '2027-12-01 00:00:00' },
        user_info: s.authorized ? { identity_id: `spark-${s.item_id}`, identity_type: 'AUTH_CODE', tiktok_name: 'Mẹ Bỉm' } : {},
      };
    },
    '/tt_video/authorize/': ({ body }) => {
      spark[body.auth_code].authorized = true;
      return {};
    },
    '/campaign/create/': create(() => db.campaigns, 'campaign_id', () => ({ campaign_automation_type: 'MANUAL', budget_optimize_on: false })),
    '/adgroup/create/': create(() => db.adgroups, 'adgroup_id'),
    '/ad/create/': ({ body }) => {
      const id = String(++next);
      const g = db.adgroups.find((x) => x.adgroup_id === body.adgroup_id);
      db.ads.push({ ad_id: id, advertiser_id: body.advertiser_id, adgroup_id: g.adgroup_id, campaign_id: g.campaign_id, ...body.creatives[0] });
      return { ad_ids: [id] };
    },
    '/campaign/update/': ({ body: { campaign_id, campaign_name, budget } }) => {
      Object.assign(db.campaigns.find((c) => c.campaign_id === campaign_id), campaign_name === undefined ? { budget } : { campaign_name });
      return {};
    },
    '/adgroup/budget/update/': ({ body }) => {
      for (const b of body.budget) db.adgroups.find((g) => g.adgroup_id === b.adgroup_id).budget = b.budget;
      return {};
    },
    '/campaign/status/update/': setStatus(() => db.campaigns, 'campaign_id'),
    '/adgroup/status/update/': setStatus(() => db.adgroups, 'adgroup_id'),
    '/ad/status/update/': setStatus(() => db.ads, 'ad_id'),
  };
  async function fetchImpl(url, { method, headers, body }) {
    const u = new URL(url);
    const path = u.pathname.replace(`/open_api/${cfg.apiVersion}`, '');
    const parse = (v) => (/^[[{]/.test(v) ? JSON.parse(v) : v);
    const call = { method, path, host: u.host, headers, url, params: Object.fromEntries([...u.searchParams].map(([k, v]) => [k, parse(v)])), body: body ? JSON.parse(body) : undefined };
    calls.push(call);
    const custom = overrides[path]?.(call);
    if (custom) return new Response(typeof custom.json === 'string' ? custom.json : JSON.stringify(custom.json), { status: custom.status ?? 200 });
    return new Response(JSON.stringify({ code: 0, message: 'OK', data: routes[path](call) }));
  }
  return {
    db,
    spark,
    calls,
    posts: () => calls.filter((c) => c.method === 'POST').map(({ path, body }) => ({ path, body })),
    on: (path, fn) => (overrides[path] = fn),
    client: createClient(cfg, { fetchImpl }),
  };
}

/** Google giả: exchange(code) đọc email từ code dạng "email|nonce". */
export function fakeGoogle({ verified = true } = {}) {
  return {
    authUrl: (state, nonce) => `https://accounts.example/auth?state=${encodeURIComponent(state)}&nonce=${encodeURIComponent(nonce)}`,
    async exchange(code) {
      const [email, nonce] = String(code).split('|');
      return { email, emailVerified: verified, nonce };
    },
  };
}

const SHEET_HEAD = ['platform', 'objective', 'budget_group', 'region', 'category_level_1', 'month', 'optimization', 'track', 'pillar', 'group', 'initial_budget', 'adjusted_budget', 'additional_budget'];
const sheetLine = (o = {}) => {
  const r = { platform: 'TikTok', objective: 'Video', budget_group: 'KIDS', region: 'NAT', category_level_1: 'Nutrition', month: '2026-12', optimization: '6sView', track: 'Category', pillar: 'SuaBot', group: 'SuaBot', ...o };
  return SHEET_HEAD.map((h) => r[h] ?? '');
};

/** Sheet ngân sách giả trong bộ nhớ. writes ghi mọi lần ghi. */
export function fakeSheets() {
  const hero = { track: 'HeroSKU', pillar: 'Hoppi', group: 'Hoppi' };
  const diaper = { category_level_1: 'Diaper', pillar: 'BimTa', group: 'BimTa' };
  const promo = { track: 'Promotion', pillar: 'Sale', group: 'Sale' };
  const tabs = {
    m122026: [
      [...SHEET_HEAD],
      sheetLine({ initial_budget: 10_000_000 }),
      sheetLine({ ...hero, initial_budget: 8_000_000 }),
      sheetLine({ platform: 'Facebook', initial_budget: 99_000_000 }),
      sheetLine({ budget_group: 'STORE', initial_budget: 1_000_000 }),
      sheetLine(diaper),
      sheetLine(promo),
    ],
    m112026: [[...SHEET_HEAD], sheetLine({ ...diaper, month: '2026-11', initial_budget: 30_000_000 }), sheetLine({ ...promo, month: '2026-11', initial_budget: 10_000_000 })],
    budget_cap: [
      ['month', 'budget_group', 'platform', 'cap_type', 'cap_budget'],
      ['2026-12', 'KIDS', 'TikTok', 'initial', 40_000_000],
      ['2026-12', 'KIDS', 'Facebook', 'initial', 500_000_000],
      ['2026-12', 'KIDS', 'TikTok', 'additional', 2_000_000],
      ['2026-12', 'KIDS', 'TikTok', 'additional', 1_000_000],
    ],
    category_level_2: [
      ['category_level_1', 'category_level_2_code', 'category_level_2_name', 'pillar', 'ad_code_actual', 'ad_code', 'category_level_3_name', 'category_level_3_name_en'],
      ['Nutrition', 'N1', 'Sữa bột', 'SuaBot', 'SB', 'SB1', 'Sữa bột', 'Milk powder'],
      ['Diaper', 'D1', 'Tã', 'BimTa', 'TA', 'TA1', 'Tã dán', 'Diaper'],
    ],
  };
  const writes = [];
  return {
    tabs,
    writes,
    read: async (tab) => (tabs[tab] ? structuredClone(tabs[tab]) : null),
    write: async (updates) => {
      writes.push(updates);
      for (const u of updates) tabs[u.tab][Number(u.a1.slice(1)) - 1][u.a1.charCodeAt(0) - 65] = u.value; // tab giả chỉ có cột một chữ
    },
  };
}
