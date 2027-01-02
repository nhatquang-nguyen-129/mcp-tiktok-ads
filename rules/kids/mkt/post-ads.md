# Set camp TikTok từ bài có sẵn

Người dùng chốt 2026-12-28, kèm ảnh một camp Video thật. Tên và ngân sách theo quy ước Facebook, trừ chỗ TikTok giới hạn. Quy trình giống Facebook, khác ở cách lấy bài.

Thông số máy đọc: `post-ads.json`. Tool `plan_post_ads` làm theo file này, nhưng chỉ có khi mở ghi (`allow_write`, `allow_create` và `tracks` trong `account.json`). Khi còn chỉ đọc, agent kiểm tra (P5, P6) và soạn tên, thông số; người dùng tự set trên TikTok Ads Manager. **Chưa thử tạo thật lần nào.**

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
| P10 | _Claude đề xuất, đã viết trong code, chờ người dùng xác nhận:_ nhập mã chạy đầu tiên trong plan, mã ra bài khác với link hoặc hết hạn thì dừng, không tạo gì; mã hết hạn trước khi bài ngừng chạy thì cảnh báo; không hiện nguyên mã trong câu trả lời, trang duyệt hay nhật ký. |

## Thông số mặc định

| Mã | Mục | Giá trị |
|---|---|---|
| P11 | Budget strategy | **Ad group budget**. Không dùng Campaign budget. |
| P12 | Total limit for all ad groups | Loại `Lifetime`, vai trò như spending limit của Facebook: **giới hạn ngân sách được cấp**. Nhiều camp chung một dòng ngân sách thì xử lý như Facebook: camp đang bật tính theo Total limit, camp đã tắt tính theo số đã chi; camp mới (hoặc camp đang chạy tạo gần nhất) nhận phần còn lại của ngân sách tổng. TikTok chỉ cho server sửa camp đã có Total limit; camp chưa có thì cảnh báo để đặt tay. |
| P13 | Optimization goal | Camp `Video`: **6-second views (Focused view)**, mã `6sView`. |
| P14 | Frequency cap | 5 lần hiển thị trong 7 ngày. Tài liệu API ghi chỉ dùng cho mục tiêu Reach: kiểm lại ở lần tạo camp Video đầu tiên. |
| P15 | Bid strategy | Maximum results. |
| P16 | Tuổi, giới tính, ngôn ngữ | 18-24, 25-34, 35-44; All; All. **Camp mẹ bầu** (`MeBau`): 18-24, 25-34; Female; tên ghi `Female\|1834`. |
| P17 | Khu vực | Chọn tỉnh có cửa hàng, không chọn cả nước. `NOR` (9): Hà Nội, Hải Phòng, Bắc Ninh, Quảng Ninh, Vĩnh Phúc, Hải Dương, Hưng Yên, Nam Định, Thái Nguyên. `SOU` (3): TP.HCM, Đồng Nai, Bình Dương. `NAT` = cả 12 tỉnh. |
| P18 | Sở thích, Spending power, thiết bị | Không giới hạn. |
| P19 | Placement | Chỉ TikTok. |
| P20 | Allow music sharing | Tắt (theo ảnh mẫu). Chưa tìm thấy field API nên server không đặt được: tắt tay. |

## Ngân sách ngày và lịch chạy

Cách đặt giống Facebook, **khác một điểm: TikTok bắt buộc ngân sách ngày của ad group tối thiểu 200.000 ₫** (Facebook dùng mức chuẩn 100.000 ₫). Vì vậy một video TikTok có thể chi mỗi tháng nhiều hơn Facebook.

| Mã | Quy tắc |
|---|---|
| P21 | Mỗi ad group có ngân sách ngày riêng, **không dưới 200.000 ₫**. Người dùng nêu số thấp hơn thì báo mức tối thiểu, không tự nâng rồi set. |
| P22 | Các video trong cùng camp chi gần bằng nhau trong tháng. Mức chuẩn **200.000 ₫/ngày**, video đầu tháng đặt mức này. Video set sau đặt cao hơn để bắt kịp một bài chạy mức chuẩn từ ngày 1: mức nhỏ nhất (bội số 50.000 ₫) mà vẫn kịp trong 7 ngày, **tối đa 400.000 ₫/ngày** vì TikTok tiêu tiền rất nhanh, đặt cao hơn là mất kiểm soát (người dùng chốt 2026-12-29). Server chặn cứng mức ngoài khoảng 200.000 đến 400.000 ₫; muốn cao hơn thì người dùng tự đặt trên TikTok Ads Manager. |
| P27 | _Tạm theo Facebook (S19):_ **chỉ giữ hoặc hạ, không tăng**. Mốc là một bài chạy 200.000 ₫/ngày từ ngày 1. Bài đang đuổi giữ mức cao lâu nhất có thể rồi hạ dần về 200.000 ₫, mỗi lần không quá 100.000 ₫, không vượt mốc quá 50.000 ₫. Bài ở mức chuẩn mà chi ít hơn mốc thì chỉ ghi chú. Ba ngày liền chi dưới 70% ngân sách ngày thì cảnh báo. |
| P26 | **Bài có ngày dừng** giữ mức Facebook: tổng mỗi bài 1.000.000 đến 1.500.000 ₫, chia theo số ngày chạy, làm tròn lên 50.000 ₫, **vẫn trong khoảng 200.000 đến 400.000 ₫/ngày**. Bài chạy 2 ngày trở xuống không đạt 1.000.000 ₫ thì chấp nhận, không nâng quá trần; bài chạy từ 8 ngày trở lên sẽ vượt 1.500.000 ₫: cảnh báo, không chặn. Chỉ còn chạy đúng ngày cuối thì dừng và hỏi. |
| P23 | Không đổi ngân sách một ad group trong **24 giờ** kể từ lúc tạo hoặc lần đổi trước của agent, trừ khi người dùng yêu cầu rõ. _Tạm theo Facebook (trước là 48 giờ)._ |
| P24 | Trước khi thêm video, so (đã chi + tổng ngân sách ngày đang bật × số ngày còn lại) với ngân sách tổng. Vượt thì cảnh báo và nêu ngân sách đủ cho bao nhiêu video. Ví dụ một video 200.000 ₫/ngày chạy đủ 31 ngày hết 6.200.000 ₫, đã vượt dòng 5.000.000 ₫. |
| P25 | Set trước 20:00 thì chạy ngay, từ 20:00 thì chạy từ 00:00 hôm sau. Không đặt ngày kết thúc, trừ bài khuyến mại người dùng nêu ngày: dừng 23:59 ngày đó. |

## Cần người dùng chốt

1. Camp `Reach` tối ưu theo CPR (người dùng nêu 2026-12-29); còn thiếu mã `optimization` và các thông số khác camp `Video` (người dùng dặn hỏi sau). Chưa có thì agent chưa soạn thông số camp Reach, chỉ kiểm tra và soạn tên.
2. Khi nào dùng Smart+.
3. `location_id` của 12 tỉnh trong `post-ads.json`: tra bằng `search_locations`, người dùng đối chiếu. Chưa có thì `plan_post_ads` từ chối.
4. P10, P23, P27 ở trên: giữ hay đổi.
