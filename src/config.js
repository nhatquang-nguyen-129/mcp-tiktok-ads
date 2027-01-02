// Cấu hình của MCP server.
// - Ngữ cảnh triển khai (COMPANY, PROJECT, DEPARTMENT, ACCOUNT) đọc từ biến môi trường, giống các repo ETL (src/deployment.js).
// - Bí mật (token TikTok, advertiser ID, ID sheet ngân sách, khoá ký, OAuth client secret) CHỈ đọc từ Google Secret Manager,
//   tên secret ghép từ ngữ cảnh.
// - Rule riêng của business (tên campaign, sheet ngân sách, môi trường prod / test) đọc từ rules/{COMPANY}/{DEPARTMENT}/.
// - Giá trị không bí mật khác (phiên bản API, URL công khai…) đọc từ biến môi trường do deploy đặt.
// Không có file .env. Không bao giờ in/ghi giá trị bí mật: chúng được đăng ký với bộ che (redact).

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerSecret } from './redact.js';
import { loadAccount, loadNaming } from './rules-config.js';
import { loadAgent } from './agent-config.js';
import { loadPostAds } from './postads-config.js';
import { loadBudgetSheet } from './budget.js';
import { readDeployment, checkServiceName, rulePaths, secretName, SECRETS, deploymentLabel } from './deployment.js';

export const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const PATHS = {
  root: ROOT,
  rules: join(ROOT, 'rules'),
};

export const DEFAULT_API_VERSION = 'v1.3';
export const TIMEZONE = 'Asia/Saigon';
export const CURRENCY = 'VND';

/**
 * Đọc bí mật từ Secret Manager theo tên ghép từ ngữ cảnh (deployment.js SECRETS). Luôn lấy version latest, giống các repo ETL.
 * Secret không bắt buộc (BUDGET_SHEET_ID) mà chưa có thì trả '' và tính năng tương ứng tắt.
 * fetchSecret(name) có thể được thay trong test.
 */
export async function loadSecrets({ env = process.env, fetchSecret } = {}) {
  const dep = readDeployment(env);
  if (!fetchSecret) {
    const { SecretManagerServiceClient } = await import('@google-cloud/secret-manager');
    const client = new SecretManagerServiceClient();
    fetchSecret = async (name) => {
      const [res] = await client.accessSecretVersion({ name: `projects/${dep.project}/secrets/${name}/versions/latest` });
      return res.payload?.data ? Buffer.from(res.payload.data).toString('utf8').trim() : '';
    };
  }
  const out = {};
  for (const [key, { required }] of Object.entries(SECRETS)) {
    const name = secretName(dep, key);
    try {
      out[key] = (await fetchSecret(name)) || '';
    } catch (e) {
      // Secret chưa tạo: Secret Manager trả NOT_FOUND (5) nếu được xem cả project, còn service account chỉ có quyền trên từng secret
      // thì nhận PERMISSION_DENIED (7) (Google không cho biết secret có tồn tại hay không). Với secret không bắt buộc, cả hai đều
      // nghĩa là "chưa cấu hình": tắt tính năng tương ứng và ghi cảnh báo, không dừng khởi động.
      const missingOrHidden = [5, 7, 'NOT_FOUND', 'PERMISSION_DENIED'].includes(e.code);
      if (!required && missingOrHidden) {
        console.warn(`Secret không bắt buộc "${name}" chưa có hoặc service account chưa được cấp quyền đọc (${e.code}): tắt tính năng tương ứng.`);
        out[key] = '';
        continue;
      }
      // Không lặp lại nội dung lỗi có thể chứa dữ liệu; chỉ nêu secret nào thiếu.
      throw new Error(`Không đọc được secret "${name}" trong Secret Manager: ${e.code ?? e.message}`);
    }
    if (out[key].length >= 8) registerSecret(out[key]);
  }
  return out;
}

