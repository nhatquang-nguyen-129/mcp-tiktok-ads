// Guard cho lệnh tạo mới và đổi ngân sách. Mọi giá trị phải đúng bằng giá trị suy ra từ rule (post-ads.json, naming.json) và tên đối tượng;
// khác một chút hoặc thừa field thì từ chối.

import { GuardError } from './errors.js';
import { formatVnd } from './money.js';
import { assertTrackInScope, nameParts } from './scope.js';

const fail = (code, msg) => {
  throw new GuardError(code, msg);
};
const ID = /^\d{1,25}$/;
const REF = /^\$ref:[a-z0-9_]{1,60}$/;
const UTC = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const AD_IDENTITIES = ['AUTH_CODE', 'BC_AUTH_TT', 'TT_USER'];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** ID thật, hoặc $ref tới đối tượng tạo trong cùng plan (chỉ lúc lập plan và preflight, không bao giờ lúc gửi). */
const idOk = (v, allowRefs) => typeof v === 'string' && (ID.test(v) || (allowRefs === true && REF.test(v)));

function onlyFields(params, allowed, path) {
  for (const k of Object.keys(params)) if (!allowed.includes(k)) fail('FORBIDDEN_FIELD', `Field "${k}" bị cấm ở ${path}.`);
}

function ruleOf(cfg) {
  if (!cfg.postAds) fail('CONFIG', 'Chưa có rule post-ads.json: không tạo, không đổi ngân sách được.');
  return cfg.postAds;
}

function needCreate(cfg, { create = true } = {}) {
  if (cfg.allowCreate !== true) fail('CREATE_DISABLED', 'Tài khoản này chưa cho agent tạo quảng cáo hay đặt Total limit (account.json allow_create).');
  if (create && cfg.createStatus === 'ENABLE' && cfg.allowActivate !== true) fail('ACTIVATE_DISABLED', 'create_status ENABLE cần allow_activate.');
}

/** Thông số của tên campaign theo rule: { parts, spec: objectives[…], opt: optimizations[…] }. */
export function campaignSpec(cfg, name) {
  const pa = ruleOf(cfg);
  assertTrackInScope(cfg, name, `Campaign "${name}"`);
  const shape = cfg.nameShape;
  const parts = nameParts(name, shape);
  if (parts.some((p) => !/^[A-Za-z0-9]+$/.test(p))) fail('NAMING', `Tên campaign chỉ gồm chữ không dấu và số trong từng thành phần: ${JSON.stringify(name)}.`);
  if (!shape.months.includes(parts[shape.month]) || !/^20\d{2}$/.test(parts[shape.year])) fail('NAMING', `Tên campaign sai năm hoặc tháng: ${JSON.stringify(name)}.`);
  const at = (k) => parts[shape.parts.indexOf(k)];
  const objective = parts[shape.objective];
  const spec = Object.hasOwn(pa.objectives, objective) ? pa.objectives[objective] : null;
  if (!spec) fail('NO_SETTINGS', `Chưa có thông số cho camp ${objective} trong post-ads.json{rule:settings_missing}: agent chưa tạo được, hỏi người dùng thông số.`);
  const code = at('optimization');
  const opt = Object.hasOwn(spec.optimizations, code) ? spec.optimizations[code] : null;
  if (!opt) fail('NAMING', `Optimization "${code}" không dùng được với ${objective} (chỉ ${Object.keys(spec.optimizations).join(', ')}).`);
  const region = Object.hasOwn(pa.locations, at('region')) ? pa.locations[at('region')] : null;
  if (!region) fail('NAMING', `Vùng "${at('region')}" trong tên campaign không có trong post-ads.json.`);
  return { parts, spec, opt, region, pillar: at('pillar') };
}

