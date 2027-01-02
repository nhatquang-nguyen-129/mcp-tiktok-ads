# 02 — Kiến trúc

Node.js ≥ 20, Express, MCP SDK, Zod, Firestore, Secret Manager, Cloud Run: giống `mcp-facebook-ads`.

## 1. Các lớp

| Thư mục | Việc |
|---|---|
| `src/server.js`, `src/app.js` | Khởi động, ghép OAuth, `/mcp`, trang duyệt |
| `src/config.js`, `src/deployment.js`, `src/rules-config.js` | Ngữ cảnh, bí mật, rule. Sai hay thiếu thì từ chối khởi động |
| `src/tiktok.js` | Nơi duy nhất gọi TikTok API |
| `src/guard/` | Allowlist cho mọi lệnh ghi, mặc định từ chối |
| `src/core/` | Lập plan, apply, đọc dữ liệu, trình bày |
| `src/mcp/server.js` | Tool cho Claude |
| `src/web/pages.js` | `/approve`, `/halt` cho người |
| `src/store/` | Firestore (chạy thật), bộ nhớ (test) |
| `rules/` | Phần riêng của business. `src/` không gắn cứng tên business nào |

## 2. Hai lớp khoá của chế độ chỉ đọc

`allow_write: false` trong `account.json` (mặc định) thì:

1. Tool `plan_*`, `get_plan`, `apply_plan` không được đăng ký, Claude không thấy.
2. Guard từ chối mọi lệnh ghi lên TikTok và mọi ô sheet, kể cả khi có code khác gọi tới. Kết nối Google Sheets chỉ xin quyền đọc.

## 3. Plan → duyệt → apply

1. `plan_*` chỉ đọc TikTok, chạy guard, lưu bản ghi kèm mã băm SHA-256 vào Firestore.
2. Người đăng nhập Google mở `/approve/{plan_id}`, bấm **Publish**. Link hết hạn sau 5 phút.
3. Server kiểm tra: dừng khẩn cấp, giới hạn/ngày, mã băm, tài khoản, ngữ cảnh, phiên bản rule.
4. Đọc lại sheet và từng đối tượng từ TikTok, chạy lại guard. Một thao tác không đạt thì không ghi, không gửi gì.
5. Ghi sheet trước (một lệnh), lỗi thì dừng. Sau đó gửi TikTok tuần tự, dừng ở lỗi đầu tiên; sheet đã ghi thì giữ nguyên. Mọi bước ghi vào audit log.

**Một đề xuất = một link.** Nhiều loại thay đổi thì `plan_combine` gộp các plan đang chờ duyệt thành một plan mới, plan cũ bị huỷ. Kết quả plan trả cho Claude là bản gọn, link ở dòng cuối; chi tiết nằm trên trang duyệt.

**Tạo mới.** Thao tác sau trỏ tới đối tượng tạo trước bằng `$ref`, server thay bằng ID thật TikTok trả; guard không cho gửi `$ref` lên TikTok. Giá trị gửi phải đúng bằng giá trị suy ra từ `post-ads.json` và tên. Ad code được nhập đầu tiên, rồi server đọc lại xem mã có đúng bài không, sai thì dừng khi chưa tạo gì. Plan dừng giữa chừng sau khi đã tạo ad group thì gắn bài tiếp bằng `plan_post_ads` với `adgroup_id`.

**Đổi ngân sách ngày, Total limit, tên:** số đã đổi so với lúc lập plan thì không gửi; gửi xong server đọc lại, lệch thì dừng.

**Guard của sheet** (`src/guard/sheet.js`): chỉ 3 cột ngân sách, dòng của nền tảng và nhóm được quản lý, tab tháng này hoặc tháng sau, trong trần. Dòng, ô hoặc vị trí cột đổi so với lúc lập plan thì không ghi.

## 4. Tool

| Tool | Chế độ |
|---|---|
| `get_rules`, `get_status`, `check`, `report`, `analyze`, `review_spend`, `optimize_spend`, `search_locations`, `list_campaigns`, `list_identities`, `read_post`, `read_budget`, `report_budget`, `suggest_budget_allocation`, `suggest_budget_transfers`, `read_taxonomy` | Luôn có |
| `plan_set_status`, `plan_set_budget`, `plan_rename_campaign`, `plan_budget_allocation`, `plan_budget_transfer`, `plan_budget_additional`, `plan_combine`, `get_plan`, `apply_plan` | Chỉ khi `allow_write: true` |
| `plan_post_ads`, `plan_total_limit` | Hiện cùng nhóm trên, nhưng chỉ chạy được khi thêm `allow_create: true` |

