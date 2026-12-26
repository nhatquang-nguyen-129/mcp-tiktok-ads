# Quy tắc TikTok Ads — KidsPlaza

**Trạng thái: chưa chốt.** Tài khoản đang ở chế độ chỉ đọc. Không lấy quy tắc của Facebook áp cho TikTok.

| File | Nội dung | Trạng thái |
|---|---|---|
| `naming.json` | Thứ tự 10 thành phần trong tên campaign | Tạm, theo cách ETL đang đọc |
| `budget-sheet.json` | Cách tìm dòng ngân sách TikTok trong sheet | Tạm, chưa thử với sheet thật |
| `account.json` | Chế độ đọc / ghi, track agent được làm | Chỉ đọc |

## Tên campaign

`objective|budget_group|region|category_level_1|year|month|optimization|track|pillar|group`

## Cần người dùng chốt trước khi mở ghi

1. Mục tiêu và `optimization` nào được dùng, ứng với mục tiêu nào trên TikTok.
2. Tên ad group và tên ad.
3. Ngân sách đặt ở campaign hay ad group, theo ngày hay trọn đời, trần và bước tăng.
4. Identity nào được dùng cho track nào; xử lý khi ủy quyền Spark Ads sắp hết hạn.
5. Campaign Smart+: agent được sửa những gì.
6. Track nào agent được làm (`tracks` trong `account.json`).
