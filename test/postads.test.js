// Chạy bài có sẵn, ad code, ngân sách ngày, Total limit, tối ưu chi tiêu. TikTok và sheet giả.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../src/store/memory.js';
import { createBudgetLookup } from '../src/budget.js';
import { buildPostAdsPlan, startOf, endOf } from '../src/core/postads.js';
import { buildSetBudgetPlan, buildRenameCampaignPlan, savePlan, approvePlan } from '../src/core/plans.js';
import { buildTotalLimitPlan, addTotalLimitsToSheetPlan, allocateTotalLimits } from '../src/core/totallimit.js';
import { buildBudgetAdditionalPlan, buildBudgetTransferPlan } from '../src/core/budgetsheet.js';
import { reviewAdgroups, reviewCampaignSpend, spendReviewMarkdown } from '../src/core/spendreview.js';
import { optimizeSpend, optimizeMarkdown } from '../src/core/optimize.js';
import { readPost, searchLocations } from '../src/core/readers.js';
import { analyzeRows } from '../src/report.js';
import { applyPlan } from '../src/core/apply.js';
import { mergePlans } from '../src/core/combine.js';
import { planMarkdown, planHeadline, planHtmlSections } from '../src/core/render.js';
import { testConfig, testPostAds, fakeTikTok, fakeSheets, CAT, HERO } from './helpers.js';

const NOW = Date.parse('2026-12-15T03:00:00Z'); // 10:00 ngày 15/12 giờ VN
const AG = 'NAT|All|1844|Broad|Video|PRM|Acquisition|Other|Ads';
const NEW = CAT.replace('SuaBot|SuaBot', 'BimTa|BimTa').replace('Nutrition', 'Diaper'); // dòng 6 của sheet giả
const P1 = '7111111111111111111';
const P2 = '7222222222222222222';
const CODE1 = 'CODE+video/1=';
const CODE2 = 'CODE+video/2=';
const by = 'owner@example.com';

function setup(over = {}) {
  const cfg = testConfig({ tracks: ['Category', 'HeroSKU'], ...over });
  const t = fakeTikTok(cfg);
  const sheets = fakeSheets();
  const store = createMemoryStore({ now: () => NOW });
  return { cfg, t, sheets, store, client: t.client, lookup: createBudgetLookup({ config: cfg.budgetSheet, fetchTab: sheets.read, client: t.client, cacheMs: 0 }) };
}
const item = (o = {}) => ({ post: P1, identityId: 'idn-1', campaignName: CAT, adgroupName: AG, ...o });
const build = (s, items, o = {}) => buildPostAdsPlan(s.client, s.cfg, items, { lookup: s.lookup, now: NOW, ...o });
const paths = (plan) => plan.ops.map((o) => o.path.replace(/^sheet:.*/, 'SHEET'));
async function run(s, plan, at = NOW) {
  const rec = await savePlan(s.store, s.cfg, plan, { requestedBy: by, now: at });
  await approvePlan(s.store, rec.plan_id, { by, sha256: rec.sha256, now: at });
  return { rec, r: await applyPlan(s.store, s.client, s.cfg, rec.plan_id, { by, now: () => at, sheets: s.sheets }) };
}
const rejects = (p, re) => assert.rejects(p, (e) => re.test(`${e.code} ${e.message}`) || assert.fail(`${e.code}: ${e.message}`));

describe('lịch chạy', () => {
  const o = { lateStartHour: 20, planTtlMinutes: 5 };
  test('trước 20:00 chạy ngay sau hạn duyệt, từ 20:00 thì 00:00 hôm sau, qua tháng đúng', () => {
    assert.equal(startOf(NOW, o).ms, NOW + 10 * 60_000);
    const late = startOf(Date.parse('2026-12-31T13:00:00Z'), o);
    assert.deepEqual([new Date(late.ms).toISOString(), late.y, late.m, late.d], ['2026-12-31T17:00:00.000Z', 2027, 1, 1]);
  });
  test('ngày dừng là 23:59 giờ VN, trong tháng chạy', () => {
    const s = startOf(NOW, o);
    assert.equal(new Date(endOf('2026-12-20', s).ms).toISOString(), '2026-12-20T16:59:00.000Z');
    for (const d of ['2026-12-14', '2027-01-02', '2026-12-32', '20/12/2026']) assert.throws(() => endOf(d, s));
  });
});