/** Mọi thông số ad group suy ra được từ tên campaign và tên ad group. */
export function adgroupSpec(cfg, campaignName, adgroupName) {
  const pa = ruleOf(cfg);
  const c = campaignSpec(cfg, campaignName);
  const an = pa.adgroupName;
  const p = String(adgroupName ?? '').split('|');
  if (p.length !== an.segments || p.some((x) => !/^[A-Za-z0-9]+$/.test(x))) fail('NAMING', `Tên ad group phải có đúng ${an.segments} thành phần chữ không dấu và số, ngăn bằng "|" (nhận ${JSON.stringify(adgroupName)}).`);
  const pick = (map, key, what) => (Object.hasOwn(map, key) ? map[key] : fail('NAMING', `${what} "${key}" trong tên ad group không có trong post-ads.json (có: ${Object.keys(map).join(', ')}).`));
  const provinces = pick(pa.locations, p[an.location], 'location');
  const names = new Set(c.region.map((x) => x.name));
  if (provinces.some((x) => !names.has(x.name))) fail('NAMING', `Location ${p[an.location]} vượt ra ngoài vùng của campaign.`);
  const missing = provinces.filter((x) => !x.id).map((x) => x.name);
  if (missing.length) fail('LOCATION_MISSING', `Chưa có location_id của TikTok cho: ${missing.join(', ')}. Tra bằng search_locations, người dùng xác nhận rồi điền post-ads.json. Không chọn cả nước thay thế.`);
  const want = pa.audience.byPillar[c.pillar] ?? pa.audience.default;
  if (p[an.age] !== want.age || p[an.gender] !== want.gender) fail('NAMING', `Camp pillar ${c.pillar} phải ghi ${want.gender} và ${want.age} trong tên ad group{rule:audience} (nhận ${p[an.gender]}, ${p[an.age]}).`);
  if (!Object.values(pa.formats).includes(p[an.format])) fail('NAMING', `Format "${p[an.format]}" không dùng được (chỉ ${Object.values(pa.formats).join(', ')}).`);
  return {
    format: p[an.format],
    params: { ...pa.adgroupParams, ...c.opt, location_ids: provinces.map((x) => x.id), age_groups: [...pa.ages[want.age]], gender: pa.genders[want.gender] },
  };
}

/** Total limit: số nguyên, không dưới mức tối thiểu. */
function limitOk(pa, v) {
  if (!Number.isSafeInteger(v) || v < pa.totalLimit.min) fail('INVALID_AMOUNT', `Total limit phải là số nguyên từ ${formatVnd(pa.totalLimit.min)}.`);
}

function dailyOk(pa, v) {
  const { base, max } = pa.budgetSuggestion;
  if (!Number.isSafeInteger(v) || v < base || v > max) fail('BUDGET_RANGE', `Ngân sách ngày ${formatVnd(v)} ngoài khoảng ${formatVnd(base)} đến ${formatVnd(max)}{rule:daily_budget}.`);
}

/** /adgroup/budget/update/ : đúng một ad group, trong khoảng ngân sách ngày. */
export function checkAdgroupBudget(params, { config, target }) {
  onlyFields(params, ['budget'], '/adgroup/budget/update/');
  const b = params.budget;
  if (!Array.isArray(b) || b.length !== 1 || !same(Object.keys(b[0] ?? {}).sort(), ['adgroup_id', 'budget'])) fail('INVALID_PARAMS', 'budget phải là mảng đúng một { adgroup_id, budget }.');
  dailyOk(ruleOf(config), b[0].budget);
  if (target && target.budget_mode !== 'BUDGET_MODE_DAY' && target.budget_mode !== 'BUDGET_MODE_DYNAMIC_DAILY_BUDGET') fail('BUDGET_MODE', `Ad group ${target.id} không dùng ngân sách ngày (${target.budget_mode ?? 'không rõ'}).`);
  if (target && target.campaign_cbo !== false) fail('BUDGET_MODE', `Campaign của ad group ${target.id} đặt ngân sách ở campaign hoặc không rõ: không đổi ngân sách ad group.`);
  return b[0].adgroup_id;
}

