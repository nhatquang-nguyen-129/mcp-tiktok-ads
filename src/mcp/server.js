// Tool MCP cho Claude (docs/02-kien-truc.md mục 4).
// KHÔNG có tool nào để: duyệt plan, bật/tắt kill switch, đọc/đổi bí mật, đổi rule, chọn tài khoản khác.

import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { GuardError, HaltError } from '../guard/index.js';
import { redact } from '../redact.js';
import { resolveRuleText } from '../agent-config.js';
import { report } from '../report.js';
import { check } from '../check.js';
import { listCampaigns, listIdentities, readPost, getRules } from '../core/readers.js';
import { attachBudgets, budgetMarkdown, readTaxonomy } from '../budget.js';
import {
  parseMonthArg,
  budgetOverview,
  budgetReportMarkdown,
  suggestAllocation,
  allocationMarkdown,
  suggestTransfers,
  transfersMarkdown,
  buildBudgetAllocationPlan,
  buildBudgetTransferPlan,
  buildBudgetAdditionalPlan,
} from '../core/budgetsheet.js';
import { mergePlans, loadPlansToCombine, cancelMerged } from '../core/combine.js';
import { buildSetStatusPlan, savePlan } from '../core/plans.js';
import { applyPlan } from '../core/apply.js';
import { planMarkdown } from '../core/render.js';
import { startOfDayVN, formatTimeVN } from '../format.js';

const ANSWER_TEXT = `Câu hỏi thì trả lời ngay trong chat bằng tool chỉ đọc, đủ số liệu (được dùng bảng):
- ngân sách, đã chi, còn lại: read_budget (một campaign), report_budget (cả tháng);
- campaign, hiệu quả: list_campaigns, report; bài viết: read_post;
- gợi ý phân bổ, điều chuyển ngân sách: suggest_budget_allocation, suggest_budget_transfers.
Tool không trả được điều người dùng hỏi thì nói rõ thiếu gì.
Mọi việc làm bằng tool của server này, dùng được trọn vẹn trên điện thoại: KHÔNG dùng trình duyệt hay connector khác để đọc bài hoặc lấy ID; tool không đọc được thì hỏi người dùng trong chat.`;
const READ_ONLY_TEXT = 'Tài khoản đang ở chế độ CHỈ ĐỌC: không có tool thay đổi nào. Người dùng muốn thay đổi thì nói rõ là phải làm tay trên TikTok Ads Manager hoặc trên file ngân sách.';
const writeText = (cfg) => `Plan chỉ dùng để DUYỆT một thay đổi người dùng muốn làm: không lập plan, không đưa link duyệt chỉ để xem số liệu. Có gợi ý thì trình bày trong chat, người dùng đồng ý mới lập plan.
Quy trình bắt buộc cho MỌI thay đổi:
1. Đọc quy tắc bằng get_rules, rồi gọi plan_* (chưa ghi gì). Trả lời NGẮN 1–3 dòng: plan làm gì, kèm mọi cảnh báo ⚠️. Không dựng bảng, không chép chi tiết: trang duyệt đã có.
2. Một lần đề xuất = MỘT link duyệt. Cần nhiều plan_* thì gộp bằng plan_combine và chỉ đưa link của plan gộp. Link hết hạn sau ${cfg.planTtlMinutes} phút.
   Đặt link ở CUỐI CÙNG câu trả lời, riêng một dòng, chép nguyên dòng "👉 LINK DUYỆT …" plan trả về; không nhắc link ở chỗ khác, sau đó không viết thêm gì.
   Chỉ NGƯỜI duyệt được, trên trang duyệt; bấm "Publish" là server chạy ngay, không cần gọi apply_plan.
3. Khi người dùng quay lại, gọi get_plan để báo kết quả thật. Chỉ gọi apply_plan khi người dùng yêu cầu chạy lại plan đã duyệt mà chưa chạy được.
4. Dừng giữa chừng thì liệt kê cái đã làm và chưa làm, không tự lập lại.
Nếu guard từ chối: báo lý do, đề xuất phương án hợp lệ, không tìm cách lách.
Nếu server báo ĐÃ DỪNG KHẨN CẤP: dừng mọi việc và báo người dùng.`;

