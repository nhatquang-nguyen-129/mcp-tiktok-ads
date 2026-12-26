// Client: cách gửi request, nhận biết lỗi, phân trang, chỉ thử lại lệnh đọc.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { TikTokApiError } from '../src/tiktok.js';
import { redact } from '../src/redact.js';
import { testConfig, fakeTikTok, ACCOUNT_ID, CAT } from './helpers.js';

const make = (over) => fakeTikTok(testConfig(over));

describe('Client TikTok', () => {
  test('token ở header, không ở URL; advertiser_id lấy từ cấu hình dù bên gọi truyền khác', async () => {
    const t = make();
    await t.client.get('/campaign/get/', { advertiser_id: '999', filtering: { campaign_ids: ['101'] } });
    const c = t.calls[0];
    assert.equal(c.host, 'business-api.tiktok.com');
    assert.equal(c.headers['Access-Token'], 'TOKEN_GIA_123456789');
    assert.doesNotMatch(c.url, /TOKEN_GIA/);
    assert.equal(c.params.advertiser_id, ACCOUNT_ID);
    assert.deepEqual(c.params.filtering, { campaign_ids: ['101'] });
    assert.equal(c.body, undefined);
  });
  test('HTTP 200 kèm code khác 0 là lỗi, ở cả lệnh đọc và lệnh ghi', async () => {
    const t = make();
    const bad = () => ({ json: { code: 40002, message: 'bad param', request_id: 'r1' } });
    t.on('/campaign/get/', bad);
    await assert.rejects(t.client.listCampaigns(), (e) => e instanceof TikTokApiError && e.code === 40002 && /bad param/.test(e.message));
    assert.equal(t.calls.length, 1, 'lỗi thường không thử lại');
    const w = make();
    const target = await w.client.fetchTarget('campaign', '101');
    w.on('/campaign/status/update/', bad);
    await assert.rejects(w.client.postGuarded('/campaign/status/update/', { campaign_ids: ['101'], operation_status: 'DISABLE' }, { target }), TikTokApiError);
  });
  test('phản hồi thiếu code hoặc không phải JSON là lỗi', async () => {
    const t = make();
    t.on('/campaign/get/', () => ({ json: { data: { list: [] } } }));
    await assert.rejects(t.client.listCampaigns(), TikTokApiError);
    t.on('/campaign/get/', () => ({ json: '<html>' }));
    await assert.rejects(t.client.listCampaigns(), TikTokApiError);
  });
  test('lệnh đọc lỗi tạm thời thử lại đúng một lần; lệnh ghi không bao giờ gửi lại', async () => {
    const t = make();
    let n = 0;
    t.on('/campaign/get/', () => (++n === 1 ? { json: { code: 50000, message: 'busy' } } : null));
    assert.equal((await t.client.listCampaigns()).length, 3);
    assert.equal(n, 2);
    const w = make();
    const target = await w.client.fetchTarget('campaign', '101');
    w.on('/campaign/status/update/', () => ({ json: { code: 50000, message: 'busy' } }));
    await assert.rejects(w.client.postGuarded('/campaign/status/update/', { campaign_ids: ['101'], operation_status: 'DISABLE' }, { target }));
    assert.equal(w.posts().length, 1);
  });
  test('phân trang lấy đủ; quá giới hạn thì báo lỗi thay vì trả thiếu', async () => {
    const t = make();
    t.on('/campaign/get/', ({ params }) => ({ json: { code: 0, data: { list: [{ campaign_id: String(params.page) }], page_info: { total_page: 3 } } } }));
    assert.deepEqual((await t.client.getAll('/campaign/get/')).map((c) => c.campaign_id), ['1', '2', '3']);
    await assert.rejects(t.client.getAll('/campaign/get/', {}, { maxPages: 2 }), /dài quá 2 trang/);
  });
  test('endpoint đọc ngoài danh sách bị chặn trước khi gửi', async () => {
    const t = make();
    await assert.rejects(t.client.get('/bc/get/'), /không được phép/);
    assert.equal(t.calls.length, 0);
  });
  test('fetchTarget của ad lấy campaign cha để guard kiểm tra; ID không có thì báo lỗi', async () => {
    const t = make();
    const o = await t.client.fetchTarget('ad', '301');
    assert.deepEqual([o.type, o.campaign_id, o.campaign_name, o.automation], ['ad', '101', CAT, 'MANUAL']);
    await assert.rejects(t.client.fetchTarget('ad', '999'), /Không có ad 999/);
  });
  test('postGuarded tự gắn advertiser_id, guard chặn thì không gửi', async () => {
    const t = make();
    const target = await t.client.fetchTarget('campaign', '101');
    await t.client.postGuarded('/campaign/status/update/', { campaign_ids: ['101'], operation_status: 'DISABLE' }, { target });
    assert.deepEqual(t.posts(), [{ path: '/campaign/status/update/', body: { campaign_ids: ['101'], operation_status: 'DISABLE', advertiser_id: ACCOUNT_ID } }]);
    const ro = make({ allowWrite: false });
    await assert.rejects(ro.client.postGuarded('/campaign/status/update/', { campaign_ids: ['101'], operation_status: 'DISABLE' }, { target }), /chỉ đọc/);
    assert.equal(ro.calls.length, 0);
  });
});

test('redact che header Access-Token', () => {
  assert.doesNotMatch(redact('{"Access-Token":"abcdef0123456789"}'), /abcdef/);
});