/** /campaign/update/ : đúng một việc, đổi tên hoặc đổi Total limit. */
export function checkCampaignUpdate(params, { config, target }) {
  onlyFields(params, ['campaign_id', 'campaign_name', 'budget'], '/campaign/update/');
  const rename = params.campaign_name !== undefined;
  if (rename === (params.budget !== undefined)) fail('INVALID_PARAMS', 'Mỗi thao tác chỉ đổi một trong hai: tên hoặc Total limit.');
  if (rename) {
    const shape = config.nameShape;
    assertTrackInScope(config, params.campaign_name, 'Tên mới');
    const now = nameParts(params.campaign_name, shape);
    if (now.some((p) => !/^[A-Za-z0-9]+$/.test(p)) || !shape.months.includes(now[shape.month]) || !/^20\d{2}$/.test(now[shape.year])) fail('NAMING', `Tên mới sai quy ước: ${JSON.stringify(params.campaign_name)}.`);
    const old = nameParts(target?.campaign_name, shape);
    if (old && old[shape.objective] !== now[shape.objective]) fail('NAMING', 'Tên mới không được đổi loại campaign.');
  } else {
    needCreate(config, { create: false });
    const pa = ruleOf(config);
    limitOk(pa, params.budget);
    if (target && (target.budget_mode !== 'BUDGET_MODE_TOTAL' || target.campaign_cbo !== false)) fail('BUDGET_MODE', `Campaign ${target.id} không dùng Total limit với ngân sách ở ad group: không đổi được qua API, đặt tay trên TikTok Ads Manager.`);
  }
  return params.campaign_id;
}

/** /campaign/create/ */
export function checkCampaignCreate(params, { config }) {
  needCreate(config);
  onlyFields(params, ['campaign_name', 'objective_type', 'budget_mode', 'budget', 'operation_status', 'request_id'], '/campaign/create/');
  const pa = ruleOf(config);
  if (typeof params.campaign_name !== 'string' || params.campaign_name.length > 512) fail('NAMING', 'Tên campaign dài quá 512 ký tự hoặc sai kiểu.');
  const { spec } = campaignSpec(config, params.campaign_name);
  if (params.objective_type !== spec.objectiveType) fail('FORBIDDEN_FIELD', `objective_type phải là ${spec.objectiveType}.`);
  if (params.budget_mode === 'BUDGET_MODE_TOTAL') limitOk(pa, params.budget);
  else if (params.budget_mode !== 'BUDGET_MODE_INFINITE' || params.budget !== undefined) fail('BUDGET_MODE', 'Campaign mới chỉ dùng BUDGET_MODE_TOTAL kèm budget, hoặc BUDGET_MODE_INFINITE không kèm budget.');
  if (params.operation_status !== config.createStatus) fail('FORBIDDEN_FIELD', `operation_status khi tạo phải là ${config.createStatus}.`);
  if (!/^[1-9]\d{0,18}$/.test(params.request_id ?? '')) fail('INVALID_PARAMS', 'request_id phải là số nguyên dạng chuỗi.');
}

/** /adgroup/create/ : campaign cha lấy từ target đã đọc (hoặc vừa tạo trong plan). */
export function checkAdgroupCreate(params, { config, target, allowRefs }) {
  needCreate(config);
  const path = '/adgroup/create/';
  if (!idOk(params.campaign_id, allowRefs)) fail('INVALID_PARAMS', 'campaign_id không hợp lệ.');
  if (!target || String(target.campaign_id) !== params.campaign_id) fail('TARGET_UNKNOWN', `POST ${path}: chưa xác minh được campaign cha.`);
  if (target.campaign_cbo !== false) fail('BUDGET_MODE', `Campaign ${params.campaign_id} đặt ngân sách ở campaign hoặc không rõ: không thêm ad group.`);
  const want = adgroupSpec(config, target.campaign_name, params.adgroup_name).params;
  const objective = campaignSpec(config, target.campaign_name).spec.objectiveType;
  if (target.objective_type !== objective) fail('OUT_OF_SCOPE', `Campaign ${params.campaign_id} có mục tiêu ${target.objective_type ?? 'không rõ'}, khác ${objective} theo tên.`);
  const own = ['campaign_id', 'adgroup_name', 'budget_mode', 'budget', 'schedule_type', 'schedule_start_time', 'schedule_end_time', 'operation_status', 'request_id'];
  onlyFields(params, [...own, ...Object.keys(want)], path);
  for (const [k, v] of Object.entries(want)) if (!same(params[k], v)) fail('FORBIDDEN_FIELD', `${k} phải đúng theo rule: ${JSON.stringify(v)}.`);
  if (params.budget_mode !== 'BUDGET_MODE_DAY') fail('BUDGET_MODE', 'Ad group phải dùng ngân sách ngày.');
  dailyOk(config.postAds, params.budget);
  if (!UTC.test(params.schedule_start_time ?? '')) fail('INVALID_PARAMS', 'schedule_start_time phải có dạng YYYY-MM-DD HH:MM:SS (UTC).');
  if (params.schedule_type === 'SCHEDULE_START_END') {
    if (!UTC.test(params.schedule_end_time ?? '') || params.schedule_end_time <= params.schedule_start_time) fail('INVALID_PARAMS', 'schedule_end_time phải sau schedule_start_time.');
  } else if (params.schedule_type !== 'SCHEDULE_FROM_NOW' || params.schedule_end_time !== undefined) fail('INVALID_PARAMS', 'schedule_type chỉ là SCHEDULE_FROM_NOW, hoặc SCHEDULE_START_END kèm giờ dừng.');
  if (params.operation_status !== config.createStatus) fail('FORBIDDEN_FIELD', `operation_status khi tạo phải là ${config.createStatus}.`);
  if (!/^[1-9]\d{0,18}$/.test(params.request_id ?? '')) fail('INVALID_PARAMS', 'request_id phải là số nguyên dạng chuỗi.');
}

