# 01 — Cài đặt phía TikTok

## App và token

1. TikTok for Business Developers → tạo app riêng cho MCP. Không dùng chung app và token của ETL: token ETL dùng chung cả công ty.
2. Xin luôn quyền **đọc và ghi** cho campaign / ad group / ad, để sau này mở ghi không phải xin duyệt và ủy quyền lại. Thêm quyền đọc: thông tin tài khoản quảng cáo, báo cáo, và **Read identity** (Creative management → TikTok posts management). Team dùng Spark Ads bằng ad code nhiều nên xin cả quyền **ủy quyền bài TikTok bằng mã** (đọc và ghi). Không xin quyền ngoài các mục này. Tên các quyền ghi trên trang app chưa đối chiếu.
   Có quyền ghi trên TikTok không có nghĩa là server được ghi: `allow_write: false` trong `account.json` vẫn khoá mọi lệnh ghi cho tới khi người dùng mở.
3. Redirect URL của app: `http://localhost:8080`, chỉ dùng lúc ủy quyền.

## Lấy token (người dùng làm tay)

1. Mở link ủy quyền trên trang app (*Advertiser authorization URL*), chọn đúng **một** tài khoản quảng cáo. Trình duyệt chuyển về `localhost:8080` và báo không mở được trang: bình thường, mã nằm trên thanh địa chỉ.
2. Đổi mã lấy access token giống cách đã làm với app ETL. Mã dùng một lần, hết hạn sau khoảng 1 giờ.
3. Dán token và advertiser ID vào Secret Manager trên Console ([tài liệu 03](03-trien-khai.md), bước 4).

Sau khi thêm quyền cho app phải ủy quyền lại thì token mới có quyền đó.

## Kiểm tra

Sau khi deploy, gọi tool `check`: thử từng quyền đọc, kiểm tra tiền tệ VND và múi giờ UTC+7. Tool không biết được app có quyền ghi hay không, phải xem trên trang app.