/**
 * Kiểm tra ngữ cảnh trước khi đọc secret: đủ bốn biến, tên service Cloud Run khớp bộ biến. Trả ngữ cảnh.
 * Tách tài khoản (general / test…) bằng chính bộ biến: secret, Firestore database và thư mục rule đều mang tên ACCOUNT,
 * nên service của tài khoản này không đọc nhầm tài nguyên của tài khoản khác.
 */
export function checkEnvironment(env = process.env) {
  const dep = readDeployment(env);
  checkServiceName(dep, env);
  return dep;
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const LOGO_MAX_BYTES = 200 * 1024;

/** Logo của business cho trang duyệt: {rules}/brand/logo.png (PNG vuông, ≤ 200 KB). Không có => null, trang dùng biểu tượng mặc định. */
export function loadLogo(rulesDir) {
  const file = join(rulesDir, 'brand', 'logo.png');
  if (!existsSync(file)) return null;
  const buf = readFileSync(file);
  if (buf.length > LOGO_MAX_BYTES) throw new Error(`brand/logo.png lớn hơn ${LOGO_MAX_BYTES / 1024} KB.`);
  if (!buf.subarray(0, 8).equals(PNG_MAGIC)) throw new Error('brand/logo.png không phải file PNG.');
  return buf;
}

/**
 * Phiên bản bộ rule: version code + băm toàn bộ file trong thư mục rule của service. Đường dẫn băm tính từ gốc rules/
 * (gồm cả {COMPANY}/{DEPARTMENT}), nên hai business có nội dung rule giống hệt nhau vẫn ra phiên bản khác nhau.
 */
export function policyVersion(rulesDir, rulesRoot = PATHS.rules, companyDir = null) {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const h = createHash('sha256');
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else h.update(relative(rulesRoot, p).split(sep).join('/')).update('\0').update(readFileSync(p)).update('\0');
    }
  };
  // File chung của công ty (chỉ file nằm thẳng trong rules/{COMPANY}, không đọc thư mục phòng ban khác).
  if (companyDir && existsSync(companyDir)) {
    for (const name of readdirSync(companyDir).sort()) {
      const p = join(companyDir, name);
      if (statSync(p).isFile()) h.update(relative(rulesRoot, p).split(sep).join('/')).update('\0').update(readFileSync(p)).update('\0');
    }
  }
  walk(rulesDir);
  return `${pkg.version}+${h.digest('hex').slice(0, 12)}`;
}

/**
 * Rule chỉ lấy từ đúng rules/{COMPANY}/{DEPARTMENT} (và accounts/{ACCOUNT}) theo biến môi trường của service.
 * Không có thư mục thì từ chối khởi động: không có rule mặc định, không mượn rule của business hay phòng ban khác.
 */
export function assertRuleDirs(rules, dep) {
  const label = deploymentLabel(dep);
  if (!existsSync(rules.dir) || !statSync(rules.dir).isDirectory()) {
    throw new Error(`Không có thư mục rule rules/${dep.company}/${dep.department} cho ${label}. Từ chối khởi động (không dùng rule của business khác).`);
  }
  if (!existsSync(rules.accountDir) || !statSync(rules.accountDir).isDirectory()) {
    throw new Error(`Không có thư mục rule rules/${dep.company}/${dep.department}/accounts/${dep.account} cho ${label}. Từ chối khởi động.`);
  }
}

const MAX_SESSION_DAYS = 90;
function sessionDays(v) {
  const d = intEnv(v, 30, 'SESSION_TTL_DAYS');
  if (d > MAX_SESSION_DAYS) throw new Error(`SESSION_TTL_DAYS tối đa ${MAX_SESSION_DAYS}.`);
  return d;
}

function intEnv(v, def, name) {
  if (v === undefined || v === '') return def;
  const s = String(v).replace(/\./g, '');
  if (!/^\d+$/.test(s) || Number(s) <= 0) throw new Error(`${name} phải là số nguyên dương.`);
  return Number(s);
}

/**
 * Ghép cấu hình từ bí mật + biến môi trường + rule của tài khoản.
 * `account` truyền vào được (test); mặc định đọc trong rules/{COMPANY}/{DEPARTMENT}/accounts/{ACCOUNT}.
 */
