// Lớp chặn trong code. Mọi lệnh ghi lên TikTok đều phải đi qua assertWriteAllowed().
export { GuardError, HaltError } from './errors.js';
export { parseVnd, formatVnd } from './money.js';
export { campaignTrack, assertTrackInScope } from './scope.js';
export { assertWriteAllowed, WRITE_ENDPOINTS, STATUSES, statusEndpoint } from './rules.js';
