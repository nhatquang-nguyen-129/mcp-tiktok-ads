# Quy tắc TikTok Ads — KidsPlaza

**Trạng thái: chưa chốt hết.** Quy trình và thông số set camp `Reach`, `Video` ở `post-ads.md` (người dùng chốt 2026-12-28). Tài khoản đang ở chế độ chỉ đọc. Quy tắc nào lấy tạm theo Facebook thì ghi rõ là tạm; ngoài ra không lấy quy tắc Facebook áp cho TikTok.

| File | Nội dung | Trạng thái |
|---|---|---|
| `naming.json` | Thứ tự 10 thành phần trong tên campaign | Đã đối chiếu với một camp thật |
| `budget.md`, `budget-sheet.json` | Tìm dòng ngân sách TikTok, trần, phân bổ, điều chuyển | Tạm theo Facebook, chưa thử với sheet thật |
| `post-ads.md`, `post-ads.json` | Quy trình và thông số set camp từ bài, gồm Spark Ads | `Video` đã chốt phần lớn; `Reach` chưa có thông số; câu hỏi còn lại ở cuối file |
| `account.json` | Chế độ đọc / ghi, quyền tạo, track agent được làm | Chỉ đọc |

## Tên campaign

`objective|budget_group|region|category_level_1|year|month|optimization|track|pillar|group`

## Cần người dùng chốt trước khi mở ghi

1. Các câu hỏi ở cuối `post-ads.md`.
2. Identity nào được dùng cho track nào.
3. Campaign Smart+: agent được sửa những gì.
4. Track nào agent được làm (`tracks` trong `account.json`).
5. Các quy tắc tạm B2 đến B5 trong `budget.md`: giữ hay đổi cho TikTok.

## Quy tắc Facebook có thể tương đồng, chưa đưa vào

Cần người dùng quyết định vì con số là của Facebook:

- Tự động chạy "tối ưu chi tiêu" hằng ngày. Hiện chỉ chạy khi người dùng hỏi (`optimize_spend`).
- Campaign store location (`StoreSet`) chỉ tạo tay.
