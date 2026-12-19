/**
 * Ngày theo giờ Việt Nam (Asia/Ho_Chi_Minh, UTC+7, không có giờ mùa hè).
 *
 * Server chạy giờ UTC, nên getFullYear()/getDate()/getDay() trả ngày UTC:
 * từ 00:00 đến 06:59 giờ VN vẫn là "hôm qua" theo UTC. Các hàm dưới đây luôn
 * lấy ngày theo lịch Việt Nam, không phụ thuộc múi giờ của server.
 */
export const VN_TIME_ZONE = "Asia/Ho_Chi_Minh";

const VN_OFFSET_MS = 7 * 60 * 60 * 1000;

/**
 * @param {Date|string|number} date
 * @returns {{ year: number, month: number, day: number, dayOfWeek: number }}
 *   month 0-11, dayOfWeek 0 = Chủ nhật … 6 = Thứ bảy
 */
export const getVNDateParts = (date = new Date()) => {
  const shifted = new Date(new Date(date).getTime() + VN_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth(),
    day: shifted.getUTCDate(),
    dayOfWeek: shifted.getUTCDay(),
  };
};

/**
 * Ngày lịch VN của thời điểm `date`, lưu dưới dạng 00:00 UTC của ngày đó
 * (khớp với cách attendance.model lưu trường `date`).
 */
export const getVNDateOnly = (date = new Date()) => {
  const { year, month, day } = getVNDateParts(date);
  return new Date(Date.UTC(year, month, day));
};

/** Thứ trong tuần theo giờ VN (0 = Chủ nhật). */
export const getVNDayOfWeek = (date = new Date()) => getVNDateParts(date).dayOfWeek;

/**
 * Khóa ngày dùng cho trường `date` của chấm công: 00:00 UTC của ngày lịch VN.
 * Giá trị đã là 00:00 UTC (ví dụ "2026-12-19" hay kết quả getVNDateOnly) được
 * giữ nguyên; một thời điểm bất kỳ (ví dụ new Date() lúc 06:30 giờ VN) được
 * đổi sang ngày VN, không theo ngày UTC của server.
 */
export const toVNDateKey = (value) => {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return d;
  const isUtcMidnight =
    d.getUTCHours() === 0 &&
    d.getUTCMinutes() === 0 &&
    d.getUTCSeconds() === 0 &&
    d.getUTCMilliseconds() === 0;
  return isUtcMidnight ? d : getVNDateOnly(d);
};
