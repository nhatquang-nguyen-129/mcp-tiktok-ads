// Quản lý ngân sách trong sheet: báo cáo, gợi ý, guard ô, apply đọc lại trước khi ghi, gộp plan về một link.
// Sheet là mảng trong bộ nhớ, TikTok giả ở tầng fetch.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../src/store/memory.js';
import { createSheetsIO, parseBudgetSheet, readTaxonomy, attachBudgets, createBudgetLookup, daysLeftIn } from '../src/budget.js';
import { allocationAllowed, colLetter, sheetOpsProblems, writableTabs } from '../src/guard/index.js';
import * as bs from '../src/core/budgetsheet.js';
import { buildSetStatusPlan, savePlan, approvePlan, rejectPlan } from '../src/core/plans.js';
import { applyPlan } from '../src/core/apply.js';
import { mergePlans, loadPlansToCombine, cancelMerged } from '../src/core/combine.js';
import { planMarkdown, planHeadline, sheetPlanHtml } from '../src/core/render.js';
import { testConfig, fakeTikTok, fakeSheets, CAT, HERO, NAMING, ACCOUNT_ID } from './helpers.js';

const NOW = Date.parse('2026-12-15T03:00:00Z'); // 10:00 ngày 15/12 giờ VN, còn 17 ngày tính cả hôm nay
const now = NOW;
const ym = { y: 2026, m: 12 };
const by = 'owner@example.com';
const row = (campaign_id, spend) => ({ dimensions: { campaign_id }, metrics: { spend: String(spend) } });

/** Sheet: dòng 2 Category thiếu tiền, 3 HeroSKU dư và không còn campaign bật, 4 Facebook, 5 nhóm khác, 6 và 7 chưa phân bổ. */
function setup(over = {}) {
  const cfg = testConfig(over);
  const t = fakeTikTok(cfg);
  t.db.campaigns.find((c) => c.campaign_id === '103').operation_status = 'DISABLE';
  t.on('/report/integrated/get/', ({ params }) => {
    const list = params.start_date === '2026-12-01' ? [row('101', 6_000_000), row('103', 2_000_000)] : params.start_date === '2026-12-08' ? [row('101', 2_800_000)] : [];
    return { json: { code: 0, data: { list, page_info: { page: 1, total_page: 1 } } } };
  });
  return { cfg, t, client: t.client, sheets: fakeSheets(), store: createMemoryStore() };
}
const rejects = (p, code) => assert.rejects(p, (e) => e.code === code || assert.fail(`${e.code}: ${e.message}`));
async function approved(s, plan, at = NOW) {
  const rec = await savePlan(s.store, s.cfg, plan, { requestedBy: by, now: at });
  await approvePlan(s.store, rec.plan_id, { by, sha256: rec.sha256, now: at });
  return rec.plan_id;
}
const apply = (s, id) => applyPlan(s.store, s.client, s.cfg, id, { by, now: () => NOW, sheets: s.sheets });
const transfer = (s, amount = 1_000_000) => bs.buildBudgetTransferPlan({ read: s.sheets.read, client: s.client, cfg: s.cfg, transfers: [{ from_row: 3, to_row: 2, amount }], now });

describe('cấu hình', () => {
  test('nền tảng phải nằm trong filters; không có manage thì tắt; chữ cột, số ngày còn lại', () => {
    const { budgetSheet } = testConfig();
    assert.equal(budgetSheet.manage.platform, 'TikTok');
    const min = { tab: 'm{MM}{YYYY}', match_columns: { track: 'track' }, month_column: 'month', budget_columns: { initial: 'a', adjusted: 'b', additional: 'c' }, filters: { platform: 'TikTok' } };
    assert.equal(parseBudgetSheet(min, NAMING).manage, null);
    assert.throws(() => parseBudgetSheet({ ...min, manage: { platform_column: 'objective', cap: { columns: { month: 'm', budget_group: 'g', platform: 'p', cap_type: 't', amount: 'a' }, types: {} } } }, NAMING), /filters/);
    assert.deepEqual([0, 25, 26].map(colLetter), ['A', 'Z', 'AA']);
    assert.deepEqual([daysLeftIn(ym, now), daysLeftIn({ y: 2026, m: 11 }, now), daysLeftIn({ y: 2027, m: 1 }, now)], [17, 0, 31]);
    assert.deepEqual(writableTabs(budgetSheet, Date.parse('2026-12-31T18:00:00Z')), ['m012027', 'm022027']); // 01:00 1/1 giờ VN
  });
  test('chỉ đọc thì không có hàm ghi sheet', () => {
    assert.equal(createSheetsIO('x').write, undefined);
    assert.equal(typeof createSheetsIO('x', { allowWrite: true }).write, 'function');
  });
});