describe('lập plan chạy bài', () => {
  test('campaign đã có (kể cả camp Smart+ cùng tên thì phải hỏi)', async () => {
    const s = setup();
    await rejects(build(s, [item()]), /2 campaign cùng tên.*101.*102/);
    const plan = await build(s, [item({ campaignId: '101' })]);
    assert.deepEqual(paths(plan), ['/adgroup/create/', '/ad/create/']);
    const p = plan.ops[0].params;
    assert.deepEqual([p.campaign_id, p.budget, p.schedule_start_time, p.schedule_type, p.location_ids.length, p.operation_status], ['101', 400_000, '2026-12-15 03:10:00', 'SCHEDULE_FROM_NOW', 12, 'DISABLE']);
    assert.match(plan.warnings.join(' '), /chưa có|chưa đặt/); // camp không có Total limit thì nhắc đặt tay
    await rejects(build(s, [item({ campaignId: '102' })]), /BUDGET_MODE|SMART_PLUS/);
  });
  test('campaign mới: Total limit nhận cả ngân sách tổng, chạy ra đúng ID và trạng thái', async () => {
    const s = setup();
    s.sheets.tabs.m122026[5][10] = 20_000_000;
    const plan = await build(s, [item({ campaignName: NEW }), item({ campaignName: NEW, post: P2, adgroupName: AG.replace('NAT', 'NOR') })]);
    assert.deepEqual(paths(plan), ['/campaign/create/', '/adgroup/create/', '/ad/create/', '/adgroup/create/', '/ad/create/']);
    assert.equal(plan.ops[0].params.budget, 20_000_000);
    assert.equal(plan.ops[3].params.location_ids.length, 9);
    assert.match(planHeadline(plan), /Create: 1 campaign, 2 ad groups, 2 ads/);
    const { rec, r } = await run(s, plan);
    assert.equal(r.ok, true, r.error);
    const c = s.t.db.campaigns.at(-1);
    const gs = s.t.db.adgroups.filter((g) => g.campaign_id === c.campaign_id);
    assert.deepEqual([c.campaign_name, c.operation_status, gs.length], [NEW, 'DISABLE', 2]);
    assert.deepEqual(s.t.db.ads.filter((a) => a.campaign_id === c.campaign_id).map((a) => [a.ad_name, a.adgroup_id]), [[P1, gs[0].adgroup_id], [P2, gs[1].adgroup_id]]);
    assert.ok(!JSON.stringify(s.t.posts()).includes('$ref'));
    assert.match(planMarkdown(await s.store.getPlan(rec.plan_id), s.cfg, NOW), /Xong/);
    assert.ok(await s.store.lastBudgetChange(gs[0].adgroup_id)); // vừa tạo thì cũng tính là vừa đặt ngân sách
  });
  test('thiếu dòng ngân sách, ngày cuối: phải có xác nhận', async () => {
    const s = setup();
    const noRow = CAT.replace('SuaBot|SuaBot', 'Khac|Khac');
    await rejects(build(s, [item({ campaignName: noRow })]), /không có trong bảng ngân sách.*no_budget_row_confirmed/);
    const plan = await build(s, [item({ campaignName: noRow, noBudgetRowConfirmed: true })]);
    assert.equal(plan.ops[0].params.budget_mode, 'BUDGET_MODE_INFINITE');
    await rejects(build(s, [item({ campaignId: '101', endDate: '2026-12-15' })]), /last_day_confirmed/);
    const short = await build(s, [item({ campaignId: '101', endDate: '2026-12-17' })]);
    assert.deepEqual([short.ops[0].params.budget, short.ops[0].params.schedule_end_time], [400_000, '2026-12-17 16:59:00']);
  });
  test('sai tháng, Reach, định dạng, ngân sách ngày ngoài khoảng, thiếu mã tỉnh, trùng bài, chưa cho tạo', async () => {
    const s = setup();
    await rejects(build(s, [item({ campaignName: CAT.replace('Dec', 'Nov') })]), /tháng 12\/2026/);
    await rejects(build(s, [item({ campaignName: CAT.replace('Video', 'Reach') })]), /NO_SETTINGS/);
    await rejects(build(s, [item({ campaignId: '101', dailyBudget: 150_000 })]), /BUDGET_RANGE/);
    await rejects(build(s, [item({ campaignId: '101', dailyBudget: 500_000 })]), /BUDGET_RANGE/);
    await rejects(build(s, [item({ campaignId: '101' }), item({ campaignId: '101' })]), /hai lần/);
    await rejects(build(s, [item({ authCode: CODE1 })]), /đúng một trong hai/);
    await rejects(build(setup({ allowCreate: false }), [item()]), /CREATE_DISABLED/);
    await rejects(build(setup({ postAds: testPostAds((j) => (j.provinces.SOU[0].id = null)) }), [item()]), /LOCATION_MISSING.*TP\.HCM/);
    s.t.on('/identity/video/info/', () => ({ json: { code: 0, data: { video_detail: { item_type: 'CAROUSEL' } } } }));
    await rejects(build(s, [item({ campaignId: '101' })]), /CAROUSEL/);
  });
  test('đổi ngân sách kèm chạy bài: sheet trước, Total limit theo tổng sau khi ghi', async () => {
    const s = setup();
    s.sheets.tabs.m122026[5][10] = 20_000_000;
    const budgetPlan = await buildBudgetAdditionalPlan({ read: s.sheets.read, cfg: s.cfg, items: [{ row: 6, amount: 1_000_000 }], now: NOW });
    const plan = await build(s, [item({ campaignName: NEW })], { budgetPlan });
    assert.deepEqual(paths(plan), ['SHEET', '/campaign/create/', '/adgroup/create/', '/ad/create/']);
    assert.equal(plan.ops[1].params.budget, 21_000_000);
    assert.equal((await run(s, plan)).r.ok, true);
    assert.equal(s.sheets.tabs.m122026[5][12], 1_000_000);
  });
  test('gắn bài vào ad group có sẵn: chỉ khi chưa có ad, kiểm lại lúc chạy', async () => {
    const s = setup();
    await rejects(build(s, [{ post: P1, identityId: 'idn-1', adgroupId: '201' }]), /ADGROUP_HAS_AD/);
    s.t.db.ads.length = 0;
    const plan = await build(s, [{ post: P1, identityId: 'idn-1', adgroupId: '201' }]);
    assert.deepEqual(paths(plan), ['/ad/create/']);
    s.t.db.ads.push({ ad_id: '302', adgroup_id: '201', campaign_id: '101', advertiser_id: s.cfg.accountId });
    await rejects(run(s, plan), /PLAN_REJECTED.*\n.*đã có ad/);
  });
});

