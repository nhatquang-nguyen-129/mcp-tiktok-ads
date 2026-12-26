# 01 — Cài đặt phía TikTok

## App và token

1. TikTok for Business Developers → tạo app riêng cho MCP. Không dùng chung app và token của ETL: token ETL dùng chung cả công ty.
2. Giai đoạn chỉ đọc, xin quyền đọc: thông tin tài khoản quảng cáo, campaign / ad group / ad, báo cáo, và **Read identity** (Creative management → TikTok posts management). Chưa xin quyền ghi.
3. Ủy quyền app cho đúng **một** tài khoản quảng cáo cần dùng, lấy access token.
4. Dán token và advertiser ID thẳng vào Secret Manager ([tài liệu 03](03-trien-khai.md)).

Sau khi thêm quyền cho app phải ủy quyền lại thì token mới có quyền đó.

## Kiểm tra

Sau khi deploy, gọi tool `check`: thử từng quyền đọc, kiểm tra tiền tệ VND và múi giờ UTC+7. Tool không biết được app có quyền ghi hay không, phải xem trên trang app.
