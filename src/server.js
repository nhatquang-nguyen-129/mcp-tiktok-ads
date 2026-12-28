// Điểm vào khi chạy trên Cloud Run: đọc bí mật từ Secret Manager → dựng kho Firestore → mở cổng.
import { installConsoleRedaction, redact } from './redact.js';
import { loadSecrets, buildConfig, checkEnvironment } from './config.js';
import { firestoreDatabase } from './deployment.js';
import { createClient } from './tiktok.js';
import { createGoogleLogin } from './auth/google.js';
import { createApp } from './app.js';
import { createBudgetLookup, createSheetsIO } from './budget.js';

installConsoleRedaction();

async function main() {
  checkEnvironment(); // trước khi đọc secret: thiếu biến hoặc tên service không khớp bộ biến thì dừng ngay
  const secrets = await loadSecrets();
  const cfg = buildConfig(secrets);
  const { createFirestoreStore } = await import('./store/firestore.js');
  const store = await createFirestoreStore({ projectId: cfg.deployment.project, databaseId: firestoreDatabase(cfg.deployment) });
  const client = createClient(cfg);
  // File ngân sách: cần cả ID sheet (Secret Manager) và budget-sheet.json; thiếu một trong hai thì tính năng tắt.
  // allow_write: false => chỉ xin quyền đọc sheet, không có hàm ghi.
  const sheets = cfg.budgetSheetId && cfg.budgetSheet ? createSheetsIO(cfg.budgetSheetId, { allowWrite: cfg.allowWrite }) : null;
  const budget = sheets ? createBudgetLookup({ config: cfg.budgetSheet, fetchTab: sheets.read, client }) : null;
  const app = createApp({ cfg, store, client, budget, sheets, google: await createGoogleLogin(cfg) });
  const port = Number(process.env.PORT || 8080);
  app.listen(port, () => console.log(`mcp-tiktok-ads ${cfg.policyVersion} đang chạy ở cổng ${port}, ${cfg.label} (${cfg.environment})`));
}

main().catch((e) => {
  console.error(`Không khởi động được: ${redact(e.message)}`);
  process.exit(1);
});
