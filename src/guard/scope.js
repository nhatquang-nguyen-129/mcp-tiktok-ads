// Phạm vi đối tượng agent được phép ghi, theo objective và track trong tên campaign. Không khớp rõ ràng => từ chối.
// Cấu trúc tên lấy từ naming.json, loại campaign từ naming.json agent_objectives, danh sách track từ account.json; code không gắn cứng business nào.

import { GuardError } from './errors.js';

/** Tách tên campaign theo cấu trúc của business. Sai số thành phần hoặc có thành phần trống => null. */
export function nameParts(name, shape) {
  if (typeof name !== 'string' || !shape) return null;
  const parts = name.split('|');
  return parts.length === shape.segments && parts.every((p) => p.trim() !== '') ? parts : null;
}

export function campaignTrack(name, shape) {
  return nameParts(name, shape)?.[shape.track] ?? null;
}

export function assertTrackInScope({ tracks, nameShape }, name, where) {
  if (!Array.isArray(tracks) || !tracks.length) throw new GuardError('OUT_OF_SCOPE', `${where}: tài khoản chưa khai báo track nào agent được làm (account.json tracks).`);
  const track = campaignTrack(name, nameShape);
  if (track === null) throw new GuardError('OUT_OF_SCOPE', `${where}: tên không đúng quy ước nên không xác định được track (${JSON.stringify(name)}).`);
  const objective = nameParts(name, nameShape)[nameShape.objective];
  const allowed = nameShape.agentObjectives ?? [];
  if (!allowed.includes(objective)) throw new GuardError('OUT_OF_SCOPE', `${where}: loại campaign "${objective}" ngoài phạm vi agent (chỉ ${allowed.join(', ') || 'chưa khai báo loại nào'}).`);
  if (!tracks.includes(track)) throw new GuardError('OUT_OF_SCOPE', `${where}: track "${track}" ngoài phạm vi agent (chỉ ${tracks.join(', ')}).`);
}
