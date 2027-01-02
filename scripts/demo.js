// Bản demo chạy trên máy để xem trang duyệt / dừng khẩn cấp: npm run demo
// KHÔNG gọi TikTok, Google hay Secret Manager; dữ liệu giả trong bộ nhớ, chỉ nghe ở 127.0.0.1. Không đóng gói vào image.

import { randomBytes } from 'node:crypto';
import { createApp } from '../src/app.js';
import { createMemoryStore } from '../src/store/memory.js';
import { loadLogo } from '../src/config.js';
import { buildSetStatusPlan, savePlan } from '../src/core/plans.js';
import { buildBudgetTransferPlan } from '../src/core/budgetsheet.js';
import { mergePlans } from '../src/core/combine.js';
import { buildPostAdsPlan } from '../src/core/postads.js';
import { createBudgetLookup } from '../src/budget.js';
import { planMarkdown } from '../src/core/render.js';
import { testConfig, fakeTikTok, fakeSheets, CAT } from '../test/helpers.js';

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
plan.budgets = [{ campaign: CAT, found: true, tab: 'm122026', row: 2, initial: 10_000_000, adjusted: 0, additional: 0, total: 10_000_000, spent: 9_500_000, remaining: 500_000, campaigns: [{}], lowPct: 10 }];
// Sheet giả là tháng 12/2026: plan sheet lập với đồng hồ cố định, nên bấm Publish ở tháng khác sẽ bị guard từ chối.
const sheets = fakeSheets();
const sheetPlan = await buildBudgetTransferPlan({ read: sheets.read, client, cfg, month: '2026-12', transfers: [{ from_row: 3, to_row: 2, amount: 1_000_000 }], now: Date.parse('2026-12-15T03:00:00Z') });
const rec = await savePlan(store, cfg, mergePlans(cfg, [plan, sheetPlan]), { requestedBy: EMAIL });

// Plan chạy hai bài (một bài Spark Ads bằng ad code) vào campaign mới. Cũng lập với đồng hồ cố định nên chỉ để xem, không bấm Publish được.
const NOW = Date.parse('2026-12-15T03:00:00Z');
sheets.tabs.m122026[5][10] = 20_000_000;
const post = { campaignName: 'Video|KIDS|NAT|Diaper|2026|Dec|6sView|Category|BimTa|BimTa' };
const postPlan = await buildPostAdsPlan(
  client,
  cfg,
  [
    { ...post, post: '7111111111111111111', authCode: 'CODE+video/1=', adgroupName: 'NAT|All|1844|Broad|Video|PRM|Acquisition|Other|Ads' },
    { ...post, post: '7333333333333333333', identityId: 'idn-1', adgroupName: 'NOR|All|1844|Broad|Video|PRM|Acquisition|Other|Ads', endDate: '2026-12-20' },
  ],
  { now: NOW, lookup: createBudgetLookup({ config: cfg.budgetSheet, fetchTab: sheets.read, client }) }
);
const postRec = await savePlan(store, cfg, postPlan, { requestedBy: EMAIL });
if (process.argv.includes('--print')) console.log(planMarkdown(postRec, cfg));

createApp({ cfg, store, client, google, sheets }).listen(PORT, '127.0.0.1', () => {
  console.log(`Trang duyệt: ${cfg.publicUrl}/approve/${rec.plan_id}\nTrang duyệt chạy bài: ${cfg.publicUrl}/approve/${postRec.plan_id}\nDừng khẩn cấp: ${cfg.publicUrl}/halt`);
});
