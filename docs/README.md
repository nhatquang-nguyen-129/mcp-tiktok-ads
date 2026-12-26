# Tài liệu mcp-tiktok-ads

| Tài liệu | Nội dung |
|---|---|
| [01 — Cài đặt phía TikTok](01-cai-dat.md) | App, quyền, token, advertiser ID |
| [02 — Kiến trúc](02-kien-truc.md) | Các lớp, luồng plan → duyệt → apply, guard, khác biệt với bản Facebook |
| [03 — Triển khai](03-trien-khai.md) | Tên tài nguyên, secret, biến môi trường, deploy, nối với Claude |
| [Quy tắc KidsPlaza](../rules/kids/marketing/README.md) | Quy tắc TikTok, hiện chưa chốt |

1. **Bí mật chỉ đi qua Secret Manager.** Không dán token hay advertiser ID vào chat, terminal hay repo.
2. **Mọi thay đổi đi theo plan → người bấm "Publish" trên trang duyệt.** Claude không tự duyệt được.
3. Có gì bất thường: mở `/halt` và bật dừng khẩn cấp. Nút này chặn plan mới, **không** tắt quảng cáo đang chạy.
