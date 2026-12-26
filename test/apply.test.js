// Lập plan và apply: mọi thứ lệch so với lúc duyệt đều dừng trước khi gửi.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../src/store/memory.js';
import { buildSetStatusPlan, savePlan, approvePlan } from '../src/core/plans.js';
import { applyPlan } from '../src/core/apply.js';
import { testConfig, fakeTikTok } from './helpers.js';

const by = 'owner@example.com';
async function setup({ level = 'campaign', ids = ['101'], approve = true } = {}) {
  const cfg = testConfig();
  const store = createMemoryStore();
  const t = fakeTikTok(cfg);
  const rec = await savePlan(store, cfg, await buildSetStatusPlan(t.client, cfg, level, 'DISABLE', ids), { requestedBy: by });
  if (approve) await approvePlan(store, rec.plan_id, { by, sha256: rec.sha256 });
  return { cfg, store, t, id: rec.plan_id };
}
const rejects = (p, code) => assert.rejects(p, (e) => e.code === code, code);

describe('Lập plan', () => {
  test('Smart+ và track ngoài phạm vi bị chặn ngay lúc lập', async () => {
    await rejects(setup({ ids: ['102'] }), 'SMART_PLUS_UNSUPPORTED');
    await rejects(setup({ ids: ['103'] }), 'OUT_OF_SCOPE');
  });
});

describe('Apply', () => {
  test('nội dung bị sửa, khác tài khoản, khác ngữ cảnh, khác bộ rule, quá hạn', async () => {
    let s = await setup();
    await s.store.updatePlan(s.id, (r) => ({ ...r, ops: [{ ...r.ops[0], params: { campaign_ids: ['103'], operation_status: 'DISABLE' } }] }));
    await rejects(applyPlan(s.store, s.t.client, s.cfg, s.id), 'PLAN_TAMPERED');
    s = await setup();
    await rejects(applyPlan(s.store, s.t.client, { ...s.cfg, accountId: '9' }, s.id), 'PLAN_ACCOUNT');
    await rejects(applyPlan(s.store, s.t.client, { ...s.cfg, label: 'khác' }, s.id), 'PLAN_CONTEXT');
    await rejects(applyPlan(s.store, s.t.client, { ...s.cfg, policyVersion: 'khác' }, s.id), 'PLAN_POLICY');
    await rejects(applyPlan(s.store, s.t.client, { ...s.cfg, maxAppliesPerDay: 0 }, s.id), 'DAILY_LIMIT');
    await rejects(applyPlan(s.store, s.t.client, s.cfg, s.id, { now: () => Date.now() + 3_600_000 }), 'PLAN_STATE');
    assert.equal(s.t.posts().length, 0);
  });
  test('campaign đổi tên ra ngoài phạm vi sau khi duyệt => preflight từ chối', async () => {
    const s = await setup();
    s.t.db.campaigns[0].campaign_name = 'Tên khác';
    await rejects(applyPlan(s.store, s.t.client, s.cfg, s.id), 'PLAN_REJECTED');
    assert.equal(s.t.posts().length, 0);
    assert.equal((await s.store.getPlan(s.id)).status, 'rejected');
  });
  test('TikTok trả HTTP 200 kèm code lỗi => plan dừng, không báo thành công', async () => {
    const s = await setup();
    s.t.on('/campaign/status/update/', () => ({ json: { code: 40002, message: 'lỗi giả' } }));
    const r = await applyPlan(s.store, s.t.client, s.cfg, s.id, { by });
    assert.deepEqual([r.ok, r.failedAt, r.done.length], [false, 1, 0]);
    assert.equal((await s.store.getPlan(s.id)).status, 'stopped');
  });
  test('hai lần apply song song chỉ chạy một', async () => {
    const s = await setup();
    const rs = await Promise.allSettled([1, 2].map(() => applyPlan(s.store, s.t.client, s.cfg, s.id)));
    assert.deepEqual(rs.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
    assert.equal(s.t.posts().length, 1);
  });
});
