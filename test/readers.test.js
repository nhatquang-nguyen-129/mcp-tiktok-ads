// Báo cáo, campaign, bài viết, ngân sách, check.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { report, resolveRange } from '../src/report.js';
import { check } from '../src/check.js';
import { listCampaigns, listIdentities, readPost, parsePostId, expandShareLink } from '../src/core/readers.js';
import { createBudgetLookup, budgetState, budgetMarkdown } from '../src/budget.js';
import { testConfig, fakeTikTok, CAT, HERO } from './helpers.js';

const row = (dimensions, metrics) => ({ dimensions, metrics });

describe('report', () => {
  test('cấp campaign: kết quả cộng từ ad group vì TikTok trả 0; REACH tính theo hiển thị', async () => {
    const t = fakeTikTok(testConfig());
    t.db.reports.AUCTION_CAMPAIGN = [
      row({ campaign_id: '101' }, { campaign_name: 'Views', objective_type: 'VIDEO_VIEWS', spend: '300000', impressions: '1000', result: '0', reach: '-' }),
      row({ campaign_id: '103' }, { campaign_name: 'Reach', objective_type: 'REACH', spend: '100000', impressions: '4000', reach: '2000', result: '0' }),
    ];
    t.db.reports.AUCTION_ADGROUP = [row({ adgroup_id: '1' }, { campaign_id: '101', result: '20' }), row({ adgroup_id: '2' }, { campaign_id: '101', result: '10' }), row({ adgroup_id: '3' }, { campaign_id: '103', result: '999' })];
    const out = await report(t.client, { since: '2026-12-01', until: '2026-12-07' });
    assert.match(out, /Views .*300\.000 ₫.*\| 30 \| 10\.000 ₫ \| — \|/);
    assert.match(out, /Reach .*\| 4\.000 \| 25,00 ₫ \| 50\.000 ₫ \|/);
    assert.match(out, /Tổng chi tiêu 400\.000 ₫/);
    assert.doesNotMatch(out, /999|NaN/);
  });
  test('không có số liệu, khoảng ngày sai', async () => {
    const t = fakeTikTok(testConfig());
    assert.match(await report(t.client, { level: 'ad' }), /Không có số liệu/);
    assert.throws(() => resolveRange({ since: '2026-12-02' }), /cả hai/);
    assert.throws(() => resolveRange({ days: 0 }), /1 đến 90/);
  });
});

test('list_campaigns lọc theo trạng thái, track', async () => {
  const cfg = testConfig();
  const { client } = fakeTikTok(cfg);
  assert.match(await listCampaigns(client, cfg), /^2 campaign/);
  assert.match(await listCampaigns(client, cfg, { status: 'ALL', track: 'Category' }), /^2 campaign[\s\S]*UPGRADED_SMART_PLUS/);
  assert.match(await listCampaigns(client, cfg, { nameContains: 'hoppi' }), /^1 campaign/);
});

describe('bài viết', () => {
  test('nhận link đầy đủ hoặc ID, từ chối link lạ', () => {
    assert.equal(parsePostId('https://www.tiktok.com/@kidsplaza/video/7300000000000000001?x=1'), '7300000000000000001');
    assert.equal(parsePostId('7300000000000000001'), '7300000000000000001');
    for (const bad of ['https://vt.tiktok.com/ZS123/', 'https://evil.com/tiktok.com/@a/video/7300000000000000001', '']) assert.throws(() => parsePostId(bad), /Không nhận ra bài/);
  });
  test('link rút gọn: đi theo chuyển hướng, chỉ tới host tiktok.com', async () => {
    const seen = [];
    const hop = (map) => async (url) => {
      seen.push(url);
      return new Response(null, map[url] ? { status: 301, headers: { location: map[url] } } : { status: 200 });
    };
    const full = 'https://www.tiktok.com/@kidsplaza/video/7300000000000000001?_r=1';
    assert.equal(await expandShareLink('https://vt.tiktok.com/ZS1/', hop({ 'https://vt.tiktok.com/ZS1/': 'https://www.tiktok.com/t/ZS1/', 'https://www.tiktok.com/t/ZS1/': full })), full);
    seen.length = 0;
    for (const to of ['https://evil.com/@a/video/7300000000000000001', 'http://www.tiktok.com/@a/video/7300000000000000001', 'https://tiktok.com.evil.com/x', undefined]) {
      await assert.rejects(expandShareLink('https://vm.tiktok.com/ZS2/', hop({ 'https://vm.tiktok.com/ZS2/': to })), /link rút gọn/);
    }
    assert.deepEqual([...new Set(seen)], ['https://vm.tiktok.com/ZS2/']);
    seen.length = 0;
    for (const same of ['7300000000000000001', full, 'https://evil.com/t/x']) assert.equal(await expandShareLink(same, hop({})), same);
    assert.equal(seen.length, 0);
  });
  test('BC_AUTH_TT gửi kèm BC ID, loại khác thì không', async () => {
    const t = fakeTikTok(testConfig());
    assert.match(await readPost(t.client, '7300000000000000001', 'idn-1'), /Bài 7300000000000000001/);
    assert.equal(t.calls.at(-1).params.identity_authorized_bc_id, 'bc-9');
    await readPost(t.client, '7300000000000000001', 'idn-2');
    assert.ok(!('identity_authorized_bc_id' in t.calls.at(-1).params));
    await assert.rejects(readPost(t.client, '7300000000000000001', 'la'), /Không có identity/);
    assert.match(await listIdentities(t.client, { nameContains: 'kids' }), /1\/2 identity/);
  });
  test('ủy quyền hết hạn (40000) => báo không dùng được', async () => {
    const t = fakeTikTok(testConfig());
    t.on('/identity/video/info/', () => ({ json: { code: 40000, message: 'Unable to fetch a valid item' } }));
    assert.match(await readPost(t.client, '7300000000000000001', 'idn-2'), /KHÔNG DÙNG ĐƯỢC/);
  });
});

