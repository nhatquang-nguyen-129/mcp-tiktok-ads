# Set camp TikTok từ bài có sẵn

Người dùng chốt 2026-12-28, kèm ảnh một camp Video thật. Tên và ngân sách theo quy ước Facebook, trừ chỗ TikTok giới hạn. Quy trình giống Facebook, khác ở cách lấy bài.

Server chưa có tool tạo camp. Hiện agent làm được bước kiểm tra (P5, P6) và soạn tên, thông số; người dùng tự set trên TikTok Ads Manager.

## Phạm vi và cấu trúc

| Mã | Quy tắc |
|---|---|
| P1 | **Chỉ `Reach` và `Video`.** Loại khác thì từ chối, người dùng tự làm. Guard chặn mọi thay đổi trên campaign loại khác. |
| P2 | Cấu trúc **1 - N - N**: một campaign, nhiều ad group, nhiều ad. Mỗi bài một ad group mới và một ad, như Facebook. Không nhân bản, không thay bài trong ad đang chạy. |
| P3 | **Tên campaign** 10 thành phần: `objective\|budget_group\|region\|category_level_1\|year\|month\|optimization\|track\|pillar\|group`, ví dụ `Video\|KIDS\|NAT\|Other\|2026\|Dec\|6sView\|HeroSKU\|HealthyCare\|…`. |
| P4 | **Tên ad group** 9 thành phần: `location\|gender\|age\|audience\|format\|strategy\|angle\|content\|type`, cùng quy ước với Facebook, ví dụ `NOR\|All\|1844\|Broad\|Video\|PRM\|Acquisition\|Other\|…`. `location` dùng `NAT`, `NOR`, `SOU` hoặc mã tỉnh, không dùng `MB`. `age` ghi theo mốc tuổi thật của TikTok, thường là `1844` (TikTok không có mốc 22). **Tên ad** = ID bài TikTok. |

## Kiểm tra trước khi set

| Mã | Quy tắc |
|---|---|
| P5 | **Ngân sách** bằng `read_budget`. Tổng bằng 0 hoặc đã chi vượt thì cảnh báo, không chặn. Không có dòng ngân sách thì hỏi *"Campaign … không có trong bảng ngân sách, có chắc chắn tạo không?"*, đồng ý rõ ràng mới làm tiếp. |
| P6 | **Camp hiện tại** bằng `list_campaigns` với `status = ALL`: khớp mọi thành phần tên, gồm `year` và `month`, tính cả camp đang tắt. Có 1 camp thì thêm ad group vào đó; chưa có thì tạo mới; từ 2 trở lên thì dừng và hỏi. |
| P7 | Một đề xuất (dù nhiều bài) là một plan, một link duyệt. |

## Hai cách lấy bài

| Mã | Quy tắc |
|---|---|
| P8 | **Bài thường: chọn bằng ID bài**, không cần ad code. Đây là cách trong ảnh mẫu. |
| P9 | **Spark Ads bằng ad code:** người dùng luôn gửi kèm mã, thiếu thì hỏi. |
| P10 | _Claude đề xuất, chờ chốt:_ mã ra bài khác với link thì dừng; nhập mã nằm trong plan và chạy đầu tiên, mã sai hoặc hết hạn thì không tạo camp; mã hết hạn trước khi camp kết thúc thì cảnh báo; không hiện nguyên mã trong câu trả lời, trang duyệt hay nhật ký. |

## Thông số mặc định

| Mã | Mục | Giá trị |
|---|---|---|
| P11 | Budget strategy | **Ad group budget**. Không dùng Campaign budget. |
| P12 | Total limit for all ad groups | Loại `Lifetime`, vai trò như spending limit của Facebook: **giới hạn ngân sách được cấp**. Nhiều camp chung một dòng ngân sách thì xử lý như Facebook: camp đang bật tính theo Total limit, camp đã tắt tính theo số đã chi; camp mới (hoặc camp đang chạy tạo gần nhất) nhận phần còn lại của ngân sách tổng. |
| P13 | Optimization goal | Camp `Video`: **6-second views (Focused view)**, mã `6sView`. |
| P14 | Frequency cap | 5 lần hiển thị trong 7 ngày. |
| P15 | Bid strategy | Maximum results. |
| P16 | Tuổi, giới tính, ngôn ngữ | 18-24, 25-34, 35-44; All; All. **Camp mẹ bầu** (`MeBau`): 18-24, 25-34; Female; tên ghi `Female\|1834`. |
| P17 | Khu vực | Chọn tỉnh có cửa hàng, không chọn cả nước. `NOR` (9): Hà Nội, Hải Phòng, Bắc Ninh, Quảng Ninh, Vĩnh Phúc, Hải Dương, Hưng Yên, Nam Định, Thái Nguyên. `SOU` (3): TP.HCM, Đồng Nai, Bình Dương. `NAT` = cả 12 tỉnh. |
| P18 | Sở thích, Spending power, thiết bị | Không giới hạn. |
| P19 | Placement | Chỉ TikTok. |
| P20 | Allow music sharing | Tắt (theo ảnh mẫu). |

## Ngân sách ngày và lịch chạy

Cách đặt giống Facebook, **khác một điểm: TikTok bắt buộc ngân sách ngày của ad group tối thiểu 200.000 ₫** (Facebook dùng mức chuẩn 100.000 ₫). Vì vậy một video TikTok có thể chi mỗi tháng nhiều hơn Facebook.

| Mã | Quy tắc |
|---|---|
| P21 | Mỗi ad group có ngân sách ngày riêng, **không dưới 200.000 ₫**. Người dùng nêu số thấp hơn thì báo mức tối thiểu, không tự nâng rồi set. |
| P22 | Các video trong cùng camp chi gần bằng nhau trong tháng. Video đầu tháng đặt 200.000 ₫/ngày. Video set sau = 200.000 ₫ + phần kém số đã chi trung bình ÷ 7 ngày, làm tròn lên 50.000 ₫, **tối đa 400.000 ₫/ngày** như Facebook, trừ khi người dùng yêu cầu. |
| P26 | **Bài có ngày dừng** giữ mức Facebook: tổng mỗi bài 1.000.000 đến 1.500.000 ₫, chia theo số ngày chạy, được vượt 400.000 ₫/ngày để đạt 1.000.000 ₫. Vẫn không dưới 200.000 ₫/ngày, nên bài chạy từ 8 ngày trở lên sẽ vượt 1.500.000 ₫: cảnh báo, không chặn. Chỉ còn chạy đúng ngày cuối thì dừng và hỏi. |
| P23 | Không đổi ngân sách một ad group trong 48 giờ kể từ lúc tạo hoặc lần đổi trước, trừ khi người dùng yêu cầu rõ. |
| P24 | Trước khi thêm video, so (đã chi + tổng ngân sách ngày đang bật × số ngày còn lại) với ngân sách tổng. Vượt thì cảnh báo và nêu ngân sách đủ cho bao nhiêu video. Ví dụ một video 200.000 ₫/ngày chạy đủ 31 ngày hết 6.200.000 ₫, đã vượt dòng 5.000.000 ₫. |
| P25 | Set trước 20:00 thì chạy ngay, từ 20:00 thì chạy từ 00:00 hôm sau. Không đặt ngày kết thúc, trừ bài khuyến mại người dùng nêu ngày: dừng 23:59 ngày đó. |

## Cần người dùng chốt

1. Camp `Reach`: mã `optimization` và các thông số khác camp `Video` (người dùng dặn hỏi sau). Chưa có thì agent chưa soạn thông số camp Reach, chỉ kiểm tra và soạn tên.
2. Khi nào dùng Smart+.
