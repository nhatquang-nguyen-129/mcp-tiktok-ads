// Đọc và kiểm tra các file rule dạng máy đọc: account.json (theo tài khoản) và naming.json (theo phòng ban).

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export const ENVIRONMENTS = Object.freeze(['prod', 'test']);

function readJson(dir, name) {
  const file = join(dir, name);
  if (!existsSync(file)) throw new Error(`Không có file rule ${file}.`);
  return JSON.parse(readFileSync(file, 'utf8'));
}

/** account.json. Thiếu allow_write / allow_activate / allow_create => false (chỉ đọc); thiếu tracks => không track nào. Hàm thuần. */
export function parseAccount(json) {
  const bad = (m) => {
    throw new Error(`account.json: ${m}`);
  };
  if (!ENVIRONMENTS.includes(json?.environment)) bad(`environment phải là ${ENVIRONMENTS.join(' hoặc ')}.`);
  if (typeof json.label !== 'string' || !json.label.trim()) bad('label phải là chuỗi không rỗng.');
  const flag = (k) => {
    const v = json[k] ?? false;
    if (typeof v !== 'boolean') bad(`${k} phải là true hoặc false.`);
    return v;
  };
  const createStatus = json.create_status ?? 'DISABLE';
  if (!['ENABLE', 'DISABLE'].includes(createStatus)) bad('create_status phải là ENABLE hoặc DISABLE.');
  if (createStatus === 'ENABLE' && json.allow_activate !== true) bad('create_status ENABLE cần allow_activate: true.');
  const tracks = json.tracks ?? [];
  if (!Array.isArray(tracks) || tracks.some((t) => typeof t !== 'string' || !/^[A-Za-z0-9]+$/.test(t))) bad('tracks phải là danh sách track (chữ và số).');
  return Object.freeze({ environment: json.environment, label: json.label.trim(), allowWrite: flag('allow_write'), allowActivate: flag('allow_activate'), allowCreate: flag('allow_create'), createStatus, tracks: Object.freeze([...new Set(tracks)]) });
}

/** naming.json: thứ tự thành phần trong tên campaign, phải có objective, track, year, month. Thiếu agent_objectives => không loại nào được ghi. Hàm thuần. */
export function parseNaming(json) {
  const bad = (m) => {
    throw new Error(`naming.json: ${m}`);
  };
  const parts = json?.campaign;
  if (!Array.isArray(parts) || parts.length < 2 || parts.some((p) => typeof p !== 'string' || !p) || new Set(parts).size !== parts.length) bad('campaign phải là danh sách tên thành phần, không trùng.');
  for (const k of ['objective', 'track', 'year', 'month']) if (!parts.includes(k)) bad(`campaign thiếu thành phần ${k}.`);
  if (!Array.isArray(json.months) || json.months.length !== 12) bad('months phải có 12 mã tháng.');
  const objectives = json.agent_objectives ?? [];
  if (!Array.isArray(objectives) || objectives.some((o) => typeof o !== 'string' || !o)) bad('agent_objectives phải là danh sách objective.');
  return Object.freeze({ objective: parts.indexOf('objective'), agentObjectives: Object.freeze([...objectives]), parts: Object.freeze([...parts]), segments: parts.length, track: parts.indexOf('track'), year: parts.indexOf('year'), month: parts.indexOf('month'), months: Object.freeze([...json.months]) });
}

export const loadAccount = (accountDir) => parseAccount(readJson(accountDir, 'account.json'));
export const loadNaming = (rulesDir) => parseNaming(readJson(rulesDir, 'naming.json'));