describe('báo cáo và gợi ý', () => {
  test('chỉ dòng KIDS · TikTok; dự kiến theo tốc độ chi, dòng hết campaign bật thì không chi thêm', async () => {
    const s = setup();
    const ov = await bs.budgetOverview({ read: s.sheets.read, client: s.client, cfg: s.cfg, ym, now });
    assert.deepEqual(ov.rows.map((r) => r.row), [2, 3, 6, 7]);
    const [a, b] = ov.rows;
    assert.deepEqual([a.spent, a.running, a.pace, a.projected], [6_000_000, 1, 400_000, 12_800_000]);
    assert.deepEqual([b.spent, b.running, b.projected], [2_000_000, 0, 2_000_000]);
    assert.deepEqual([ov.pool.initialCap, ov.pool.unallocated, ov.pool.additionalCap], [40_000_000, 22_000_000, 3_000_000]);
    const md = bs.budgetReportMarkdown(s.cfg, ov);
    assert.match(md, /12\.800\.000 ₫ ⚠️/);
    assert.doesNotMatch(md, /99\.000\.000/);
  });
  test('đọc chi tiêu lỗi: ghi cảnh báo, không coi là 0', async () => {
    const s = setup();
    s.t.on('/report/integrated/get/', () => ({ json: { code: 40001, message: 'no permission' } }));
    const ov = await bs.budgetOverview({ read: s.sheets.read, client: s.client, cfg: s.cfg, ym, now });
    assert.equal(ov.rows[0].spent, null);
    assert.match(ov.warnings.join(), /Không đọc được số chi trên TikTok/);
    assert.deepEqual(bs.suggestTransfers(s.cfg, ov).transfers, []);
  });
  test('chi của campaign không còn trong danh sách được nêu ra', async () => {
    const s = setup();
    s.t.db.campaigns = s.t.db.campaigns.filter((c) => c.campaign_id !== '103');
    const ov = await bs.budgetOverview({ read: s.sheets.read, client: s.client, cfg: s.cfg, ym, now });
    assert.match(ov.warnings.join(), /2\.000\.000 ₫ đã chi .*không còn trong danh sách/);
  });
  test('ngày đầu tháng chưa có tốc độ chi: không dự kiến dòng đang bật', async () => {
    const s = setup();
    const ov = await bs.budgetOverview({ read: s.sheets.read, client: s.client, cfg: s.cfg, ym, now: Date.parse('2026-12-01T03:00:00Z') });
    assert.deepEqual([ov.rows[0].projected, ov.pool.projected], [null, null]);
    assert.match(bs.suggestTransfers(s.cfg, ov).warnings.join(), /chưa có tốc độ chi/);
  });
  test('điều chuyển: dòng hết campaign bật nhường trước; chỉ đọc thì không bảo gọi plan_*', async () => {
    const s = setup();
    const ov = await bs.budgetOverview({ read: s.sheets.read, client: s.client, cfg: s.cfg, ym, now });
    const sg = bs.suggestTransfers(s.cfg, ov);
    assert.deepEqual(sg.transfers.map((x) => [x.from_row, x.to_row, x.amount]), [[3, 2, 3_800_000]]);
    assert.match(bs.transfersMarkdown(s.cfg, ov, sg), /plan_budget_transfer/);
    const ro = bs.transfersMarkdown({ ...s.cfg, allowWrite: false }, ov, sg);
    assert.doesNotMatch(ro, /plan_budget/);
    assert.match(ro, /chỉ đọc/);
  });
  test('phân bổ đầu tháng: hạ theo chi, dòng ngoài nhóm mặc định không gợi ý', async () => {
    const s = setup();
    s.t.db.campaigns.push({ ...s.t.db.campaigns[0], campaign_id: '110', campaign_name: CAT.replace('Dec', 'Nov').replaceAll('SuaBot', 'BimTa').replace('Nutrition', 'Diaper') });
    s.t.on('/report/integrated/get/', ({ params }) => ({ json: { code: 0, data: { list: params.start_date === '2026-11-01' ? [row('110', 12_000_000)] : [] } } }));
    const sg = await bs.suggestAllocation({ read: s.sheets.read, client: s.client, cfg: s.cfg, ym, now });
    assert.deepEqual(sg.items.map((x) => [x.row, x.amount]), [[6, 20_000_000], [7, null]]);
    assert.match(sg.items[1].basis, /không phân bổ mặc định/);
    const r = { small: 5_000_000, step: 10_000_000 };
    assert.deepEqual([3e6, 14e6, 15e6, 20e6].map((x) => bs.roundAllocation(x, r)), [5e6, 10e6, 10e6, 20e6]);
    assert.deepEqual([5e6, 15e6, 30e6, 0].map((x) => allocationAllowed(x, r)), [true, false, true, false]);
  });
  test('tra bảng phân loại không phân biệt dấu', async () => {
    const s = setup();
    assert.match(await readTaxonomy(s.sheets.read, s.cfg.budgetSheet, { query: 'sua bot' }), /1 nhóm khớp[\s\S]*Sữa bột/);
    assert.match(await readTaxonomy(s.sheets.read, s.cfg.budgetSheet), /2 nhóm/);
  });
});