/** Hướng dẫn gửi cho Claude khi kết nối: nêu luôn ngữ cảnh cố định của service. */
export function instructions(cfg) {
  return [
    `Server này chỉ phục vụ đúng một tài khoản TikTok Ads: ${cfg.label} (${cfg.accountLabel}), môi trường ${cfg.environment}. Ngữ cảnh do lúc triển khai cố định, không đổi được qua chat.`,
    'Tiền VND (1 đơn vị API = 1 ₫), giờ Việt Nam. Không có số liệu thì nói không có, không tự đoán.',
    ANSWER_TEXT,
    cfg.allowWrite ? writeText(cfg) : READ_ONLY_TEXT,
    cfg.agent?.instructions,
  ]
    .filter(Boolean)
    .join('\n');
}

/** Nhãn môi trường đầu mọi kết quả tool khi không phải prod. */
export function envBanner(cfg) {
  return cfg.environment === 'prod' ? '' : `**[${cfg.environment.toUpperCase()}]** Môi trường thử (${cfg.accountLabel}), không phải tài khoản thật.\n\n`;
}

const emailOf = (extra) => extra?.authInfo?.extra?.email ?? null;
const READ = { readOnlyHint: true, openWorldHint: true };
const PLAN = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const LOCAL = { readOnlyHint: true, openWorldHint: false };
const ID = z.string().regex(/^\d+$/);
const MONTH = z.string().regex(/^\d{4}-\d{1,2}$/).optional().describe('Tháng YYYY-MM; bỏ trống = tháng hiện tại (giờ VN)');
const ROW = z.number().int().min(2).describe('Số dòng trong tab');
const VND = z.number().int().positive();
const ROW_AMOUNTS = z.array(z.object({ row: ROW, amount: VND })).min(1).max(200);
const SHEET_SCOPE = 'Chỉ dòng của nền tảng và nhóm ngân sách service quản lý, không bao giờ đụng nền tảng khác.';