describe('ad code', () => {
  const all = async (s, rec) => JSON.stringify([await s.store.listActions(rec.plan_id), planMarkdown(rec, s.cfg, NOW), planHtmlSections(rec), (await s.store.getPlan(rec.plan_id)).result]);
  test('nhập mã trước, đối chiếu bài, dùng identity TikTok trả; không lộ mã', async () => {
    const s = setup();
    const plan = await build(s, [item({ identityId: undefined, authCode: CODE1, campaignId: '101' })]);
    assert.deepEqual(paths(plan), ['/tt_video/authorize/', '/adgroup/create/', '/ad/create/']);
    const { rec, r } = await run(s, plan);
    assert.equal(r.ok, true, r.error);
    assert.equal(s.t.posts()[0].body.auth_code, CODE1);
    assert.deepEqual([s.t.db.ads.at(-1).identity_type, s.t.db.ads.at(-1).identity_id], ['AUTH_CODE', `spark-${P1}`]);
    assert.ok(!(await all(s, rec)).includes('CODE+'));
  });
  test('ad code với campaign mới: nhập mã trước khi tạo campaign', async () => {
    const s = setup();
    const plan = await build(s, [item({ campaignName: NEW, identityId: undefined, authCode: CODE1 })]);
    assert.deepEqual(paths(plan), ['/tt_video/authorize/', '/campaign/create/', '/adgroup/create/', '/ad/create/']);
    const { r } = await run(s, plan);
    assert.equal(r.ok, true, r.error);
  });
  test('mã đã nhập thì không nhập lại; mã của bài khác, hết hạn thì từ chối', async () => {
    const s = setup();
    assert.deepEqual(paths(await build(s, [item({ post: P2, identityId: undefined, authCode: CODE2, campaignId: '101' })])), ['/adgroup/create/', '/ad/create/']);
    await rejects(build(s, [item({ identityId: undefined, authCode: CODE2, campaignId: '101' })]), /khác bài/);
    s.t.spark[CODE2].end = '2026-12-01 00:00:00';
    await rejects(build(s, [item({ post: P2, identityId: undefined, authCode: CODE2, campaignId: '101' })]), /hết hạn/);
    s.t.spark[CODE2].end = '2026-12-20 00:00:00';
    assert.match((await build(s, [item({ post: P2, identityId: undefined, authCode: CODE2, campaignId: '101' })])).warnings.join(' '), /ủy quyền bài .* hết hạn/);
  });
  test('chưa đọc được mã lúc lập plan, nhập xong mới biết là bài khác => dừng, không tạo gì', async () => {
    const s = setup();
    s.t.on('/tt_video/info/', () => ({ json: { code: 40002, message: `invalid code ${CODE1}` } }));
    const plan = await build(s, [item({ identityId: undefined, authCode: CODE1, campaignId: '101' })]);
    assert.match(plan.warnings.join(' '), /chưa đọc được bài từ ad code/);
    s.t.spark[CODE1].item_id = P2;
    s.t.on('/tt_video/info/', () => null);
    const { rec, r } = await run(s, plan);
    assert.deepEqual([r.ok, r.failedAt, r.done.length], [false, 1, 0]);
    assert.match(r.error, /khác bài/);
    assert.deepEqual(s.t.posts().map((p) => p.path), ['/tt_video/authorize/']);
    assert.ok(!(await all(s, rec)).includes('CODE+'));
  });
  test('read_post bằng ad code báo lệch link và không nhắc lại mã', async () => {
    const s = setup();
    const text = await readPost(s.client, P2, undefined, { authCode: CODE1 });
    assert.match(text, /KHÔNG KHỚP LINK/);
    assert.ok(!text.includes('CODE+'));
  });
});