describe('ngân sách', () => {
  const HEAD = ['platform', 'objective', 'budget_group', 'region', 'category_level_1', 'month', 'optimization', 'track', 'pillar', 'group', 'initial_budget', 'adjusted_budget', 'additional_budget'];
  const line = (platform, initial = 10_000_000) => [platform, 'Video', 'KIDS', 'NAT', 'Nutrition', '2026-12-01', '6sView', 'Category', 'SuaBot', 'SuaBot', initial, '-1.000.000', ''];
  const now = Date.parse('2026-12-15T05:00:00Z');
  const setup = (rows, spend) => {
    const cfg = testConfig();
    const t = fakeTikTok(cfg);
    t.db.reports.AUCTION_CAMPAIGN = spend ?? [row({ campaign_id: '101' }, { spend: '5000000' }), row({ campaign_id: '102' }, { spend: '1000000' }), row({ campaign_id: '103' }, { spend: '7000000' })];
    return { t, lookup: createBudgetLookup({ config: cfg.budgetSheet, client: t.client, fetchTab: async (tab) => (tab === 'm122026' ? rows : null) }) };
  };
  test('chỉ lấy dòng TikTok; đã chi gồm mọi campaign cùng dòng, không gồm campaign khác', async () => {
    const { t, lookup } = setup([HEAD, line('Facebook', 99), line('TikTok')]);
    const b = await lookup(CAT, { now });
    assert.deepEqual([b.row, b.total, b.spent, b.remaining, budgetState(b)], [3, 9_000_000, 6_000_000, 3_000_000, 'ok']);
    const p = t.calls.at(-1).params;
    assert.deepEqual([p.start_date, p.end_date], ['2026-12-01', '2026-12-15']);
    assert.match(budgetMarkdown(b), /tổng 9\.000\.000 ₫/);
  });
  test('không đọc được chi tiêu => không coi là 0', async () => {
    const { t, lookup } = setup([HEAD, line('TikTok')]);
    t.on('/report/integrated/get/', () => ({ json: { code: 40001, message: 'no permission' } }));
    const b = await lookup(CAT, { now });
    assert.deepEqual([b.found, b.spent, b.remaining, budgetState(b)], [true, null, null, 'unknown_spend']);
  });
  test('không có dòng, trùng dòng, thiếu cột, sai tên, không có tab', async () => {
    const reason = async (rows, name = CAT) => (await setup(rows).lookup(name, { now })).reason;
    assert.equal(await reason([HEAD, line('TikTok')], HERO), 'no_row');
    assert.equal(await reason([HEAD, line('TikTok'), line('TikTok')]), 'ambiguous');
    assert.equal(await reason([HEAD.slice(1)]), 'missing_columns');
    assert.equal(await reason([HEAD], 'abc'), 'bad_name');
    assert.equal(await reason([HEAD], CAT.replace('Dec', 'Nov')), 'no_tab');
  });
});

test('check nêu đúng quyền thiếu', async () => {
  const cfg = testConfig();
  const t = fakeTikTok(cfg);
  assert.equal((await check(t.client, cfg)).ok, true);
  t.on('/identity/get/', () => ({ json: { code: 40001, message: 'no permission' } }));
  const r = await check(t.client, cfg);
  assert.equal(r.ok, false);
  assert.match(r.text, /✗ Đọc identity.*40001/);
});
