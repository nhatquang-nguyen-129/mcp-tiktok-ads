// Ngữ cảnh triển khai, bí mật, file rule: sai hay thiếu thì từ chối khởi động.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { buildConfig, checkEnvironment, loadSecrets, guardConfig, PATHS, ROOT } from '../src/config.js';
import { SECRETS, secretName, serviceName, firestoreDatabase, readDeployment } from '../src/deployment.js';
import { parseAccount, parseNaming } from '../src/rules-config.js';
import { getRules } from '../src/core/readers.js';
import { DEPLOYMENT, ACCOUNT_ID } from './helpers.js';

const DEP = { COMPANY: 'kids', PROJECT: 'mcp-test-project', DEPARTMENT: 'mkt', ACCOUNT: 'general' };
const ENV = { ...DEP, PUBLIC_URL: 'https://x.run.app/', ALLOWED_EMAILS: 'A@example.com' };
const SECRET = { TIKTOK_ACCESS_TOKEN: 't'.repeat(20), TIKTOK_ADVERTISER_ID: ACCOUNT_ID, OAUTH_SIGNING_KEY: 's'.repeat(40) };

describe('Triển khai', () => {
  test('tên tài nguyên theo quy ước ETL', () => {
    assert.equal(secretName(DEPLOYMENT, 'TIKTOK_ACCESS_TOKEN'), 'kids_secret_mkt_tiktok_token_access_general');
    assert.equal(secretName(DEPLOYMENT, 'TIKTOK_ADVERTISER_ID'), 'kids_secret_mkt_tiktok_account_id_general');
    assert.equal(secretName(DEPLOYMENT, 'BUDGET_SHEET_ID'), 'kids_secret_mkt_budget_account_id_general', 'dùng chung với mcp-facebook-ads');
    for (const k of Object.keys(SECRETS)) assert.equal(secretName(DEPLOYMENT, k).split('_').length, 7, k);
    for (const k of Object.keys(SECRETS)) if (k !== 'BUDGET_SHEET_ID') assert.match(secretName(DEPLOYMENT, k), /_tiktok_/, `${k} không được trùng tên với secret của mcp-facebook-ads`);
    assert.equal(serviceName(DEPLOYMENT), 'kids-service-mcp-tiktok-ads-mkt-general');
    assert.equal(firestoreDatabase(DEPLOYMENT), 'kids-firestore-mcp-tiktok-ads-mkt-general');
  });
  test('thiếu hoặc sai biến, tên service không khớp => dừng', () => {
    for (const k of Object.keys(DEP)) assert.throws(() => readDeployment({ ...DEP, [k]: '../x' }), new RegExp(k));
    assert.throws(() => checkEnvironment({ ...DEP, K_SERVICE: 'kids-service-mcp-facebook-ads-mkt-general' }), /không khớp/);
  });
  test('ACCOUNT chung chung (main, prod…) => dừng, service tên cũ không chạy được bản này', () => {
    for (const a of ['main', 'default', 'prod', 'production', 'primary']) assert.throws(() => readDeployment({ ...DEP, ACCOUNT: a }), /tên chung chung/, a);
    assert.throws(() => checkEnvironment({ ...DEP, K_SERVICE: 'kids-service-mcp-tiktok-ads-marketing-main' }), /không khớp/);
  });
  test('loadSecrets: thiếu sheet thì tắt tính năng, thiếu token thì dừng', async () => {
    const denied = Object.assign(new Error('x'), { code: 7 });
    const fetchSecret = (missing) => async (n) => { if (n.includes(missing)) throw denied; return 'v'.repeat(40); };
    const warn = console.warn; console.warn = () => {};
    try { assert.equal((await loadSecrets({ env: DEP, fetchSecret: fetchSecret('budget') })).BUDGET_SHEET_ID, ''); } finally { console.warn = warn; }
    await assert.rejects(loadSecrets({ env: DEP, fetchSecret: fetchSecret('token_access') }), /tiktok_token_access/);
  });
});