export function createMcpServer({ store, client, cfg, budget = null, sheets = null }) {
  const banner = envBanner(cfg);
  const refs = cfg.agent?.refs ?? {};
  const run = (fn) => async (args, extra) => {
    try {
      return { content: [{ type: 'text', text: banner + redact(resolveRuleText(await fn(args ?? {}, extra), refs)) }] };
    } catch (e) {
      const prefix = e instanceof HaltError ? '⛔ ' : e instanceof GuardError ? `⛔ GUARD [${e.code}]: ` : 'Lỗi: ';
      return { content: [{ type: 'text', text: banner + redact(resolveRuleText(prefix + (e?.message ?? String(e)), refs)) }], isError: true };
    }
  };
  const server = new McpServer({ name: 'mcp-tiktok-ads', version: cfg.policyVersion.split('+')[0] }, { instructions: instructions(cfg) });
  // Mô tả chung của tool nằm trong code; phần riêng của business nối thêm từ agent.json tools.
  const registerTool = (name, def, handler) => {
    const extra = cfg.agent?.tools?.[name];
    return server.registerTool(name, extra ? { ...def, description: `${def.description} ${extra}` } : def, run(handler));
  };

  registerTool(
    'get_rules',
    {
      title: 'Đọc quy tắc',
      description: 'Đọc quy tắc của business. Không có topic: trả README và danh sách chủ đề.',
      inputSchema: { topic: z.string().optional() },
      annotations: LOCAL,
    },
    async ({ topic }) => getRules(cfg.rules, topic)
  );

  registerTool('get_status', { title: 'Trạng thái server', description: 'Chế độ đọc / ghi, dừng khẩn cấp, số plan đã apply hôm nay, phiên bản bộ rule.', annotations: LOCAL }, async () => {
    const h = await store.getHalt();
    return [
      `Ngữ cảnh: ${cfg.label} (${cfg.environment}) · bộ rule: ${cfg.policyVersion}`,
      `Chế độ: ${cfg.allowWrite ? 'được ghi qua plan → duyệt' : 'CHỈ ĐỌC'}`,
      `Dừng khẩn cấp: ${h?.on ? `**ĐANG BẬT** (bởi ${h.by ?? '?'} lúc ${formatTimeVN(h.at)}${h.reason ? `, lý do: ${h.reason}` : ''})` : 'tắt'}`,
      `Plan đã apply hôm nay: ${await store.countApplyStartsSince(startOfDayVN())}/${cfg.maxAppliesPerDay}`,
    ].join('\n');
  });

  registerTool('check', { title: 'Kiểm tra kết nối và quyền', description: 'Thử từng quyền đọc của token TikTok, kiểm tra tiền tệ và múi giờ tài khoản.', annotations: READ }, async () => (await check(client, cfg)).text);

  registerTool(
    'report',
    {
      title: 'Báo cáo hiệu quả',
      description: 'Chi tiêu, hiển thị, tiếp cận, tần suất, CTR, CPM, kết quả theo campaign / ad group / ad.',
      inputSchema: {
        level: z.enum(['campaign', 'adgroup', 'ad']).optional().describe('Mặc định campaign'),
        days: z.number().int().min(1).max(90).optional().describe('Số ngày gần nhất, không gồm hôm nay (mặc định 7)'),
        since: z.string().optional().describe('YYYY-MM-DD, đi cùng until'),
        until: z.string().optional().describe('YYYY-MM-DD'),
        name_contains: z.string().optional().describe('Lọc theo tên đối tượng hoặc tên campaign'),
      },
      annotations: READ,
    },
    async ({ name_contains, ...a }) => report(client, { ...a, nameContains: name_contains })
  );

  registerTool(
    'list_campaigns',
    {
      title: 'Liệt kê campaign',
      description: 'Liệt kê campaign của tài khoản, kèm track đọc từ tên và loại (MANUAL hay Smart+).',
      inputSchema: {
        status: z.enum(['ENABLE', 'DISABLE', 'ALL']).optional().describe('Mặc định ENABLE (đang bật)'),
        name_contains: z.string().optional(),
        track: z.string().optional().describe('Thành phần track trong tên campaign'),
      },
      annotations: READ,
    },
    async (a) => listCampaigns(client, cfg, { status: a.status, nameContains: a.name_contains, track: a.track })
  );

  registerTool(
    'list_identities',
    {
      title: 'Tìm identity (tài khoản TikTok đăng bài)',
      description: 'Liệt kê identity dùng được trên tài khoản quảng cáo. Dùng để lấy identity_id cho read_post.',
      inputSchema: { name_contains: z.string().optional().describe('Một phần tên hiển thị') },
      annotations: READ,
    },
    async ({ name_contains }) => listIdentities(client, { nameContains: name_contains })
  );

  registerTool(
    'read_post',
    {
      title: 'Đọc bài TikTok',
      description: 'Đọc một bài TikTok dưới một identity: nội dung, định dạng, còn dùng làm Spark Ads được không. Chưa biết identity_id thì gọi list_identities. Không đọc được thì hỏi người dùng trong chat, không mở trình duyệt.',
      inputSchema: { post: z.string().describe('Link bài (tiktok.com/@…/video/<số>), link chia sẻ từ app (vt.tiktok.com/…) hoặc ID bài'), identity_id: z.string().min(1) },
      annotations: READ,
    },
    async ({ post, identity_id }) => readPost(client, post, identity_id)
  );

  registerTool(
    'read_budget',
    {
      title: 'Đọc dòng ngân sách của campaign',
      description: 'Tìm dòng ngân sách của một campaign trong file ngân sách (khớp theo tên campaign): tổng, đã chi trong tháng của mọi campaign cùng dòng, còn lại.',
      inputSchema: { campaign_name: z.string().min(1).max(512).describe('Tên campaign đầy đủ') },
      annotations: READ,
    },
    async ({ campaign_name }) => {
      if (!budget) throw new Error('Chưa cấu hình file ngân sách (thiếu secret ID sheet hoặc budget-sheet.json).');
      return budgetMarkdown(await budget(campaign_name));
    }
  );

  // ---------- ngân sách trong sheet (mục manage của budget-sheet.json) ----------
  const read = (tab) => {
    if (!sheets) throw new Error('Chưa cấu hình file ngân sách (thiếu secret ID sheet hoặc budget-sheet.json).');
    return sheets.read(tab);
  };

  registerTool(
    'report_budget',
    {
      title: 'Báo cáo ngân sách theo sheet',
      description: `Ngân sách của tháng: trần, đã phân bổ, chưa phân bổ; từng dòng tổng, đã chi trên TikTok, còn lại, dự kiến cuối tháng theo tốc độ chi gần đây. Chỉ đọc. ${SHEET_SCOPE}`,
      inputSchema: { month: MONTH, filter: z.string().max(100).optional().describe('Lọc dòng theo chữ trong nhãn, ví dụ tên ngành hay vùng') },
      annotations: READ,
    },
    async ({ month, filter }) => budgetReportMarkdown(cfg, await budgetOverview({ read, client, cfg, ym: parseMonthArg(month) }), { filter })
  );

  registerTool(
    'suggest_budget_allocation',
    {
      title: 'Gợi ý phân bổ ngân sách đầu tháng',
      description: `Gợi ý số initial cho các dòng còn trống theo mức đã phân bổ của tháng gần nhất: chi không lệch nhiều thì giữ mức, chi thấp thì hạ. Không chia hết trần, phần còn lại để dư. Dòng mới thì người dùng tự nhập. Chỉ đọc. ${SHEET_SCOPE}`,
      inputSchema: {
        month: MONTH,
        reserve_pct: z.number().int().min(0).max(90).optional().describe('Chỉ khi người dùng nêu: % phần chưa phân bổ cần để dư'),
        all_tracks: z.boolean().optional().describe('true chỉ khi người dùng yêu cầu gợi ý cả hạng mục ngoài nhóm mặc định của rule'),
        use_spend: z.boolean().optional().describe('false khi người dùng muốn giữ nguyên mức tháng trước, không xét chi thực tế'),
      },
      annotations: READ,
    },
    async ({ month, reserve_pct, all_tracks, use_spend }) =>
      allocationMarkdown(cfg, await suggestAllocation({ read, client, cfg, ym: parseMonthArg(month), reservePct: reserve_pct, useSpend: use_spend ?? true, allTracks: all_tracks ?? false }))
  );

  registerTool(
    'suggest_budget_transfers',
    {
      title: 'Gợi ý điều chuyển ngân sách trong tháng',
      description: `Gợi ý chuyển tiền giữa các dòng: dòng dự kiến thiếu nhận từ dòng dự kiến dư (ưu tiên dòng không còn campaign bật) hoặc từ phần trần chưa phân bổ. Chỉ đọc. ${SHEET_SCOPE}`,
      inputSchema: { month: MONTH },
      annotations: READ,
    },
    async ({ month }) => {
      const ov = await budgetOverview({ read, client, cfg, ym: parseMonthArg(month) });
      return transfersMarkdown(cfg, ov, suggestTransfers(cfg, ov));
    }
  );

  registerTool(
    'read_taxonomy',
    {
      title: 'Tra bảng phân loại sản phẩm',
      description: 'Tra bảng phân loại sản phẩm trong file ngân sách theo tên sản phẩm, mã hay pillar. Chỉ đọc.',
      inputSchema: { query: z.string().max(100).optional().describe('Bỏ trống = số nhóm theo ngành') },
      annotations: READ,
    },
    async ({ query }) => readTaxonomy(read, cfg.budgetSheet, { query })
  );

  // Chế độ chỉ đọc: không đăng ký tool thay đổi nào. Guard vẫn chặn độc lập với việc này.
  if (cfg.allowWrite !== true) return server;

  async function assertNotHalted() {
    const h = await store.getHalt();
    if (h?.on) throw new HaltError(`ĐÃ DỪNG KHẨN CẤP (bật bởi ${h.by ?? '?'} lúc ${formatTimeVN(h.at)}). Không lập plan, không apply. Chỉ con người tắt được trên trang /halt.`);
  }

  const saveAndShow = async (plan, extra) => planMarkdown(await savePlan(store, cfg, plan, { requestedBy: emailOf(extra) }), cfg);

  registerTool(
    'plan_set_status',
    {
      title: 'Lập plan bật/tắt',
      description: 'Lập plan bật (ENABLE) hoặc tắt (DISABLE) campaign / ad group / ad. Chỉ campaign MANUAL, chưa hỗ trợ Smart+. Không ghi gì lên TikTok, trả tóm tắt và link duyệt.',
      inputSchema: { level: z.enum(['campaign', 'adgroup', 'ad']), status: z.enum(['ENABLE', 'DISABLE']), ids: z.array(ID).min(1).max(50) },
      annotations: PLAN,
    },
    async ({ level, status, ids }, extra) => {
      await assertNotHalted();
      return saveAndShow(await attachBudgets(await buildSetStatusPlan(client, cfg, level, status, ids), budget), extra);
    }
  );

  registerTool(
    'plan_budget_allocation',
    {
      title: 'Lập plan phân bổ ngân sách đầu tháng',
      description: `Lập plan ghi initial vào các dòng còn trống của tháng này hoặc tháng sau, tổng không vượt trần initial. Lúc chạy server đọc lại sheet, ô nào đổi thì dừng. ${SHEET_SCOPE}`,
      inputSchema: { month: MONTH, items: ROW_AMOUNTS },
      annotations: PLAN,
    },
    async ({ month, items }, extra) => {
      await assertNotHalted();
      return saveAndShow(await buildBudgetAllocationPlan({ read, cfg, month, items }), extra);
    }
  );

  registerTool(
    'plan_budget_transfer',
    {
      title: 'Lập plan điều chuyển ngân sách',
      description: `Lập plan điều chuyển giữa các dòng (cột adjusted): trừ dòng nguồn, cộng dòng đích; bỏ from_row = lấy từ phần trần initial chưa phân bổ. Dòng nguồn không xuống dưới số đã chi. ${SHEET_SCOPE}`,
      inputSchema: { month: MONTH, transfers: z.array(z.object({ from_row: ROW.optional(), to_row: ROW, amount: VND })).min(1).max(100) },
      annotations: PLAN,
    },
    async ({ month, transfers }, extra) => {
      await assertNotHalted();
      return saveAndShow(await buildBudgetTransferPlan({ read, client, cfg, month, transfers }), extra);
    }
  );

  registerTool(
    'plan_budget_additional',
    {
      title: 'Lập plan chia khoản ngân sách xin thêm',
      description: `Lập plan cộng thêm vào cột additional (khoản xin thêm ngoài trần initial), tổng không vượt trần additional. amount là số cộng thêm. ${SHEET_SCOPE}`,
      inputSchema: { month: MONTH, items: ROW_AMOUNTS },
      annotations: PLAN,
    },
    async ({ month, items }, extra) => {
      await assertNotHalted();
      return saveAndShow(await buildBudgetAdditionalPlan({ read, cfg, month, items }), extra);
    }
  );

  registerTool(
    'plan_combine',
    {
      title: 'Gộp các plan của cùng một đề xuất thành một link',
      description:
        'Đề xuất có nhiều loại thay đổi (ví dụ điều chuyển ngân sách và tắt campaign): lập từng plan_* trước, không đưa link của chúng, rồi gọi tool này và chỉ đưa link của plan gộp. ' +
        'Plan cũ bị huỷ. Sheet ghi trước, rồi TikTok theo thứ tự plan_ids. Hai plan mâu thuẫn thì từ chối. Chỉ gộp plan đang chờ duyệt.',
      inputSchema: { plan_ids: z.array(z.string()).min(2).max(20) },
      annotations: PLAN,
    },
    async ({ plan_ids }, extra) => {
      await assertNotHalted();
      const parts = await loadPlansToCombine(store, cfg, plan_ids);
      const rec = await savePlan(store, cfg, mergePlans(cfg, parts), { requestedBy: emailOf(extra) });
      await cancelMerged(store, rec.merged_from, rec.plan_id);
      return planMarkdown(rec, cfg);
    }
  );

  registerTool('get_plan', { title: 'Xem plan', description: 'Xem bảng, trạng thái, người duyệt và kết quả của một plan.', inputSchema: { plan_id: z.string() }, annotations: LOCAL }, async ({ plan_id }) => {
    const rec = await store.getPlan(plan_id);
    if (!rec) throw new Error(`Không có plan ${plan_id}.`);
    return planMarkdown(rec, cfg);
  });

  registerTool(
    'apply_plan',
    {
      title: 'Chạy lại plan đã được người duyệt',
      description: 'Chạy lại một plan ĐÃ DUYỆT mà chưa chạy được. Thường không cần: bấm "Publish" trên trang duyệt là server đã chạy. Chỉ gọi khi người dùng yêu cầu chạy lại.',
      inputSchema: { plan_id: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ plan_id }, extra) => {
      const r = await applyPlan(store, client, cfg, plan_id, { by: emailOf(extra), sheets });
      const done = r.done.map((d) => `- ✓ #${d.n} ${d.what}`).join('\n');
      if (r.ok) return `Hoàn tất ${r.done.length}/${r.total} thao tác.\n${done}${r.verify ? `\n⚠️ ${r.verify.join(' ')}` : ''}`;
      return `⚠️ DỪNG ở thao tác #${r.failedAt}/${r.total}: ${r.error}\n${done ? `Đã làm:\n${done}` : 'Chưa thao tác nào được thực hiện.'}\nCác thao tác còn lại KHÔNG được thực hiện. Không tự lập lại; hỏi người dùng.`;
    }
  );

  return server;
}