describe('guard ghi sheet', () => {
  const alloc = (s, items, month) => bs.buildBudgetAllocationPlan({ read: s.sheets.read, cfg: s.cfg, month, items, now });
  test('chỉ đọc, nền tảng khác, nhóm khác, tháng khác, số không tròn, vượt trần, ô đã có số', async () => {
    const s = setup();
    await rejects(alloc({ ...s, cfg: { ...s.cfg, allowWrite: false } }, [{ row: 6, amount: 5_000_000 }]), 'SHEET_GUARD');
    await rejects(alloc(s, [{ row: 4, amount: 5_000_000 }]), 'SHEET_SCOPE');
    await rejects(alloc(s, [{ row: 5, amount: 5_000_000 }]), 'SHEET_SCOPE');
    await rejects(alloc(s, [{ row: 6, amount: 5_000_000 }], '2026-11'), 'SHEET_MONTH');
    await rejects(alloc(s, [{ row: 6, amount: 15_000_000 }]), 'SHEET_GUARD');
    await rejects(alloc(s, [{ row: 6, amount: 30_000_000 }]), 'SHEET_GUARD');
    await rejects(alloc(s, [{ row: 2, amount: 10_000_000 }]), 'SHEET_GUARD');
    assert.equal((await alloc(s, [{ row: 6, amount: 20_000_000 }])).ops[0].params.a1, 'K6');
  });
  test('không lấy dưới số đã chi; bổ sung không vượt trần additional', async () => {
    const s = setup();
    await rejects(transfer(s, 6_500_000), 'SHEET_BELOW_SPENT');
    const add = (amount) => bs.buildBudgetAdditionalPlan({ read: s.sheets.read, cfg: s.cfg, items: [{ row: 2, amount }], now });
    await rejects(add(4_000_000), 'SHEET_GUARD');
    assert.equal((await add(3_000_000)).ops[0].params.new, 3_000_000);
  });
  test('địa chỉ ô không khớp dòng và cột thì chặn', async () => {
    const s = setup();
    const conf = s.cfg.budgetSheet;
    const state = await bs.readMonthState(s.sheets.read, conf, ym);
    const { ops } = await transfer(s);
    const check = (o) => sheetOpsProblems(o, { allowWrite: true, conf, state, caps: {}, now });
    assert.deepEqual(check(ops), []);
    assert.match(check([{ ...ops[0], params: { ...ops[0].params, a1: 'A1' } }]).join(), /địa chỉ ô A1/);
    assert.match(check([{ ...ops[0], params: { ...ops[0].params, column: 'track' } }]).join(), /không phải cột ngân sách/);
  });
});

