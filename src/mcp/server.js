// Tool MCP cho Claude (docs/02-kien-truc.md mục 4).
// KHÔNG có tool nào để: duyệt plan, bật/tắt kill switch, đọc/đổi bí mật, đổi rule, chọn tài khoản khác.

import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { GuardError, HaltError } from '../guard/index.js';
import { redact } from '../redact.js';
import { resolveRuleText } from '../agent-config.js';
import { report, analyze } from '../report.js';
import { check } from '../check.js';
import { listCampaigns, listIdentities, readPost, searchLocations, getRules } from '../core/readers.js';
import { attachBudgets, budgetMarkdown, budgetCampaignsMarkdown, readTaxonomy } from '../budget.js';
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
import { buildSetStatusPlan, buildSetBudgetPlan, buildRenameCampaignPlan, savePlan } from '../core/plans.js';
import { buildTotalLimitPlan, addTotalLimitsToSheetPlan } from '../core/totallimit.js';
import { buildPostAdsPlan } from '../core/postads.js';
import { reviewCampaignSpend, spendReviewMarkdown } from '../core/spendreview.js';
import { optimizeSpend, optimizeMarkdown } from '../core/optimize.js';
import { applyPlan } from '../core/apply.js';
import { planMarkdown } from '../core/render.js';
import { startOfDayVN, formatTimeVN } from '../format.js';