export function buildConfig(secrets, env = process.env, { account } = {}) {
  const deployment = checkEnvironment(env);
  const rules = rulePaths(PATHS.rules, deployment);
  assertRuleDirs(rules, deployment);
  const acct = account ?? loadAccount(rules.accountDir);
  const naming = loadNaming(rules.dir);

  const token = (secrets.TIKTOK_ACCESS_TOKEN || '').trim();
  if (!token) throw new Error('Secret token TikTok trống (con người tự thêm trên Secret Manager).');
  const accountId = (secrets.TIKTOK_ADVERTISER_ID || '').trim();
  if (!/^\d+$/.test(accountId)) throw new Error('Secret advertiser ID trống hoặc không hợp lệ (chỉ chữ số).');
  const signingKey = (secrets.OAUTH_SIGNING_KEY || '').trim();
  if (signingKey.length < 32) throw new Error('Secret khoá ký phiên phải dài ít nhất 32 ký tự.');

  const apiVersion = env.TIKTOK_API_VERSION || DEFAULT_API_VERSION;
  if (!/^v\d+\.\d+$/.test(apiVersion)) throw new Error('TIKTOK_API_VERSION phải có dạng v1.3');
  const publicUrl = (env.PUBLIC_URL || '').replace(/\/+$/, '');
  if (!/^https?:\/\/[^/]+/.test(publicUrl)) throw new Error('PUBLIC_URL phải là URL gốc của service (https://…).');
  const allowedEmails = String(env.ALLOWED_EMAILS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (!allowedEmails.length) throw new Error('ALLOWED_EMAILS trống: không ai đăng nhập được.');

  return Object.freeze({
    token, // KHÔNG log
    accountId,
    deployment,
    label: deploymentLabel(deployment),
    environment: acct.environment, // prod | test, theo account.json
    accountLabel: acct.label,
    allowWrite: acct.allowWrite, // false => chỉ đọc: không đăng ký tool plan_*, guard chặn mọi lệnh ghi
    allowActivate: acct.allowActivate,
    allowCreate: acct.allowCreate,
    createStatus: acct.createStatus,
    tracks: acct.tracks,
    naming,
    rules,
    logo: loadLogo(rules.dir),
    budgetSheet: loadBudgetSheet(rules.dir, naming), // thiếu budget-sheet.json => không đọc file ngân sách
    agent: loadAgent(rules.dir),
    postAds: loadPostAds(rules.dir, naming), // thiếu post-ads.json => không tạo, không đổi ngân sách ngày
    budgetSheetId: (secrets.BUDGET_SHEET_ID || '').trim(), // KHÔNG log
    apiVersion,
    publicUrl,
    allowedEmails,
    planTtlMinutes: intEnv(env.PLAN_TTL_MINUTES, 5, 'PLAN_TTL_MINUTES'),
    maxAppliesPerDay: intEnv(env.MAX_APPLIES_PER_DAY, 20, 'MAX_APPLIES_PER_DAY'),
    sessionTtlDays: sessionDays(env.SESSION_TTL_DAYS),
    policyVersion: policyVersion(rules.dir, PATHS.rules, rules.companyDir),
    googleClientId: env.GOOGLE_OAUTH_CLIENT_ID || '',
    googleClientSecret: (secrets.GOOGLE_OAUTH_CLIENT_SECRET || '').trim(), // KHÔNG log
    signingKey, // KHÔNG log
  });
}

/** Phần cấu hình dùng cho guard (không chứa bí mật). */
export function guardConfig(cfg) {
  return {
    accountId: cfg.accountId,
    allowWrite: cfg.allowWrite === true,
    allowActivate: cfg.allowActivate === true,
    allowCreate: cfg.allowCreate === true,
    createStatus: cfg.createStatus === 'ENABLE' ? 'ENABLE' : 'DISABLE',
    tracks: cfg.tracks,
    nameShape: cfg.naming,
    postAds: cfg.postAds ?? null,
  };
}
