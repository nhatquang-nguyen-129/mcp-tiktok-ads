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
import { attachBudgets, budgetMarkdown } from '../budget.js';
import { buildSetStatusPlan, savePlan } from '../core/plans.js';
import { applyPlan } from '../core/apply.js';
import { planMarkdown } from '../core/render.js';
import { startOfDayVN, formatTimeVN } from '../format.js';

const READ_ONLY_TEXT = 'Tài khoản đang ở chế độ CHỈ ĐỌC: không có tool thay đổi nào. Người dùng muốn thay đổi thì nói rõ là phải làm tay trên TikTok Ads Manager.';
const writeText = (cfg) => `Quy trình bắt buộc cho MỌI thay đổi:
1. Đọc quy tắc bằng get_rules, rồi gọi plan_* (không ghi gì lên TikTok). Trình bày bảng: đối tượng, trường, cũ → mới, cảnh báo.
2. Đưa link duyệt cho người dùng (mỗi plan một link, hết hạn sau ${cfg.planTtlMinutes} phút). Chỉ NGƯỜI duyệt được, trên trang duyệt; bấm "Publish" là server chạy ngay.
3. Khi người dùng quay lại, gọi get_plan để báo kết quả thật. Chỉ gọi apply_plan khi người dùng yêu cầu chạy lại plan đã duyệt mà chưa chạy được.
4. Dừng giữa chừng thì liệt kê cái đã làm và chưa làm, không tự lập lại.
Nếu guard từ chối: báo lý do, đề xuất phương án hợp lệ, không tìm cách lách.
Nếu server báo ĐÃ DỪNG KHẨN CẤP: dừng mọi việc và báo người dùng.`;

/** Hướng dẫn gửi cho Claude khi kết nối: nêu luôn ngữ cảnh cố định của service. */
export function instructions(cfg) {
  return [
    `Server này chỉ phục vụ đúng một tài khoản TikTok Ads: ${cfg.label} (${cfg.accountLabel}), môi trường ${cfg.environment}. Ngữ cảnh do lúc triển khai cố định, không đổi được qua chat.`,
    'Tiền VND (1 đơn vị API = 1 ₫), giờ Việt Nam. Không có số liệu thì nói không có, không tự đoán.',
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
const LOCAL = { readOnlyHint: true, openWorldHint: false };
const ID = z.string().regex(/^\d+$/);

export function createMcpServer({ store, client, cfg, budget = null }) {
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
      description: 'Đọc một bài TikTok dưới một identity: nội dung, định dạng, còn dùng làm Spark Ads được không. Chưa biết identity_id thì gọi list_identities.',
      inputSchema: { post: z.string().describe('Link đầy đủ tiktok.com/@…/video/<số> hoặc ID bài'), identity_id: z.string().min(1) },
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

  // Chế độ chỉ đọc: không đăng ký tool thay đổi nào. Guard vẫn chặn độc lập với việc này.
  if (cfg.allowWrite !== true) return server;

  async function assertNotHalted() {
    const h = await store.getHalt();
    if (h?.on) throw new HaltError(`ĐÃ DỪNG KHẨN CẤP (bật bởi ${h.by ?? '?'} lúc ${formatTimeVN(h.at)}). Không lập plan, không apply. Chỉ con người tắt được trên trang /halt.`);
  }

  registerTool(
    'plan_set_status',
    {
      title: 'Lập plan bật/tắt',
      description: 'Lập plan bật (ENABLE) hoặc tắt (DISABLE) campaign / ad group / ad. Chỉ campaign MANUAL, chưa hỗ trợ Smart+. Không ghi gì lên TikTok, trả bảng và link duyệt.',
      inputSchema: { level: z.enum(['campaign', 'adgroup', 'ad']), status: z.enum(['ENABLE', 'DISABLE']), ids: z.array(ID).min(1).max(50) },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ level, status, ids }, extra) => {
      await assertNotHalted();
      const plan = await attachBudgets(await buildSetStatusPlan(client, cfg, level, status, ids), budget);
      return planMarkdown(await savePlan(store, cfg, plan, { requestedBy: emailOf(extra) }), cfg);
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
      const r = await applyPlan(store, client, cfg, plan_id, { by: emailOf(extra) });
      const done = r.done.map((d) => `- ✓ #${d.n} ${d.what}`).join('\n');
      if (r.ok) return `Hoàn tất ${r.done.length}/${r.total} thao tác.\n${done}`;
      return `⚠️ DỪNG ở thao tác #${r.failedAt}/${r.total}: ${r.error}\n${done ? `Đã làm:\n${done}` : 'Chưa thao tác nào được thực hiện.'}\nCác thao tác còn lại KHÔNG được thực hiện. Không tự lập lại; hỏi người dùng.`;
    }
  );

  return server;
}
