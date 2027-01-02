// post-ads.json: thông số set camp từ bài có sẵn của business. Không có file => không tạo, không đổi ngân sách ngày được.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const own = (o) => Object.entries(o ?? {}).filter(([k]) => !k.startsWith('_'));

/** Hàm thuần: kiểm tra và chuẩn hoá. naming: kết quả parseNaming. */
export function parsePostAds(json, naming) {
  const bad = (m) => {
    throw new Error(`post-ads.json: ${m}`);
  };
  const obj = (v, where) => (v && typeof v === 'object' && !Array.isArray(v) ? v : bad(`${where} phải là object.`));
  const int = (v, where, lo = 1) => (Number.isSafeInteger(v) && v >= lo ? v : bad(`${where} phải là số nguyên từ ${lo}.`));
  const str = (v, where) => (typeof v === 'string' && v.trim() ? v : bad(`${where} phải là chuỗi không rỗng.`));
  const strs = (v, where) => (Array.isArray(v) && v.length && v.every((x) => typeof x === 'string' && x) ? Object.freeze([...v]) : bad(`${where} phải là danh sách chuỗi.`));
  obj(json, 'nội dung');

  const an = obj(json.adgroup_name, 'adgroup_name');
  const segments = int(an.segments, 'adgroup_name.segments');
  const pos = (k) => (int(an[k], `adgroup_name.${k}`, 0) < segments ? an[k] : bad(`adgroup_name.${k} vượt số thành phần.`));
  const adgroupName = Object.freeze({ segments, location: pos('location'), gender: pos('gender'), age: pos('age'), format: pos('format') });

  for (const k of ['region', 'optimization']) if (!naming.parts.includes(k)) bad(`cần naming.json có thành phần ${k}.`);
  const objectives = {};
  for (const [name, o] of own(obj(json.objectives, 'objectives'))) {
    if (!naming.agentObjectives.includes(name)) bad(`objectives.${name} không có trong agent_objectives của naming.json.`);
    const optimizations = {};
    for (const [code, p] of own(obj(o.optimizations, `objectives.${name}.optimizations`))) {
      str(p.optimization_goal, `${name}.${code}.optimization_goal`);
      str(p.billing_event, `${name}.${code}.billing_event`);
      optimizations[code] = Object.freeze({ ...p });
    }
    objectives[name] = Object.freeze({ objectiveType: str(o.objective_type, `objectives.${name}.objective_type`), optimizations: Object.freeze(optimizations) });
  }

  const ages = Object.fromEntries(own(obj(json.ages, 'ages')).map(([k, v]) => [k, strs(v, `ages.${k}`)]));
  const genders = Object.fromEntries(own(obj(json.genders, 'genders')).map(([k, v]) => [k, str(v, `genders.${k}`)]));
  const aud = (a, where) => {
    if (!Object.hasOwn(ages, a?.age)) bad(`${where}.age không có trong ages.`);
    if (!Object.hasOwn(genders, a?.gender)) bad(`${where}.gender không có trong genders.`);
    return Object.freeze({ age: a.age, gender: a.gender });
  };
  const byPillar = own(json.audience?.by_pillar).map(([k, v]) => [k, aud(v, `audience.by_pillar.${k}`)]);
  if (byPillar.length && !naming.parts.includes('pillar')) bad('audience.by_pillar cần naming.json có thành phần pillar.');

  const provinces = {};
  const codes = {};
  const ids = new Set();
  for (const [region, list] of own(obj(json.provinces, 'provinces'))) {
    if (!Array.isArray(list)) bad(`provinces.${region} phải là danh sách.`);
    provinces[region] = Object.freeze(
      list.map((p, i) => {
        const where = `provinces.${region}[${i}]`;
        const id = p.id ?? null;
        if (id !== null && !/^\d+$/.test(String(id))) bad(`${where}.id phải là chuỗi số hoặc null.`);
        if (id !== null && ids.has(String(id))) bad(`${where}.id ${id} bị trùng.`);
        if (id !== null) ids.add(String(id));
        const out = Object.freeze({ name: str(p.name, `${where}.name`), code: str(p.code, `${where}.code`), id: id === null ? null : String(id) });
        if (Object.hasOwn(codes, out.code)) bad(`${where}.code ${out.code} bị trùng.`);
        codes[out.code] = Object.freeze([out]);
        return out;
      })
    );
  }
  const locations = {};
  for (const [code, regions] of own(obj(json.locations, 'locations'))) {
    if (Object.hasOwn(codes, code)) bad(`locations.${code} trùng mã tỉnh.`);
    for (const r of strs(regions, `locations.${code}`)) if (!Object.hasOwn(provinces, r)) bad(`locations.${code}: không có vùng ${r} trong provinces.`);
    locations[code] = Object.freeze(regions.flatMap((r) => provinces[r]));
  }

  const s = obj(json.budget_suggestion, 'budget_suggestion');
  const n = (k, lo) => int(s[k], `budget_suggestion.${k}`, lo);
  const suggestion = {
    base: n('base'),
    max: n('max'),
    round: n('round'),
    catchUpDays: n('catch_up_days'),
    nearGap: n('near_gap', 0),
    maxStepDown: n('max_step_down'),
    minChangeHours: n('min_change_hours', 0),
    shortTarget: n('short_target'),
    shortMaxTotal: n('short_max_total'),
    underDelivery: s.under_delivery ? Object.freeze({ days: int(s.under_delivery.days, 'under_delivery.days'), pct: int(s.under_delivery.pct, 'under_delivery.pct') }) : null,
  };
  if (suggestion.max < suggestion.base) bad('budget_suggestion.max phải ≥ base.');
  if (suggestion.base % suggestion.round || suggestion.max % suggestion.round) bad('base và max phải là bội số của round.');
  const lateStartHour = int(json.late_start_hour, 'late_start_hour', 0);
  if (lateStartHour > 24) bad('late_start_hour tối đa 24.');
  const tl = obj(json.total_limit, 'total_limit');

  return Object.freeze({
    adgroupName,
    objectives: Object.freeze(objectives),
    adgroupParams: Object.freeze(Object.fromEntries(own(obj(json.adgroup_params, 'adgroup_params')))),
    manualAfterCreate: Object.freeze([...(json.manual_after_create ?? [])]),
    formats: Object.freeze(Object.fromEntries(own(obj(json.formats, 'formats')))),
    ages: Object.freeze(ages),
    genders: Object.freeze(genders),
    audience: Object.freeze({ default: aud(json.audience?.default, 'audience.default'), byPillar: Object.freeze(Object.fromEntries(byPillar)) }),
    locations: Object.freeze({ ...codes, ...locations }), // mã vùng và mã tỉnh → danh sách tỉnh
    lateStartHour,
    totalLimit: Object.freeze({ min: int(tl.min, 'total_limit.min'), overSpentPct: int(tl.over_spent_pct, 'total_limit.over_spent_pct', 100) }),
    budgetSuggestion: Object.freeze(suggestion),
  });
}

export function loadPostAds(rulesDir, naming) {
  const file = join(rulesDir, 'post-ads.json');
  return existsSync(file) ? parsePostAds(JSON.parse(readFileSync(file, 'utf8')), naming) : null;
}
