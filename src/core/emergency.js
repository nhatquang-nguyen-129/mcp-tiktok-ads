// Dừng khẩn cấp. CHỈ gọi từ trang /halt sau khi người đăng nhập Google; không có MCP tool nào gọi được.
// Bật kill switch: mọi apply đang chạy dừng ở thao tác kế tiếp, lập plan và apply mới bị chặn. Không tắt quảng cáo đang chạy.

export async function setHalt(store, { on, by, reason }) {
  await store.setHalt({ on: !!on, by, reason: reason || '' });
  await store.appendAction({ event: on ? 'halt_on' : 'halt_off', by, reason: reason || '' });
}