describe('apply plan sheet', () => {
  test('ghi đúng ô, đọc lại xác nhận, không gọi lệnh ghi TikTok', async () => {
    const s = setup();
    const r = await apply(s, await approved(s, await transfer(s)));
    assert.deepEqual([r.ok, r.total, r.verify], [true, 2, undefined]);
    assert.deepEqual(s.sheets.writes, [[{ tab: 'm122026', a1: 'L3', value: -1_000_000 }, { tab: 'm122026', a1: 'L2', value: 1_000_000 }]]);
    assert.equal(s.t.posts().length, 0);
  });
  test('trong lúc chờ duyệt: đổi ô, chèn dòng, chèn cột => không ghi gì', async () => {
    const changes = [(tab) => (tab[1][11] = 5), (tab) => tab.splice(1, 0, [...tab[3]]), (tab) => tab.forEach((r, i) => r.splice(0, 0, i ? '' : 'ghi_chu'))];
    for (const change of changes) {
      const s = setup();
      const id = await approved(s, await transfer(s));
      change(s.sheets.tabs.m122026);
      await rejects(apply(s, id), 'PLAN_REJECTED');
      assert.equal(s.sheets.writes.length, 0);
      assert.equal((await s.store.getPlan(id)).status, 'rejected');
    }
  });
  test('không cấu hình ghi sheet: dừng trước khi đổi trạng thái plan', async () => {
    const s = setup();
    const id = await approved(s, await transfer(s));
    await assert.rejects(apply({ ...s, sheets: { read: s.sheets.read } }, id), /chưa được cấu hình ghi/);
    assert.equal((await s.store.getPlan(id)).status, 'approved');
  });
});