const ANSWER_TEXT = `Câu hỏi thì trả lời ngay trong chat bằng tool chỉ đọc, đủ số liệu (được dùng bảng):
- ngân sách, đã chi, còn lại: read_budget (một campaign), report_budget (cả tháng);
- campaign, hiệu quả: list_campaigns, report, analyze; bài viết: read_post;
- chi tiêu đều giữa các bài, ngân sách ngày: review_spend (một campaign), optimize_spend (mọi campaign của tháng);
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
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const AUTH_CODE = z.string().min(8).max(1000);
const TRANSFERS = z.array(z.object({ from_row: ROW.optional(), to_row: ROW, amount: VND })).min(1).max(100);
const POST_ITEM = {
  post: z.string().describe('Link bài hoặc ID bài'),
  identity_id: z.string().min(1).optional().describe('Bài của tài khoản đã liên kết (list_identities). Dùng đúng một trong identity_id và auth_code'),
  auth_code: AUTH_CODE.optional().describe('Spark Ads: ad code người dùng gửi, chép nguyên văn. Không nhắc lại mã trong câu trả lời'),
  campaign_name: z.string().max(512).optional().describe('Tên campaign đúng quy ước, ghi tháng bắt đầu chạy'),
  adgroup_name: z.string().max(512).optional(),
  campaign_id: ID.optional().describe('Chỉ khi có nhiều campaign cùng tên và người dùng đã chọn'),
  new_campaign: z.boolean().optional().describe('true chỉ khi người dùng chủ ý tạo thêm campaign cùng tên'),
  daily_budget_vnd: VND.optional().describe('Chỉ khi người dùng nêu số; bỏ trống thì theo rule'),
  end_date: DATE.optional().describe('Ngày dừng người dùng nêu, chạy đến 23:59 ngày đó'),
  no_budget_row_confirmed: z.boolean().optional().describe('true chỉ khi người dùng đã đồng ý rõ ràng SAU câu hỏi không có dòng ngân sách'),
  last_day_confirmed: z.boolean().optional().describe('true chỉ khi người dùng đã đồng ý rõ ràng SAU câu hỏi bài chỉ còn chạy ngày cuối'),
  adgroup_id: ID.optional().describe('Gắn bài vào ad group CÓ SẴN chưa có ad (ví dụ plan trước dừng giữa chừng): chỉ kèm post và identity_id hoặc auth_code'),
};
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
    'analyze',
    {
      title: 'Phân tích hiệu quả',
      description: 'Chỉ ra campaign đắt so với trung vị cùng mục tiêu, campaign chi mà không có kết quả, và đối tượng có tần suất cao. Chỉ đọc.',
      inputSchema: { days: z.number().int().min(1).max(90).optional().describe('Mặc định 7, không gồm hôm nay'), since: DATE.optional(), until: DATE.optional() },
      annotations: READ,
    },
    async (a) => analyze(client, a)
  );

  registerTool(
    'review_spend',
    {
      title: 'Xem chi tiêu các bài của một campaign',
      description: 'So số đã chi trong tháng của từng ad group với mốc của rule và gợi ý ngân sách ngày: chỉ giữ hoặc hạ, không tăng. Chỉ đọc, chưa lập plan.',
      inputSchema: { campaign_id: ID },
      annotations: READ,
    },
    async ({ campaign_id }) => spendReviewMarkdown(cfg, await reviewCampaignSpend(client, cfg, store, campaign_id))
  );

  registerTool(
    'optimize_spend',
    {
      title: 'Tối ưu chi tiêu mọi campaign của tháng',
      description: 'Khi người dùng nói "tối ưu chi tiêu": quét các campaign MANUAL đang chạy của tháng, gợi ý ngân sách ngày để các bài chi gần bằng nhau, cảnh báo bài không tiêu hết và dòng ngân sách dự kiến vượt. Chỉ đọc, chưa lập plan.',
      inputSchema: {
        campaign_id: ID.optional(),
        filters: z.record(z.string(), z.string()).optional().describe(`Lọc theo thành phần tên campaign: ${cfg.naming.parts.join(', ')}`),
      },
      annotations: READ,
    },
    async ({ campaign_id, filters }) => optimizeMarkdown(cfg, await optimizeSpend({ client, cfg, store, sheets, campaignId: campaign_id ?? null, filters: filters ?? {} }))
  );

  registerTool(
    'search_locations',
    {
      title: 'Tra mã khu vực TikTok',
      description: 'Liệt kê location_id đang dùng trong các ad group có sẵn, gom theo mã location trong tên, để điền mã tỉnh vào rule. TikTok không trả tên tỉnh nên người dùng phải đối chiếu. Chỉ đọc.',
      inputSchema: { code: z.string().max(20).optional().describe('Mã location trong tên ad group, ví dụ mã tỉnh') },
      annotations: READ,
    },
    async ({ code }) => searchLocations(client, cfg, { code })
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
      description: 'Đọc một bài TikTok theo identity hoặc theo ad code: nội dung, định dạng, hạn ủy quyền. Bài có ad code: truyền auth_code kèm link để đối chiếu, không nhắc lại mã trong câu trả lời. Chưa biết identity_id thì gọi list_identities. Không đọc được thì hỏi người dùng trong chat, không mở trình duyệt.',
      inputSchema: { post: z.string().optional().describe('Link bài (tiktok.com/@…/video/<số>), link chia sẻ từ app (vt.tiktok.com/…) hoặc ID bài; bắt buộc khi dùng identity_id'), identity_id: z.string().min(1).optional(), auth_code: AUTH_CODE.optional() },
      annotations: READ,
    },
    async ({ post, identity_id, auth_code }) => readPost(client, post, identity_id, { authCode: auth_code })
  );

  registerTool(
    'read_budget',
    {
      title: 'Đọc dòng ngân sách của campaign',
      description: 'Tìm dòng ngân sách của một campaign trong file ngân sách (khớp theo tên campaign): tổng, đã chi trong tháng của mọi campaign cùng dòng, còn lại, kèm Total limit từng campaign.',
      inputSchema: { campaign_name: z.string().min(1).max(512).describe('Tên campaign đầy đủ') },
      annotations: READ,
    },
    async ({ campaign_name }) => {
      if (!budget) throw new Error('Chưa cấu hình file ngân sách (thiếu secret ID sheet hoặc budget-sheet.json).');
      const b = await budget(campaign_name);
      return [budgetMarkdown(b), budgetCampaignsMarkdown(b)].filter(Boolean).join('\n');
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
    'plan_set_budget',
    {
      title: 'Lập plan đổi ngân sách ngày',
      description: 'Lập plan đổi ngân sách ngày của một hoặc nhiều ad group (campaign MANUAL, ngân sách đặt ở ad group) trong một link duyệt. Server chặn mức ngoài khoảng của rule và chặn đổi quá sớm.',
      inputSchema: {
        items: z.array(z.object({ adgroup_id: ID, amount_vnd: VND, allow_within_min_hours: z.boolean().optional().describe('true chỉ khi người dùng yêu cầu rõ đổi sớm đúng ad group này') })).min(1).max(50),
      },
      annotations: PLAN,
    },
    async ({ items }, extra) => {
      await assertNotHalted();
      return saveAndShow(await attachBudgets(await buildSetBudgetPlan(client, cfg, items, { store }), budget), extra);
    }
  );

  registerTool(
    'plan_total_limit',
    {
      title: 'Lập plan cập nhật Total limit',
      description: 'Lập plan đặt lại Total limit của campaign theo ngân sách tổng trong sheet (vai trò như spending limit của Facebook): campaign mới nhất của dòng nhận phần còn lại. Chỉ campaign đã có Total limit. Đổi ngân sách bằng plan_budget_* thì Total limit tự kèm, không cần tool này.',
      inputSchema: { campaign_id: ID.describe('Một campaign bất kỳ của dòng ngân sách') },
      annotations: PLAN,
    },
    async ({ campaign_id }, extra) => {
      await assertNotHalted();
      return saveAndShow(await buildTotalLimitPlan(client, cfg, campaign_id, budget), extra);
    }
  );

  registerTool(
    'plan_rename_campaign',
    {
      title: 'Lập plan đổi tên campaign',
      description: 'Lập plan đổi tên một campaign MANUAL. Tên mới phải đúng quy ước, giữ nguyên loại campaign, trong track được phép.',
      inputSchema: { campaign_id: ID, new_name: z.string().min(1).max(512) },
      annotations: PLAN,
    },
    async ({ campaign_id, new_name }, extra) => {
      await assertNotHalted();
      return saveAndShow(await buildRenameCampaignPlan(client, cfg, campaign_id, new_name), extra);
    }
  );

  registerTool(
    'plan_post_ads',
    {
      title: 'Lập plan chạy quảng cáo từ bài có sẵn',
      description:
        'Lập plan chạy một hoặc nhiều video TikTok có sẵn: campaign trùng tên đã có (kể cả đang tắt) thì thêm ad group và ad vào đó, chưa có thì tạo mới. ' +
        `Tạo ở trạng thái ${cfg.createStatus === 'ENABLE' ? 'BẬT, duyệt xong là chạy' : 'TẮT'}. ` +
        'Trước khi gọi: get_rules, read_post, soạn campaign_name và adgroup_name đúng quy ước, hỏi những gì rule bắt hỏi. Bài Spark Ads thì truyền auth_code, server nhập mã và đối chiếu bài trước khi tạo. ' +
        'Tool tự tìm dòng ngân sách, đặt Total limit, ngân sách ngày và giờ chạy. Tool báo thiếu điều kiện thì hỏi người dùng, không tự xác nhận thay.',
      inputSchema: {
        items: z.array(z.object(POST_ITEM)).min(1).max(20).describe('Mọi bài của cùng một đề xuất: một plan, một link duyệt'),
        budget_change: z
          .object({ month: MONTH, additional: ROW_AMOUNTS.optional(), transfers: TRANSFERS.optional(), allocation: ROW_AMOUNTS.optional() })
          .optional()
          .describe('Chỉ khi cùng đề xuất có đổi ngân sách trong sheet: đúng một trong additional, transfers, allocation (tham số như plan_budget_*). Không lập plan_budget_* riêng'),
      },
      annotations: PLAN,
    },
    async ({ items, budget_change }, extra) => {
      await assertNotHalted();
      const list = items.map((x, i) => {
        const where = items.length > 1 ? `Bài ${i + 1}: ` : '';
        if (x.adgroup_id) {
          const more = Object.keys(x).filter((k) => x[k] !== undefined && !['post', 'identity_id', 'auth_code', 'adgroup_id'].includes(k));
          if (more.length) throw new Error(`${where}gắn bài vào ad group có sẵn thì bỏ ${more.join(', ')}: ad group giữ nguyên cài đặt.`);
        } else if (!x.campaign_name || !x.adgroup_name) throw new Error(`${where}thiếu campaign_name hoặc adgroup_name.`);
        return {
          post: x.post,
          identityId: x.identity_id,
          authCode: x.auth_code,
          campaignName: x.campaign_name,
          adgroupName: x.adgroup_name,
          campaignId: x.campaign_id,
          newCampaign: x.new_campaign,
          dailyBudget: x.daily_budget_vnd,
          endDate: x.end_date,
          noBudgetRowConfirmed: x.no_budget_row_confirmed,
          lastDayConfirmed: x.last_day_confirmed,
          adgroupId: x.adgroup_id,
        };
      });
      let budgetPlan = null;
      if (budget_change) {
        const { month, additional, transfers, allocation } = budget_change;
        if ([additional, transfers, allocation].filter(Boolean).length !== 1) throw new Error('budget_change cần đúng một trong additional, transfers, allocation.');
        if (list.every((x) => x.adgroupId)) throw new Error('budget_change chỉ đi cùng bài tạo ad group mới; chỉ đổi ngân sách thì dùng plan_budget_*.');
        budgetPlan = additional
          ? await buildBudgetAdditionalPlan({ read, cfg, month, items: additional })
          : transfers
            ? await buildBudgetTransferPlan({ read, client, cfg, month, transfers })
            : await buildBudgetAllocationPlan({ read, cfg, month, items: allocation });
      }
      return saveAndShow(await buildPostAdsPlan(client, cfg, list, { lookup: budget, budgetPlan }), extra);
    }
  );

  // Đổi ngân sách trong sheet thì Total limit trên TikTok đổi theo, trong cùng một link duyệt.
  const withLimits = (plan) => addTotalLimitsToSheetPlan(plan, { client, cfg, lookup: budget });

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
      return saveAndShow(await withLimits(await buildBudgetAllocationPlan({ read, cfg, month, items })), extra);
    }
  );

  registerTool(
    'plan_budget_transfer',
    {
      title: 'Lập plan điều chuyển ngân sách',
      description: `Lập plan điều chuyển giữa các dòng (cột adjusted): trừ dòng nguồn, cộng dòng đích; bỏ from_row = lấy từ phần trần initial chưa phân bổ. Dòng nguồn không xuống dưới số đã chi. ${SHEET_SCOPE}`,
      inputSchema: { month: MONTH, transfers: TRANSFERS },
      annotations: PLAN,
    },
    async ({ month, transfers }, extra) => {
      await assertNotHalted();
      return saveAndShow(await withLimits(await buildBudgetTransferPlan({ read, client, cfg, month, transfers })), extra);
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
      return saveAndShow(await withLimits(await buildBudgetAdditionalPlan({ read, cfg, month, items })), extra);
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