describe('dừng an toàn lúc chạy', () => {
  test('có người tạo campaign cùng tên sau lúc lập plan => không gửi gì', async () => {
    const s = setup();
    const plan = await build(s, [item({ campaignName: NEW })]);
    s.t.db.campaigns.push({ ...s.t.db.campaigns[0], campaign_id: '999', campaign_name: NEW });
    await rejects(run(s, plan), /Đã có campaign mang tên/);
    assert.equal(s.t.posts().length, 0);
  });
  test('TikTok không trả ID, hoặc tạo ad group lỗi => dừng, nêu cái đã tạo', async () => {
    const s = setup();
    const plan = await build(s, [item({ campaignName: NEW })]);
    s.t.on('/adgroup/create/', () => ({ json: { code: 40002, message: 'bad location' } }));
    const { rec, r } = await run(s, plan);
    assert.deepEqual([r.ok, r.failedAt, r.done.length], [false, 2, 1]);
    assert.match(r.done[0].what, /\(900\d\)/);
    assert.equal((await s.store.getPlan(rec.plan_id)).status, 'stopped');
    const s2 = setup();
    const p2 = await build(s2, [item({ campaignName: NEW })]);
    s2.t.on('/campaign/create/', () => ({ json: { code: 0, data: {} } }));
    const out = (await run(s2, p2)).r;
    assert.deepEqual([out.ok, out.failedAt, s2.t.posts().length], [false, 1, 1]);
    assert.match(out.error, /không trả ID/);
  });
});

