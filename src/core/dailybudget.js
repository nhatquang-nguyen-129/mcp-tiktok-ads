// Gợi ý ngân sách ngày cho ad group (rule của business). Hàm thuần, chỉ gợi ý; cùng thuật toán với mcp-facebook-ads.
// Mốc so sánh là một bài lý tưởng chạy mức chuẩn (base) từ ngày 1 của tháng. Bài set sau đặt cao hơn rồi CHỈ GIỮ HOẶC HẠ dần về mức chuẩn.
// s = budget_suggestion của post-ads.json ({ base, max, round, catchUpDays, nearGap, maxStepDown, shortTarget, shortMaxTotal }).

const ceilTo = (x, step) => Math.ceil(x / step) * step;
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

/**
 * startDay = ngày bắt đầu chạy (1…31) của tháng y / m; endDay = ngày dừng hoặc null; firstDayFraction = phần còn lại của ngày đầu.
 * Bài có ngày dừng: shortTarget ÷ số ngày chạy, làm tròn lên, trong khoảng base…max.
 * Bài không ngày dừng: mức nhỏ nhất mà giữ rồi hạ dần vẫn về chuẩn trong catchUpDays ngày, không vượt bài lý tưởng quá nearGap.
 */
export function suggestDailyBudget(s, { y, m, startDay, endDay = null, firstDayFraction = 1 }) {
  if (endDay) {
    const days = endDay - startDay + 1;
    const effDays = days - 1 + clamp(firstDayFraction, 0.01, 1);
    const want = ceilTo(s.shortTarget / effDays, s.round);
    const amount = clamp(want, s.base, s.max);
    const total = Math.round(amount * effDays);
    return { kind: 'short', amount, days, total, reached: total >= s.shortTarget, over: total > s.shortMaxTotal };
  }
  const daysLeft = new Date(Date.UTC(y, m, 0)).getUTCDate() - startDay + 1;
  const gap = s.base * (startDay - 1);
  const window = Math.max(1, Math.min(s.catchUpDays, daysLeft));
  if (gap <= s.nearGap || s.max <= s.base) return { kind: 'base', amount: s.base, gap, daysLeft };
  let pick = null;
  for (let x = ceilTo(s.base + 1, s.round); x <= s.max; x += s.round) {
    pick = { amount: x, ...simulateGlide(s, x, gap) };
    if (pick.days <= window && pick.finalGap >= -s.nearGap) break;
  }
  return { kind: 'catch_up', amount: pick.amount, gap, daysLeft, catchUpDays: pick.days, reached: pick.days <= daysLeft };
}

/** Đã qua bao nhiêu giờ kể từ thời điểm iso (null nếu không đọc được). */
export function hoursSince(iso, now) {
  const t = Date.parse(iso ?? '');
  return Number.isFinite(t) ? (now - t) / 3_600_000 : null;
}

/** Phần chi vượt mức chuẩn nếu hôm nay chạy mức d rồi mỗi ngày hạ một bước về chuẩn. */
export function glideExcess(s, d) {
  let sum = 0;
  for (let x = d; x > s.base; x = Math.max(s.base, ceilTo(x - s.maxStepDown, s.round))) sum += x - s.base;
  return sum;
}

/**
 * Mức hôm nay cho bài đang đuổi, không bao giờ lớn hơn d. gap = số còn thiếu so với bài lý tưởng.
 * Chọn mức (hạ tối đa maxStepDown) cho chênh cuối gần 0 nhất mà không vượt quá nearGap; bằng nhau thì giữ.
 * Hạ hết một bước vẫn vượt thì hạ tiếp đến mức cao nhất còn trong mức chênh.
 */
export function keepOrLower(s, d, gap) {
  if (d <= s.base) return d;
  const final = (x) => gap - glideExcess(s, x);
  const floor = Math.max(s.base, d - s.maxStepDown);
  const cands = [d];
  for (let x = ceilTo(d, s.round) - s.round; x >= floor; x -= s.round) cands.push(x);
  const ok = cands.filter((x) => final(x) >= -s.nearGap);
  if (ok.length) return ok.reduce((best, x) => (Math.abs(final(x)) < Math.abs(final(best)) ? x : best));
  for (let x = floor - s.round; x > s.base; x -= s.round) if (final(x) >= -s.nearGap) return x;
  return s.base;
}

/** Mô phỏng chi đủ ngân sách, mỗi sáng giữ hoặc hạ: số ngày trên chuẩn và chênh còn lại (âm là vượt). */
export function simulateGlide(s, d, gap, maxDays = 62) {
  let amt = d;
  let g = gap;
  let days = 0;
  while (amt > s.base && days < maxDays) {
    g -= amt - s.base;
    days++;
    amt = keepOrLower(s, amt, g);
  }
  return { days, finalGap: g };
}