/** /ad/create/ : một ad, tên = ID bài, ad group chưa có ad nào. */
export function checkAdCreate(params, { config, target, allowRefs }) {
  needCreate(config);
  const path = '/ad/create/';
  onlyFields(params, ['adgroup_id', 'creatives'], path);
  if (!idOk(params.adgroup_id, allowRefs)) fail('INVALID_PARAMS', 'adgroup_id không hợp lệ.');
  if (!target || String(target.adgroup_id) !== params.adgroup_id) fail('TARGET_UNKNOWN', `POST ${path}: chưa xác minh được ad group.`);
  if (target.ad_count !== 0) fail('ADGROUP_HAS_AD', `Ad group ${params.adgroup_id} đã có ad hoặc chưa đếm được: mỗi ad group chỉ một ad.`);
  if (!Array.isArray(params.creatives) || params.creatives.length !== 1) fail('INVALID_PARAMS', 'creatives phải có đúng một ad.');
  const c = params.creatives[0];
  onlyFields(c, ['ad_name', 'ad_format', 'identity_type', 'identity_id', 'identity_authorized_bc_id', 'tiktok_item_id', 'operation_status'], path);
  if (!ID.test(c.tiktok_item_id ?? '') || c.ad_name !== c.tiktok_item_id) fail('NAMING', 'Tên ad phải đúng bằng ID bài TikTok.');
  if (c.ad_format !== 'SINGLE_VIDEO') fail('FORBIDDEN_FIELD', 'ad_format chỉ là SINGLE_VIDEO.');
  if (!AD_IDENTITIES.includes(c.identity_type)) fail('FORBIDDEN_FIELD', `identity_type ${c.identity_type} không dùng cho bài có sẵn.`);
  const ref = typeof c.identity_id === 'string' && c.identity_id.startsWith('$ref:');
  if (typeof c.identity_id !== 'string' || !c.identity_id || (ref && !(allowRefs === true && REF.test(c.identity_id) && c.identity_type === 'AUTH_CODE'))) fail('INVALID_PARAMS', 'identity_id không hợp lệ.');
  if ((c.identity_type === 'BC_AUTH_TT') !== (typeof c.identity_authorized_bc_id === 'string' && c.identity_authorized_bc_id !== '')) fail('INVALID_PARAMS', 'identity_authorized_bc_id bắt buộc với BC_AUTH_TT và chỉ dùng cho loại này.');
  if (c.operation_status !== config.createStatus) fail('FORBIDDEN_FIELD', `operation_status khi tạo phải là ${config.createStatus}.`);
}

/** /tt_video/authorize/ : chỉ nhập mã. Không hiện mã trong thông báo. */
export function checkAuthorize(params, { config, target }) {
  needCreate(config, { create: false });
  onlyFields(params, ['auth_code'], '/tt_video/authorize/');
  if (typeof params.auth_code !== 'string' || params.auth_code.length < 8 || params.auth_code.length > 1000 || /\s/.test(params.auth_code)) fail('INVALID_PARAMS', 'Ad code không hợp lệ.');
  if (!target || !ID.test(target.item_id ?? '')) fail('TARGET_UNKNOWN', 'Nhập ad code phải kèm ID bài để đối chiếu.');
}
