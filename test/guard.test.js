import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { assertWriteAllowed, GuardError, parseVnd } from '../src/guard/index.js';
import { ACCOUNT_ID, NAMING, CAT, HERO, testPostAds } from './helpers.js';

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
    for (const path of ['/campaign/delete/', '/adgroup/update/', '/ad/update/', '/smart_plus/campaign/create/', '/smart_plus/campaign/status/update/', '/advertiser/update/', '/bc/transfer/', '/campaign/status/update', '__proto__', 'constructor', null]) {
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

describe('Guard: ngân sách, đổi tên, tạo mới', () => {
  const pa = testPostAds();
  const cfg = (o = {}) => config({ allowCreate: true, createStatus: 'DISABLE', postAds: pa, ...o });
  const AG = 'NAT|All|1844|Broad|Video|PRM|Acquisition|Other|Ads';
  const parent = (o = {}) => ({ account_id: ACCOUNT_ID, campaign_id: '101', campaign_name: CAT, automation: 'MANUAL', objective_type: 'VIDEO_VIEWS', campaign_cbo: false, ...o });
  const post = (path, params) => ({ method: 'POST', path, params });

  const group = (o = {}) => ({ ...parent(), id: '201', type: 'adgroup', budget: 300000, budget_mode: 'BUDGET_MODE_DAY', ...o });
  const daily = (v, o = {}) => post('/adgroup/budget/update/', { budget: [{ adgroup_id: '201', budget: v, ...o }] });
  test('ngân sách ngày: chỉ 200.000 đến 400.000, chỉ ad group MANUAL đặt ngân sách ở ad group', () => {
    for (const v of [200000, 400000]) assertWriteAllowed(daily(v), { config: cfg(), target: group() });
    for (const v of [199999, 400001, 0, -1, 250000.5, '300000', null]) denied('BUDGET_RANGE', daily(v), { config: cfg(), target: group() });
    denied('BUDGET_MODE', daily(300000), { config: cfg(), target: group({ campaign_cbo: true }) });
    denied('BUDGET_MODE', daily(300000), { config: cfg(), target: group({ campaign_cbo: null }) });
    denied('BUDGET_MODE', daily(300000), { config: cfg(), target: group({ budget_mode: 'BUDGET_MODE_TOTAL' }) });
    denied('SMART_PLUS_UNSUPPORTED', daily(300000), { config: cfg(), target: group({ automation: 'SMART_PLUS' }) });
    denied('OUT_OF_SCOPE', daily(300000), { config: cfg(), target: group({ campaign_name: HERO }) });
    denied('TARGET_UNKNOWN', daily(300000), { config: cfg(), target: group({ id: '202' }) });
    denied('INVALID_PARAMS', daily(300000, { bid: 1 }), { config: cfg(), target: group() });
    denied('INVALID_PARAMS', post('/adgroup/budget/update/', { budget: [{ adgroup_id: '201', budget: 300000 }, { adgroup_id: '202', budget: 300000 }] }), { config: cfg(), target: group() });
    denied('WRITE_DISABLED', daily(300000), { config: cfg({ allowWrite: false }), target: group() });
    denied('CONFIG', daily(300000), { config: cfg({ postAds: null }), target: group() });
  });

  const camp = (o = {}) => ({ ...parent(), id: '101', type: 'campaign', name: CAT, budget: 5_000_000, budget_mode: 'BUDGET_MODE_TOTAL', ...o });
  const update = (o) => post('/campaign/update/', { campaign_id: '101', ...o });
  test('Total limit và đổi tên: mỗi lần một việc', () => {
    assertWriteAllowed(update({ budget: 500_000 }), { config: cfg(), target: camp() });
    denied('INVALID_AMOUNT', update({ budget: 499_999 }), { config: cfg(), target: camp() });
    denied('BUDGET_MODE', update({ budget: 6_000_000 }), { config: cfg(), target: camp({ budget_mode: 'BUDGET_MODE_INFINITE' }) });
    denied('BUDGET_MODE', update({ budget: 6_000_000 }), { config: cfg(), target: camp({ campaign_cbo: true }) });
    denied('CREATE_DISABLED', update({ budget: 6_000_000 }), { config: cfg({ allowCreate: false }), target: camp() });
    const name = CAT.replace('SuaBot|SuaBot', 'SuaBot|Hipp');
    assertWriteAllowed(update({ campaign_name: name }), { config: cfg({ allowCreate: false }), target: camp() });
    denied('INVALID_PARAMS', update({ campaign_name: name, budget: 6_000_000 }), { config: cfg(), target: camp() });
    denied('INVALID_PARAMS', update({}), { config: cfg(), target: camp() });
    denied('FORBIDDEN_FIELD', update({ campaign_name: name, budget_mode: 'BUDGET_MODE_DAY' }), { config: cfg(), target: camp() });
    denied('OUT_OF_SCOPE', update({ campaign_name: HERO }), { config: cfg(), target: camp() });
    denied('NAMING', update({ campaign_name: CAT.replace('Video', 'Reach') }), { config: cfg(), target: camp() });
    denied('NAMING', update({ campaign_name: CAT.replace('Dec', 'Thg12') }), { config: cfg(), target: camp() });
  });

  const newCamp = (o = {}) => ({ campaign_name: CAT, objective_type: 'VIDEO_VIEWS', budget_mode: 'BUDGET_MODE_TOTAL', budget: 5_000_000, operation_status: 'DISABLE', request_id: '123', ...o });
  const c = (o) => post('/campaign/create/', newCamp(o));
  test('tạo campaign', () => {
    assertWriteAllowed(c(), { config: cfg() });
    assertWriteAllowed(c({ budget_mode: 'BUDGET_MODE_INFINITE', budget: undefined }), { config: cfg() });
    denied('CREATE_DISABLED', c(), { config: cfg({ allowCreate: undefined }) });
    denied('ACTIVATE_DISABLED', c({ operation_status: 'ENABLE' }), { config: cfg({ createStatus: 'ENABLE', allowActivate: false }) });
    denied('FORBIDDEN_FIELD', c({ operation_status: 'ENABLE' }), { config: cfg() });
    denied('FORBIDDEN_FIELD', c({ budget_optimize_on: true }), { config: cfg() });
    denied('FORBIDDEN_FIELD', c({ objective_type: 'TRAFFIC' }), { config: cfg() });
    denied('BUDGET_MODE', c({ budget_mode: 'BUDGET_MODE_DAY' }), { config: cfg() });
    denied('BUDGET_MODE', c({ budget_mode: 'BUDGET_MODE_INFINITE' }), { config: cfg() });
    denied('INVALID_AMOUNT', c({ budget: 100_000 }), { config: cfg() });
    denied('NO_SETTINGS', c({ campaign_name: CAT.replace('Video', 'Reach') }), { config: cfg() });
    denied('OUT_OF_SCOPE', c({ campaign_name: HERO }), { config: cfg() });
    denied('NAMING', c({ campaign_name: CAT.replace('6sView', 'CPR') }), { config: cfg() });
  });

  const ids = Array.from({ length: 12 }, (_, i) => String(1001 + i));
  const ag = (o = {}, campaign_id = '101') =>
    post('/adgroup/create/', {
      campaign_id, adgroup_name: AG, ...pa.adgroupParams, ...pa.objectives.Video.optimizations['6sView'], location_ids: ids, age_groups: pa.ages[1844], gender: 'GENDER_UNLIMITED',
      budget_mode: 'BUDGET_MODE_DAY', budget: 200000, schedule_type: 'SCHEDULE_FROM_NOW', schedule_start_time: '2026-12-15 03:10:00', operation_status: 'DISABLE', request_id: '5', ...o,
    });
  const agT = (o = {}) => parent({ type: 'adgroup', id: null, ...o });
  test('tạo ad group: mọi thông số phải đúng theo rule và tên', () => {
    assertWriteAllowed(ag(), { config: cfg(), target: agT() });
    for (const o of [{ location_ids: ['1562822'] }, { age_groups: ['AGE_13_17'] }, { gender: 'GENDER_FEMALE' }, { placements: ['PLACEMENT_PANGLE'] }, { bid_type: 'BID_TYPE_CUSTOM' }, { frequency: 50 }, { frequency: undefined }, { interest_category_ids: ['1'] }, { operation_status: 'ENABLE' }]) denied('FORBIDDEN_FIELD', ag(o), { config: cfg(), target: agT() });
    denied('BUDGET_RANGE', ag({ budget: 500000 }), { config: cfg(), target: agT() });
    denied('BUDGET_MODE', ag({ budget_mode: 'BUDGET_MODE_TOTAL' }), { config: cfg(), target: agT() });
    denied('BUDGET_MODE', ag(), { config: cfg(), target: agT({ campaign_cbo: true }) });
    denied('OUT_OF_SCOPE', ag(), { config: cfg(), target: agT({ objective_type: 'TRAFFIC' }) });
    denied('SMART_PLUS_UNSUPPORTED', ag(), { config: cfg(), target: agT({ automation: 'SMART_PLUS' }) });
    denied('FORBIDDEN_ENDPOINT', ag(), { config: cfg(), target: agT({ account_id: '9' }) });
    denied('TARGET_UNKNOWN', ag({}, '102'), { config: cfg(), target: agT() });
    denied('TARGET_UNKNOWN', ag(), { config: cfg() });
    denied('INVALID_PARAMS', ag({ schedule_type: 'SCHEDULE_START_END' }), { config: cfg(), target: agT() });
    denied('NAMING', ag({ adgroup_name: AG.replace('1844', '1834') }), { config: cfg(), target: agT() });
    denied('NAMING', ag({ adgroup_name: AG.replace('NAT', 'VNM') }), { config: cfg(), target: agT() });
    denied('LOCATION_MISSING', ag(), { config: cfg({ postAds: testPostAds((j) => (j.provinces.NOR[0].id = null)) }), target: agT() });
  });
  test('$ref chỉ qua khi lập plan, không bao giờ qua lúc gửi', () => {
    const t = agT({ campaign_id: '$ref:campaign_1' });
    assertWriteAllowed(ag({}, '$ref:campaign_1'), { config: cfg(), target: t, allowRefs: true });
    denied('INVALID_PARAMS', ag({}, '$ref:campaign_1'), { config: cfg(), target: t });
  });

  const IT = '7111111111111111111';
  const ad = (o = {}) => post('/ad/create/', { adgroup_id: '201', creatives: [{ ad_name: IT, ad_format: 'SINGLE_VIDEO', identity_type: 'AUTH_CODE', identity_id: 'x1', tiktok_item_id: IT, operation_status: 'DISABLE', ...o }] });
  const adT = (o = {}) => parent({ type: 'ad', id: null, adgroup_id: '201', ad_count: 0, ...o });
  test('tạo ad: một ad mỗi ad group, tên là ID bài', () => {
    assertWriteAllowed(ad(), { config: cfg(), target: adT() });
    assertWriteAllowed(ad({ identity_type: 'BC_AUTH_TT', identity_authorized_bc_id: 'b' }), { config: cfg(), target: adT() });
    denied('ADGROUP_HAS_AD', ad(), { config: cfg(), target: adT({ ad_count: 1 }) });
    denied('ADGROUP_HAS_AD', ad(), { config: cfg(), target: adT({ ad_count: undefined }) });
    denied('NAMING', ad({ ad_name: 'khác' }), { config: cfg(), target: adT() });
    denied('FORBIDDEN_FIELD', ad({ landing_page_url: 'https://x.vn' }), { config: cfg(), target: adT() });
    denied('FORBIDDEN_FIELD', ad({ identity_type: 'CUSTOMIZED_USER' }), { config: cfg(), target: adT() });
    denied('INVALID_PARAMS', ad({ identity_type: 'BC_AUTH_TT' }), { config: cfg(), target: adT() });
    denied('INVALID_PARAMS', ad({ identity_id: '$ref:code_1' }), { config: cfg(), target: adT() });
  });
  test('nhập ad code: chỉ có mã, phải kèm ID bài để đối chiếu, không lộ mã', () => {
    const a = (p) => post('/tt_video/authorize/', p);
    const t = parent({ type: 'post', id: null, item_id: IT });
    assertWriteAllowed(a({ auth_code: 'CODE12345' }), { config: cfg(), target: t });
    denied('CREATE_DISABLED', a({ auth_code: 'CODE12345' }), { config: cfg({ allowCreate: false }), target: t });
    denied('TARGET_UNKNOWN', a({ auth_code: 'CODE12345' }), { config: cfg(), target: parent() });
    denied('FORBIDDEN_FIELD', a({ auth_code: 'CODE12345', x: 1 }), { config: cfg(), target: t });
    assert.throws(() => assertWriteAllowed(a({ auth_code: 'MA BI MAT' }), { config: cfg(), target: t }), (e) => !e.message.includes('BI MAT'));
  });
});
