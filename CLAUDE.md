# mcp-tiktok-ads — quy tắc cho Claude

MCP server nội bộ trên Google Cloud Run để Claude vận hành TikTok Ads qua custom connector. **An toàn hơn tiện lợi.** Khi nghi ngờ: dừng và hỏi.

Kiến trúc và tech stack đồng bộ với `mcp-facebook-ads`. Trong repo này Claude Code chỉ phát triển code và quy tắc, không vận hành TikTok.

## Trạng thái

Giai đoạn 1, **chỉ đọc** (`allow_write: false`). Bản 1.0.0 đã deploy với tên cũ `marketing` · `main`; từ 1.1.0 là `mkt` · `general`.

- [ ] Tạo tài nguyên tên mới `mkt` · `general` (docs/03) rồi xoá tài nguyên tên cũ. Người dùng làm.
- [ ] Chạy `check`, đối chiếu `report` với TikTok Ads Manager, xác minh danh sách ở docs/02 mục 6.
- [ ] Người dùng chốt quy tắc TikTok (`rules/kids/mkt/README.md`), gồm các quy tắc tạm ở `budget.md` và P10, P23, P27 ở `post-ads.md`; thông số camp `Reach`.
- [ ] Điền `location_id` 12 tỉnh vào `post-ads.json` (`search_locations`, người dùng đối chiếu).
- [ ] Thử lệnh ghi lần đầu trên campaign thật: chưa endpoint ghi nào được kiểm chứng (docs/02 mục 6).
- [ ] Đối chiếu `naming.json` và `budget-sheet.json` với tên campaign và sheet thật.
- [ ] Nhánh Smart+ cho lệnh ghi: hầu hết ad đang chạy là Smart+.

Xong việc nào thì xoá dòng đó.

## Quy tắc

- **Bí mật chỉ qua Secret Manager.** Claude không đọc, in, hỏi, nhờ dán hay tự tạo token, advertiser ID, ID sheet.
- **Chỉ `src/tiktok.js` gọi TikTok API.** Không gọi trực tiếp bằng curl, script hay `node -e`.
- Đặt tên (người dùng chốt 2027-01-02): `DEPARTMENT` viết tắt (`mkt`), `ACCOUNT` theo mục đích của tài khoản (`general`), đồng bộ với `mcp-facebook-ads`. Secret ID sheet ngân sách dùng chung hai bản.
- Không tự đổi `allow_write`, `allow_activate`, `allow_create`, `create_status`, `tracks`: người dùng quyết định.
- **Code generic, phần riêng của business chỉ nằm trong `rules/{COMPANY}/{DEPARTMENT}/`** hoặc biến môi trường. Không thêm tool nhận company, account hay advertiser làm tham số.
- Không lấy quy tắc Facebook áp cho TikTok khi người dùng chưa chốt. Quy tắc tương đồng người dùng cho mang sang thì ghi rõ là **tạm** (`budget.md` B2 đến B5, `post-ads.md` P23, P27).
- Agent: câu hỏi trả lời trong chat, plan chỉ để duyệt thay đổi; một đề xuất = một link, đặt ở dòng cuối. **Không bao giờ chuyển tiền giữa các nền tảng.**
- Sửa `src/guard/` thì phải có test và nêu rõ trong báo cáo để người dùng review. Không khớp quy tắc cho phép thì từ chối.
- Không thêm tool để duyệt plan, bật/tắt dừng khẩn cấp hay đọc bí mật. `/approve`, `/halt` chỉ dành cho người.
- Tiền VND, không có số lẻ: 1 đơn vị API = 1 ₫, không nhân/chia 100. Giờ Việt Nam.
- Hành vi của TikTok API chưa thử thật thì ghi rõ là chưa kiểm chứng. Kinh nghiệm đã kiểm chứng nằm ở `CLAUDE.md` mục 8 của repo ETL TikTok.

## Lệnh

```
npm install
npm test        # không gọi TikTok hay Google
npm run demo    # trang duyệt với dữ liệu giả ở http://localhost:8787
```

## Git, versioning & commit

### Branch

- Mỗi major version có một branch phát triển `branch_{X}x`. Không commit thẳng lên `main`. Branch phát triển hiện tại: `branch_1x`.
- `main` = production; chỉ nhận code đã ổn định từ `branch_{X}x`.

### Push

- Push lên `branch_{X}x` tương ứng. Không push thẳng `main`, không force push.
- Trước khi push: `npm test` phải đạt, và không có token, `.env`, `plans/`, `logs/` trong commit.

### Versioning `X.Y.Z` (bắt đầu từ `1.0.0`)

| Phần | Tăng khi | Ví dụ | Reset |
|---|---|---|---|
| `X` (major) | Thay đổi **lớn về kiến trúc**: đổi quy trình plan/apply, đổi cơ chế guard, đổi cấu trúc file plan | `1.4.2 → 2.0.0` | `Y = 0`, `Z = 0`, mở branch mới `branch_{X}x` |
| `Y` (minor) | Thay đổi **vừa về tính năng**: thêm tool, thêm nhóm quy tắc | `1.4.2 → 1.5.0` | `Z = 0` |
| `Z` (hotfix) | **Bản vá (hotfix)**: sửa lỗi nhỏ, không đổi tính năng | `1.4.2 → 1.4.3` | – |

- Bản phát hành chỉ tăng `Z` (`Z + 1`) gọi là **bản vá (hotfix)**.
- `Y` và `Z` tối đa 9 (Artifact Registry xếp tag theo chữ). Sau `x.9.z` thì lên major tiếp theo.
- Nguồn version duy nhất: `version` trong `package.json`; `_IMAGE` trong `cloudbuild.yaml` phải khớp (có test).
- Khi phát hành lên `main`: cập nhật `package.json` và gắn git tag `vX.Y.Z`.

### Commit message

- **Đúng một câu tiếng Anh hoàn chỉnh**, **bắt đầu bằng động từ ở thì quá khứ** (Added, Updated, Fixed, Refactored, Removed, Renamed, Moved…).
- **Không dùng bất kỳ dấu câu nào**: không dấu phẩy, chấm, chấm phẩy, hai chấm, gạch nối, ngoặc, không có dấu chấm cuối câu. Không dùng tiền tố kiểu `feat:` / `fix:`.
- Nối các ý bằng từ nối như `and`, `with`, `for`, `to`, `in`, `from`.
- Không viết tên file có dấu chấm (vd. `policy.json`) — mô tả bằng chữ (vd. `policy config`).
- Một commit = một thay đổi có ý nghĩa; nếu câu cần quá nhiều `and` thì tách commit.
- **Không thêm bất kỳ dòng trailer nào** (kể cả `Co-Authored-By` ghi credit Claude) — message chỉ gồm đúng một câu.

Ví dụ đúng:

```
Added read only tools for TikTok reports and campaigns
Updated naming rules with English month codes for campaign names
```

Ví dụ sai:

```
feat: add guard scope              # tiền tố + không phải thì quá khứ
Added guard scope, naming rules    # dấu phẩy
Fixed bug.                         # dấu chấm + không đủ ý
```