describe('buildConfig với rule thật', () => {
  test('general đang chỉ đọc, chưa mở track nào', () => {
    const c = buildConfig(SECRET, ENV);
    assert.deepEqual([c.allowWrite, c.allowActivate, [...c.tracks], c.environment, c.apiVersion, c.publicUrl], [false, false, [], 'prod', 'v1.3', 'https://x.run.app']);
    assert.deepEqual(c.allowedEmails, ['a@example.com']);
    assert.ok(c.budgetSheet && c.logo);
    assert.equal(guardConfig(c).allowWrite, false);
    assert.ok(!JSON.stringify(guardConfig(c)).includes(SECRET.TIKTOK_ACCESS_TOKEN));
  });
  test('thiếu bí mật, sai ID, thiếu thư mục rule => dừng', () => {
    assert.throws(() => buildConfig({ ...SECRET, TIKTOK_ACCESS_TOKEN: '' }, ENV), /token TikTok/);
    assert.throws(() => buildConfig({ ...SECRET, TIKTOK_ADVERTISER_ID: 'act_1' }, ENV), /advertiser ID/);
    assert.throws(() => buildConfig({ ...SECRET, OAUTH_SIGNING_KEY: 'ngan' }, ENV), /32 ký tự/);
    assert.throws(() => buildConfig(SECRET, { ...ENV, COMPANY: 'acme' }), /không dùng rule của business khác/);
    assert.throws(() => buildConfig(SECRET, { ...ENV, ACCOUNT: 'khac' }), /accounts\/khac/);
    assert.throws(() => buildConfig(SECRET, { ...ENV, ALLOWED_EMAILS: '' }), /ALLOWED_EMAILS/);
  });
  test('account.json, naming.json: mặc định an toàn, sai kiểu thì báo lỗi', () => {
    const a = parseAccount({ environment: 'test', label: 'x' });
    assert.deepEqual([a.allowWrite, a.allowActivate, [...a.tracks]], [false, false, []]);
    assert.throws(() => parseAccount({ environment: 'prod', label: 'x', allow_write: 'true' }), /allow_write/);
    assert.throws(() => parseAccount({ environment: 'khac', label: 'x' }), /environment/);
    assert.throws(() => parseNaming({ campaign: ['objective', 'b'], months: Array(12).fill('x') }), /track/);
  });
  test('get_rules không đọc được file ngoài thư mục rule', () => {
    const { rules } = buildConfig(SECRET, ENV);
    assert.match(getRules(rules), /chưa chốt/);
    assert.match(getRules(rules, 'account.json'), /allow_write/);
    assert.throws(() => getRules(rules, '../../../CLAUDE'), /Không có chủ đề/);
  });
});

describe('Nguyên tắc của repo', () => {
  const src = join(ROOT, 'src');
  const files = [];
  const walk = (d) => readdirSync(d).forEach((f) => { const p = join(d, f); statSync(p).isDirectory() ? walk(p) : files.push(p); });
  walk(src);
  const code = (f) => readFileSync(f, 'utf8').replace(/^\s*(\/\/|\*|\/\*\*).*$/gm, '');
  test('src không gắn cứng business; chỉ config.js đọc gốc rules/', () => {
    for (const f of files) {
      assert.ok(!/['"`](kids|kidsplaza|marketing|mkt)['"`]/i.test(code(f)), f);
      if (/PATHS\.rules/.test(code(f))) assert.equal(relative(src, f), 'config.js');
    }
    assert.equal(PATHS.rules, join(ROOT, 'rules'));
  });
  test('chỉ tiktok.js gọi TikTok API', () => {
    for (const f of files) if (/business-api\.tiktok\.com/.test(code(f))) assert.equal(relative(src, f), 'tiktok.js');
  });
  test('version ở package.json và cloudbuild.yaml khớp nhau', () => {
    const v = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
    assert.ok(readFileSync(join(ROOT, 'cloudbuild.yaml'), 'utf8').includes(`mcp-tiktok-ads/v${v}`));
  });
});