describe('ngân sách ngày và đổi tên', () => {
  const one = (amount_vnd, o = {}) => [{ adgroup_id: '201', amount_vnd, ...o }];
  const sb = (s, items, now = NOW) => buildSetBudgetPlan(s.client, s.cfg, items, { store: s.store, now });
  test('chạy, đọc lại đúng; 24 giờ sau mới đổi tiếp', async () => {
    const s = setup();
    const { r, rec } = await run(s, await sb(s, one(200_000)));
    assert.equal(r.ok, true, r.error);
    assert.equal(s.t.db.adgroups[0].budget, 200_000);
    assert.match(planHeadline(rec), /Edited: 1 ad group \(daily budget\)/);
    await rejects(sb(s, one(250_000), NOW + 23 * 3_600_000), /BUDGET_TOO_SOON/);
    assert.match((await sb(s, one(250_000, { allow_within_min_hours: true }), NOW + 3_600_000)).warnings[0], /yêu cầu rõ/);
    await sb(s, one(250_000), NOW + 25 * 3_600_000);
  });
  test('đã đổi trên Ads Manager sau lúc lập plan => không gửi; đọc lại lệch => dừng', async () => {
    const s = setup();
    const plan = await sb(s, one(200_000));
    s.t.db.adgroups[0].budget = 350_000;
    await rejects(run(s, plan), /đã đổi từ lúc lập plan/);
    const s2 = setup();
    s2.t.on('/adgroup/budget/update/', () => ({ json: { code: 0, data: {} } })); // nhận lệnh nhưng không đổi
    const { r } = await run(s2, await sb(s2, one(200_000)));
    assert.deepEqual([r.ok, r.done.length], [false, 0]);
    assert.match(r.error, /đọc lại thấy 300\.000 ₫/);
  });
  test('đổi tên campaign', async () => {
    const s = setup();
    const name = CAT.replace('SuaBot|SuaBot', 'SuaBot|Hipp');
    assert.equal((await run(s, await buildRenameCampaignPlan(s.client, s.cfg, '101', name))).r.ok, true);
    assert.equal(s.t.db.campaigns[0].campaign_name, name);
    await rejects(buildRenameCampaignPlan(s.client, s.cfg, '101', 'Tên sai'), /OUT_OF_SCOPE/);
  });
});

