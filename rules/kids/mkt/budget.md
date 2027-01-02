# Ngân sách trong sheet (TikTok)

File ngân sách dùng chung với Facebook, cùng một cấu trúc. Cấu hình máy đọc: `budget-sheet.json`.

**B1 có hiệu lực. B2 đến B5 là tạm:** chép từ quy tắc Facebook (`campaign.md` C29), người dùng chưa chốt cho TikTok.

| Mã | Quy tắc | Trạng thái |
|---|---|---|
| B1 | **Phạm vi.** Chỉ đọc, ghi dòng `platform = TikTok` của nhóm `KIDS`. **Không bao giờ chuyển tiền giữa các nền tảng** (vì thuế). Chỉ ghi `initial_budget`, `adjusted_budget`, `additional_budget`, chỉ tab tháng này hoặc tháng sau; không thêm, xoá dòng. | Người dùng chốt cho cả file ngân sách, guard chặn |
| B2 | **Trần** ở tab `budget_cap`, mỗi nền tảng khai riêng. `initial` + `adjusted` không vượt trần initial; `additional` không vượt tổng các dòng additional. Chưa khai báo trần thì chỉ nhắc, không chặn. | Tạm |
| B3 | **Phân bổ đầu tháng** (`initial_budget`, chỉ ô trống hoặc 0). Theo mức đã phân bổ của tháng gần nhất trong 3 tháng: chi từ 50% trở lên thì giữ mức, thấp hơn thì hạ theo số đã chi, không chi thì không gợi ý. Số chỉ là 5.000.000 ₫ hoặc bội số của 10.000.000 ₫. Mặc định chỉ `Category`, `Local`, `HeroSKU`, trừ `Livestream`. Để dư ít nhất 10% phần chưa phân bổ. | Tạm |
| B4 | **Điều chuyển trong tháng** (`adjusted_budget`). Dự kiến = đã chi + tốc độ chi 7 ngày gần nhất × số ngày còn lại. Dòng dư nhường cho dòng thiếu, giữ đệm 10%, khoản dưới 500.000 ₫ thì bỏ. Dòng bị lấy không xuống dưới số đã chi. | Tạm |
| B5 | **Bổ sung** (`additional_budget`): cộng thêm khoản xin thêm giữa tháng. | Tạm |

Khác Facebook: dự kiến chi không tính theo ngân sách ngày, vì campaign Smart+ không cộng được từ ad group. Đổi ngân sách trong sheet bằng `plan_budget_*` thì `Total limit` của campaign đổi theo trong cùng một link duyệt (`post-ads.md` P12), nếu tài khoản có `allow_create`. Không thì nhắc người dùng sửa tay.