## 5. Khác bản Facebook

- **Guard:** Meta ghi vào `/{id}`; TikTok có endpoint riêng cho từng việc, ID nằm trong body. Guard kiểm tra endpoint, từng field và ID. Mỗi thao tác đúng một ID.
- **`advertiser_id`:** client tự gắn từ cấu hình, bên gọi không truyền được.
- **Lỗi:** HTTP 200 kèm `code` khác 0 vẫn là lỗi.
- **Loại campaign:** guard chỉ cho ghi campaign có `objective` là `Reach` hoặc `Video` (`agent_objectives` trong `naming.json`).
- **Smart+:** guard chặn mọi campaign không phải `MANUAL`. Nhóm endpoint `/smart_plus/` chưa kiểm chứng.
- **Kết quả:** cấp campaign TikTok trả `result` = 0 nên cộng từ ad group; mục tiêu `REACH` tính theo lượt hiển thị (theo `etl-tiktok-ads`).
- **Dự kiến chi:** chỉ theo tốc độ chi gần đây, không theo ngân sách ngày, vì campaign Smart+ không cộng được từ ad group.
- **Total limit** (vai trò như `spend_cap`): `/campaign/update/` không đổi được loại ngân sách, nên campaign tạo ra không có Total limit thì sau này chỉ đặt tay được.
- **Ngân sách ngày:** guard chặn cứng theo `budget_suggestion` (`base` đến `max`), không có biến môi trường trần riêng.
- **Giờ chạy:** TikTok cần giờ bắt đầu theo UTC. "Chạy ngay" là sau hạn link duyệt 5 phút.
- **Mã khu vực:** app không có quyền tra danh mục, `search_locations` suy từ ad group có sẵn.
- **Chưa có:** camp Reach (chưa có thông số), nhánh Smart+, tự động tối ưu hằng ngày, `plan_create_from_template` (thay bằng `plan_post_ads`).
- **Dừng khẩn cấp:** chưa có nút tắt hàng loạt quảng cáo do AI tạo.

## 6. Chưa kiểm chứng với TikTok thật

- `campaign/get`, `adgroup/get`, `ad/get`, `report/integrated/get`, `advertiser/info` gọi bằng query string. ETL đang gửi JSON body với các endpoint này; `fetch` của Node không gửi được body với GET.
- Metric `reach`, `frequency`, `ctr`, `cpm` và tên đối tượng lấy trong báo cáo: ETL chưa dùng.
- `campaign_automation_type` có trong phản hồi mặc định của `campaign/get`. Thiếu thì guard chặn ghi.
- Các trường của bài ngoài ảnh bìa: nội dung, định dạng, trạng thái, hạn ủy quyền.
- **Mọi endpoint ghi.** Tên field và giá trị lấy từ SDK chính thức và một thư viện mã nguồn mở, chưa gửi thật lần nào.
- `frequency` với mục tiêu `VIDEO_VIEWS`: tài liệu ghi chỉ dùng cho `REACH`.
- `budget_optimize_on` có trong phản hồi mặc định của `campaign/get`. Thiếu thì guard không cho đổi ngân sách hay thêm ad group.
- Total limit: mức tối thiểu 500.000 ₫ và phải bằng ít nhất 105% số đã chi.
- `/tt_video/info/` đọc được mã trước khi nhập không, và giá trị `ad_auth_status` khi đã nhập có đúng là `AUTHORIZED` không.
- Bộ lọc `campaign_ids` của `adgroup/get`, `ad/get` (client lọc lại nên không sai, chỉ có thể chậm); `create_time` là giờ UTC.
- Link rút gọn `vt.tiktok.com` chuyển hướng ra link có ID bài.
- Đọc, ghi sheet ngân sách thật: dòng TikTok, tab `budget_cap`.
- Campaign đã xoá có vắng mặt trong `campaign/get` không (số đã chi của dòng sẽ thiếu, báo cáo có cảnh báo).
- Mã lỗi `40100`: giới hạn tần suất hay token không hợp lệ.

## 7. Lộ trình

1. **Chỉ đọc** (hiện tại): deploy, chạy `check`, đối chiếu số liệu với TikTok Ads Manager.
2. **Thay đổi đơn giản:** bật/tắt, ngân sách, đổi tên: đã viết cho campaign thường, chưa thử thật. Cần quyền ghi và quy tắc đã chốt; Smart+ làm sau.
3. **Tạo campaign từ bài có sẵn**, gồm nhập ad code cho Spark Ads: đã viết cho campaign `Video` thường, chưa thử thật. Còn `Reach` và Smart+.
