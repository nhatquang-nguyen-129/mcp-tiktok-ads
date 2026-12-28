# Quy tắc TikTok Ads — KidsPlaza

**Trạng thái: chưa chốt hết.** Quy trình và thông số set camp `Reach`, `Video` ở `post-ads.md` (người dùng chốt 2026-12-28). Tài khoản đang ở chế độ chỉ đọc. Quy tắc nào lấy tạm theo Facebook thì ghi rõ là tạm; ngoài ra không lấy quy tắc Facebook áp cho TikTok.

| File | Nội dung | Trạng thái |
|---|---|---|
| `naming.json` | Thứ tự 10 thành phần trong tên campaign | Đã đối chiếu với một camp thật |
| `budget.md`, `budget-sheet.json` | Tìm dòng ngân sách TikTok, trần, phân bổ, điều chuyển | Tạm theo Facebook, chưa thử với sheet thật |
| `post-ads.md` | Quy trình set camp từ bài, gồm Spark Ads | Đã chốt phần lớn cho `Reach`, `Video`; còn 2 câu hỏi ở cuối file |
| `account.json` | Chế độ đọc / ghi, track agent được làm | Chỉ đọc |

## Tên campaign

`objective|budget_group|region|category_level_1|year|month|optimization|track|pillar|group`

## Cần người dùng chốt trước khi mở ghi

1. Hai câu hỏi ở cuối `post-ads.md`, và quy tắc ad code P10.
2. Identity nào được dùng cho track nào.
3. Campaign Smart+: agent được sửa những gì.
4. Track nào agent được làm (`tracks` trong `account.json`).
5. Các quy tắc tạm B2 đến B5 trong `budget.md`: giữ hay đổi cho TikTok.

## Quy tắc Facebook có thể tương đồng, chưa đưa vào

Cần người dùng quyết định vì con số là của Facebook:

- Lệnh "tối ưu chi tiêu" hằng ngày.
- Campaign store location (`StoreSet`) chỉ tạo tay.