describe('Total limit', () => {
  const rule = testPostAds().totalLimit;
  const c = (id, o = {}) => ({ id, status: 'ENABLE', automation: 'MANUAL', cbo: false, limit: 0, spent: 0, create_time: `2026-12-${id.padStart(2, '0')}`, ...o });
  const b = (total, campaigns) => ({ found: true, row: 2, total, spent: campaigns.reduce((a, x) => a + x.spent, 0), campaigns });
  test('camp tắt tính số đã chi, camp bật tính limit, camp mới nhất nhận phần còn lại', () => {
    const rows = [c('1', { status: 'DISABLE', limit: 9_000_000, spent: 2_000_000 }), c('2', { limit: 3_000_000, spent: 1_000_000 }), c('3', { limit: 4_000_000 })];
    assert.deepEqual(allocateTotalLimits(b(20_000_000, rows), { rule }).limits, [{ id: '3', old: 4_000_000, new: 15_000_000 }]);
    assert.equal(allocateTotalLimits(b(20_000_000, rows), { rule, newCampaign: true }).newLimit, 11_000_000);
    const low = allocateTotalLimits(b(9_200_000, rows), { rule, newCampaign: true });
    assert.deepEqual([low.newLimit, low.warnings.length], [null, 1]);
  });
  test('thấp hơn số đã chi, camp không có limit, Smart+: chỉ cảnh báo', () => {
    for (const o of [{ limit: 8_000_000, spent: 5_000_000 }, { limit: 0 }, { limit: 8_000_000, automation: 'SMART_PLUS' }]) {
      const r = allocateTotalLimits(b(5_100_000, [c('1', o)]), { rule });
      assert.deepEqual([r.limits.length, r.warnings.length], [0, 1]);
    }
    assert.equal(allocateTotalLimits({ ...b(5_000_000, [c('1')]), spent: null }, { rule }).limits.length, 0);
  });
  test('plan_total_limit và plan sheet tự kèm Total limit', async () => {
    const s = setup();
    Object.assign(s.t.db.campaigns[0], { budget_mode: 'BUDGET_MODE_TOTAL', budget: 5_000_000 });
    const plan = await buildTotalLimitPlan(s.client, s.cfg, '101', s.lookup, { now: NOW });
    assert.deepEqual(plan.ops[0].params, { campaign_id: '101', budget: 10_000_000 });
    const sheet = await buildBudgetAdditionalPlan({ read: s.sheets.read, cfg: s.cfg, items: [{ row: 2, amount: 2_000_000 }], now: NOW });
    const both = await addTotalLimitsToSheetPlan(sheet, { client: s.client, cfg: s.cfg, lookup: s.lookup, now: NOW });
    assert.deepEqual(paths(both), ['SHEET', '/campaign/update/']);
    assert.equal(both.ops[1].params.budget, 12_000_000);
    assert.equal((await run(s, both)).r.ok, true);
    assert.equal(s.t.db.campaigns[0].budget, 12_000_000);
  });
  test('chưa cho tạo thì plan sheet vẫn lập, chỉ nhắc', async () => {
    const s = setup({ allowCreate: false });
    const sheet = await buildBudgetAdditionalPlan({ read: s.sheets.read, cfg: s.cfg, items: [{ row: 2, amount: 2_000_000 }], now: NOW });
    const r = await addTotalLimitsToSheetPlan(sheet, { client: s.client, cfg: s.cfg, lookup: s.lookup, now: NOW });
    assert.deepEqual(paths(r), ['SHEET']);
    assert.match(r.warnings.join(' '), /Total limit/);
  });
});

describe('gộp plan', () => {
  const save = (s, p) => savePlan(s.store, s.cfg, p, { requestedBy: by, now: NOW });
  test('Total limit tính theo ngân sách cũ => không gộp; hai plan tạo cùng campaign => không gộp', async () => {
    const s = setup();
    s.sheets.tabs.m122026[5][10] = 20_000_000;
    const a = await save(s, await build(s, [item({ campaignName: NEW })]));
    const sheet = await save(s, await buildBudgetAdditionalPlan({ read: s.sheets.read, cfg: s.cfg, items: [{ row: 6, amount: 1_000_000 }], now: NOW }));
    assert.throws(() => mergePlans(s.cfg, [a, sheet]), /Total limit tính ở plan khác/);
    const b = await save(s, await build(s, [item({ campaignName: NEW, post: P2 })]));
    assert.throws(() => mergePlans(s.cfg, [a, b]), /cùng tạo campaign/);
    const other = await save(s, await buildSetBudgetPlan(s.client, s.cfg, [{ adgroup_id: '201', amount_vnd: 200_000 }], { now: NOW }));
    assert.equal(mergePlans(s.cfg, [other, a]).ops.length, 4);
  });
});