describe('gộp plan', () => {
  const status = async (s, st = 'DISABLE') => {
    const lookup = createBudgetLookup({ config: s.cfg.budgetSheet, client: s.client, fetchTab: s.sheets.read });
    return attachBudgets(await buildSetStatusPlan(s.client, s.cfg, 'campaign', st, ['101']), lookup);
  };
  const save = async (s, ...plans) => {
    const out = [];
    for (const p of plans) out.push(await savePlan(s.store, s.cfg, p, { requestedBy: by, now }));
    return out;
  };
  const combine = async (s, recs) => {
    const rec = await savePlan(s.store, s.cfg, mergePlans(s.cfg, await loadPlansToCombine(s.store, s.cfg, recs.map((r) => r.plan_id), now)), { requestedBy: by, now });
    await cancelMerged(s.store, rec.merged_from, rec.plan_id, now);
    return rec;
  };

  test('sheet ghi trước rồi mới TikTok; plan cũ hết dùng; ngân sách hiện theo số sau khi ghi', async () => {
    const s = setup();
    const recs = await save(s, await status(s), await transfer(s));
    const rec = await combine(s, recs);
    assert.deepEqual(rec.ops.map((o) => o.method), ['SHEET', 'SHEET', 'POST']);
    assert.deepEqual([rec.budgets[0].total_before, rec.budgets[0].total], [10_000_000, 11_000_000]);
    assert.equal(planHeadline(rec), 'Update 2 budget cells in tab m122026 · Edited: 1 campaign (status)');
    assert.match(sheetPlanHtml(rec), /2 cells to write/);
    assert.equal((await s.store.getPlan(recs[0].plan_id)).status, 'rejected');
    await approvePlan(s.store, rec.plan_id, { by, sha256: rec.sha256, now });
    const r = await apply(s, rec.plan_id);
    assert.deepEqual([r.ok, r.done.length, s.sheets.writes.length], [true, 3, 1]);
    assert.deepEqual(s.t.posts(), [{ path: '/campaign/status/update/', body: { campaign_ids: ['101'], operation_status: 'DISABLE', advertiser_id: ACCOUNT_ID } }]);
  });
  test('ghi sheet lỗi thì không gửi TikTok; guard TikTok từ chối thì không ghi sheet', async () => {
    let s = setup();
    const go = async () => {
      const rec = await combine(s, await save(s, await transfer(s), await status(s)));
      await approvePlan(s.store, rec.plan_id, { by, sha256: rec.sha256, now });
      return rec.plan_id;
    };
    let id = await go();
    s.sheets.write = async () => { throw new Error('403'); };
    assert.deepEqual([(await apply(s, id)).failedAt, s.t.posts().length], [1, 0]);
    s = setup();
    id = await go();
    s.t.db.campaigns[0].campaign_name = HERO;
    await rejects(apply(s, id), 'PLAN_REJECTED');
    assert.deepEqual([s.sheets.writes.length, s.t.posts().length], [0, 0]);
  });
  test('đọc lại sheet sau khi ghi không khớp hoặc không đọc được => dừng, không gửi TikTok', async () => {
    const breaks = [
      (s) => (s.sheets.tabs.m122026[1][11] = 5),
      (s) => s.sheets.tabs.m122026.forEach((r, i) => r.splice(0, 0, i ? '' : 'ghi_chu')),
      (s) => { s.sheets.read = async () => { throw new Error('503'); }; },
    ];
    for (const [i, change] of breaks.entries()) {
      const s = setup();
      const rec = await combine(s, await save(s, await transfer(s), await status(s)));
      await approvePlan(s.store, rec.plan_id, { by, sha256: rec.sha256, now });
      const write = s.sheets.write;
      s.sheets.write = async (u) => { await write(u); change(s); };
      const r = await apply(s, rec.plan_id);
      assert.deepEqual([r.ok, r.failedAt, r.done.length, s.t.posts().length], [false, 3, 2, 0], `trường hợp ${i + 1}`);
      const saved = await s.store.getPlan(rec.plan_id);
      assert.equal(saved.status, 'stopped');
      assert.ok(saved.result.verify.length);
    }
  });
  test('mâu thuẫn, vượt trần khi cộng lại, plan không còn chờ duyệt => từ chối', async () => {
    const s = setup();
    const merge = async (...plans) => mergePlans(s.cfg, await save(s, ...plans));
    await assert.rejects(merge(await status(s), await status(s, 'ENABLE')), /hai plan đổi khác nhau/);
    await assert.rejects(merge(await transfer(s), await transfer(s, 2_000_000)), /hai số khác nhau/);
    const add = (r) => bs.buildBudgetAdditionalPlan({ read: s.sheets.read, cfg: s.cfg, items: [{ row: r, amount: 2_000_000 }], now });
    await assert.rejects(merge(await add(2), await add(3)), /vượt trần additional/);
    const [a, b] = await save(s, await status(s), await transfer(s));
    await rejectPlan(s.store, a.plan_id, { by, now });
    await assert.rejects(loadPlansToCombine(s.store, s.cfg, [a.plan_id, b.plan_id], now), /chỉ gộp được plan đang chờ duyệt/);
  });
  test('plan con vừa được duyệt trong lúc gộp => huỷ plan gộp, không chạy hai lần', async () => {
    const s = setup();
    const recs = await save(s, await status(s), await transfer(s));
    const [merged] = await save(s, mergePlans(s.cfg, recs));
    await approvePlan(s.store, recs[0].plan_id, { by, sha256: recs[0].sha256, now });
    await assert.rejects(cancelMerged(s.store, merged.merged_from, merged.plan_id, now), /plan gộp đã bị huỷ/);
    assert.equal((await s.store.getPlan(merged.plan_id)).status, 'rejected');
  });
});

test('plan chờ duyệt: bản gọn, đủ cảnh báo, link là dòng cuối và chỉ xuất hiện một lần', async () => {
  const s = setup();
  const plan = await transfer(s);
  plan.warnings.push('cảnh báo thử');
  const rec = await savePlan(s.store, s.cfg, plan, { requestedBy: by, now });
  const md = planMarkdown(rec, s.cfg, now);
  assert.match(md.split('\n').at(-1), new RegExp(`^\\*\\*👉 LINK DUYỆT .*/approve/${rec.plan_id}\\*\\*$`));
  assert.equal(md.match(/\/approve\//g).length, 1);
  assert.match(md, /⚠️ cảnh báo thử/);
  assert.doesNotMatch(md, /\| ---/);
});
