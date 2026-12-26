// Bản demo chạy trên máy để xem trang duyệt / dừng khẩn cấp: npm run demo
// KHÔNG gọi TikTok, Google hay Secret Manager; dữ liệu giả trong bộ nhớ, chỉ nghe ở 127.0.0.1. Không đóng gói vào image.

import { randomBytes } from 'node:crypto';
import { createApp } from '../src/app.js';
import { createMemoryStore } from '../src/store/memory.js';
import { loadLogo } from '../src/config.js';
import { buildSetStatusPlan, savePlan } from '../src/core/plans.js';
import { testConfig, fakeTikTok, CAT } from '../test/helpers.js';

const PORT = Number(process.env.DEMO_PORT || 8787);
const EMAIL = 'demo@localhost';
const base = testConfig();
const cfg = {
  ...base,
  environment: 'test',
  accountLabel: 'Demo trên máy, dữ liệu giả',
  logo: loadLogo(base.rules.dir),
  publicUrl: `http://localhost:${PORT}`,
  allowedEmails: [EMAIL],
  planTtlMinutes: 60,
  signingKey: randomBytes(32).toString('hex'),
};
const store = createMemoryStore();
const { client } = fakeTikTok(cfg);
// Đăng nhập giả: chuyển thẳng về callback với email demo.
const google = {
  authUrl: (state, nonce) => `/oauth/google/callback?state=${encodeURIComponent(state)}&code=${encodeURIComponent(nonce)}`,
  exchange: async (code) => ({ email: EMAIL, emailVerified: true, nonce: code }),
};
const plan = await buildSetStatusPlan(client, cfg, 'campaign', 'DISABLE', ['101']);
plan.budgets = [{ campaign: CAT, found: true, tab: 'm122026', row: 3, initial: 10_000_000, adjusted: 0, additional: 0, total: 10_000_000, spent: 9_500_000, remaining: 500_000, campaigns: [{}], lowPct: 10 }];
const rec = await savePlan(store, cfg, plan, { requestedBy: EMAIL });

createApp({ cfg, store, client, google }).listen(PORT, '127.0.0.1', () => {
  console.log(`Trang duyệt: ${cfg.publicUrl}/approve/${rec.plan_id}\nDừng khẩn cấp: ${cfg.publicUrl}/halt`);
});