describe('chi tiêu', () => {
  const s0 = testPostAds().budgetSuggestion;
  const g = (o) => ({ id: '1', name: 'a', on: true, daily: 400_000, endMs: null, createdMs: NOW - 5 * 86_400_000, spent: 0, lastChange: null, ...o });
  const kind = (o) => {
    const r = reviewAdgroups(s0, { groups: [g(o)], now: NOW }).rows[0];
    return [r.kind, r.amount];
  };
  test('chỉ giữ hoặc hạ; mốc 200.000 ₫ × 14 ngày', () => {
    assert.equal(reviewAdgroups(s0, { groups: [], now: NOW }).reference, 2_800_000);
    assert.deepEqual(kind({ spent: 1_000_000 }), ['ok', null]); // còn thiếu nhiều: giữ
    assert.deepEqual(kind({ spent: 2_900_000, daily: 300_000 }), ['lower', 200_000]); // đã vượt mốc
    assert.deepEqual(kind({ spent: 0, daily: 200_000 }), ['ok', null]); // tụt nhưng không tăng
    assert.deepEqual(kind({ on: false }), ['skip', null]);
    assert.deepEqual(kind({ daily: null }), ['skip', null]);
    assert.deepEqual(kind({ spent: 1_000_000, recentDaily: 100_000 }), ['under', null]);
    assert.deepEqual(kind({ spent: 900_000, endMs: Date.parse('2026-12-17T16:59:00Z') }), ['lower', 200_000]);
    assert.ok(reviewAdgroups(s0, { groups: [g({ spent: 2_900_000, lastChange: new Date(NOW - 3_600_000).toISOString() })], now: NOW }).rows[0].canChangeAt > NOW);
  });
  test('review_spend và optimize_spend đọc đúng, bỏ camp Smart+; chỉ đọc thì không nhắc plan', async () => {
    const s = setup();
    s.t.db.campaigns[1].operation_status = 'ENABLE';
    s.t.db.reports.AUCTION_ADGROUP = [{ dimensions: { adgroup_id: '201' }, metrics: { spend: '2900000' } }];
    s.t.db.reports.AUCTION_CAMPAIGN = [{ dimensions: { campaign_id: '101' }, metrics: { spend: '2900000' } }];
    const r = await reviewCampaignSpend(s.client, s.cfg, s.store, '101', { now: NOW });
    assert.match(spendReviewMarkdown(s.cfg, r), /plan_set_budget với items = \[\{"adgroup_id":"201","amount_vnd":200000\}\]/);
    const o = await optimizeSpend({ client: s.client, cfg: s.cfg, store: s.store, sheets: s.sheets, now: NOW, filters: { track: 'category' } });
    assert.deepEqual([o.camps.length, o.skipped, o.proposals.length], [1, 1, 1]);
    assert.match(optimizeMarkdown({ ...s.cfg, allowWrite: false }, o), /chỉ đọc: người dùng/);
    await assert.rejects(optimizeSpend({ client: s.client, cfg: s.cfg, now: NOW, filters: { abc: 'x' } }), /Không lọc được/);
    assert.equal((await optimizeSpend({ client: s.client, cfg: { ...s.cfg, tracks: [] }, now: NOW })).camps.length, 2); // chưa khai báo track vẫn đọc được
  });
  test('analyze so trong cùng mục tiêu; search_locations gom theo mã trong tên', async () => {
    const row = (id, objective, cpr, o = {}) => ({ id, name: id, objective, cpr, results: 1, spend: 10, frequency: 1, ...o });
    const a = analyzeRows([row('1', 'REACH', 1), row('2', 'REACH', 1), row('3', 'REACH', 5), row('4', 'VIDEO_VIEWS', 50), row('5', 'VIDEO_VIEWS', null, { results: 0 })], [row('9', 'REACH', 1, { frequency: 4 })]);
    assert.deepEqual([a.expensive.map((x) => x.id), a.highFreq.map((x) => x.id)], [['3', '5'], ['9']]);
    const s = setup();
    s.t.db.adgroups.push({ adgroup_id: '202', adgroup_name: AG.replace('NAT', 'HPG'), campaign_id: '101', location_ids: ['555'] });
    assert.match(await searchLocations(s.client, s.cfg, { code: 'HPG' }), /HPG \| 1 \| 1 \| 555/);
  });
});
