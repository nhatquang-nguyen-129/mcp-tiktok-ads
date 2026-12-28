import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { assertWriteAllowed, GuardError, parseVnd } from '../src/guard/index.js';
import { ACCOUNT_ID, NAMING, CAT, HERO } from './helpers.js';

const config = (o = {}) => ({ accountId: ACCOUNT_ID, allowWrite: true, allowActivate: true, tracks: ['Category'], nameShape: NAMING, ...o });
const target = (o = {}) => ({ id: '101', type: 'campaign', account_id: ACCOUNT_ID, campaign_name: CAT, automation: 'MANUAL', ...o });
const req = (o = {}) => ({ method: 'POST', path: '/campaign/status/update/', params: { campaign_ids: ['101'], operation_status: 'DISABLE' }, ...o });
const denied = (code, r, ctx) => assert.throws(() => assertWriteAllowed(r, ctx), (e) => e instanceof GuardError && e.code === code, code);

describe('Guard: mặc định từ chối', () => {
  test('lệnh hợp lệ đi qua', () => {
    assert.deepEqual(assertWriteAllowed(req(), { config: config(), target: target() }), { type: 'campaign', id: '101' });
  });
  test('chế độ chỉ đọc chặn mọi lệnh ghi; thiếu cờ cũng chặn', () => {
    denied('WRITE_DISABLED', req(), { config: config({ allowWrite: false }), target: target() });
    denied('WRITE_DISABLED', req(), { config: config({ allowWrite: undefined }), target: target() });
    denied('CONFIG', req(), { target: target() });
  });
  test('endpoint, phương thức ngoài allowlist', () => {
    for (const path of ['/campaign/create/', '/campaign/update/', '/adgroup/budget/update/', '/smart_plus/campaign/status/update/', '/advertiser/update/', '/bc/transfer/', '/campaign/status/update', '__proto__', 'constructor', null]) {
      denied('FORBIDDEN_ENDPOINT', req({ path }), { config: config(), target: target() });
    }
    denied('FORBIDDEN_METHOD', req({ method: 'DELETE' }), { config: config(), target: target() });
  });
  test('body: field lạ (kể cả advertiser_id), nhiều ID, DELETE đều bị chặn', () => {
    const p = (o) => req({ params: { campaign_ids: ['101'], operation_status: 'DISABLE', ...o } });
    denied('FORBIDDEN_FIELD', p({ advertiser_id: '999' }), { config: config(), target: target() });
    denied('FORBIDDEN_FIELD', p({ budget: 1 }), { config: config(), target: target() });
    denied('FORBIDDEN_FIELD', p({ operation_status: 'DELETE' }), { config: config(), target: target() });
    for (const ids of [['101', '102'], [], '101', [101]]) denied('INVALID_PARAMS', p({ campaign_ids: ids }), { config: config(), target: target() });
  });
  test('đối tượng: chưa đọc, sai ID, sai cấp, khác tài khoản', () => {
    denied('TARGET_UNKNOWN', req(), { config: config() });
    denied('TARGET_UNKNOWN', req(), { config: config(), target: target({ id: '102' }) });
    denied('TARGET_UNKNOWN', req(), { config: config(), target: target({ type: 'adgroup' }) });
    denied('FORBIDDEN_ENDPOINT', req(), { config: config(), target: target({ account_id: '999' }) });
    denied('FORBIDDEN_ENDPOINT', req(), { config: config(), target: target({ account_id: '' }) });
  });
  test('Smart+ hoặc không rõ loại campaign', () => {
    for (const automation of ['UPGRADED_SMART_PLUS', 'SMART_PLUS', null]) denied('SMART_PLUS_UNSUPPORTED', req(), { config: config(), target: target({ automation }) });
  });
  test('track ngoài phạm vi, tên sai quy ước, chưa khai báo track', () => {
    denied('OUT_OF_SCOPE', req(), { config: config(), target: target({ campaign_name: HERO }) });
    denied('OUT_OF_SCOPE', req(), { config: config(), target: target({ campaign_name: 'Camp test' }) });
    denied('OUT_OF_SCOPE', req(), { config: config({ tracks: [] }), target: target() });
  });
  test('chỉ campaign Reach và Video; chưa khai báo loại nào thì chặn hết', () => {
    const as = (objective) => target({ campaign_name: CAT.replace(/^Video/, objective) });
    assertWriteAllowed(req(), { config: config(), target: as('Reach') });
    for (const o of ['Engage', 'Sales', 'Traffic', 'video']) denied('OUT_OF_SCOPE', req(), { config: config(), target: as(o) });
    denied('OUT_OF_SCOPE', req(), { config: config({ nameShape: { ...NAMING, agentObjectives: undefined } }), target: target() });
  });
  test('bật cần allow_activate, tắt thì không', () => {
    const on = req({ params: { campaign_ids: ['101'], operation_status: 'ENABLE' } });
    denied('ACTIVATE_DISABLED', on, { config: config({ allowActivate: false }), target: target() });
    assertWriteAllowed(req(), { config: config({ allowActivate: false }), target: target() });
  });
});

test('tiền VND: chấp nhận dấu chấm ngàn, từ chối số lẻ', () => {
  assert.equal(parseVnd('2.000.000'), 2_000_000);
  for (const v of ['1,5', '500k', '', 1000.5, -1]) assert.throws(() => parseVnd(v), GuardError);
});
