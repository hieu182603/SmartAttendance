/**
 * Ngày chấm công phải theo giờ Việt Nam, không theo giờ UTC của server.
 * Lỗi cũ: chấm công trước 07:00 giờ VN bị ghi vào ngày hôm trước, sáng thứ Hai
 * bị coi là Chủ nhật.
 */
import { describe, test, expect } from "@jest/globals";
import {
  getVNDateOnly,
  getVNDayOfWeek,
  toVNDateKey,
} from "../../src/utils/vnDate.util.js";

describe("vnDate.util", () => {
  test("06:30 giờ VN (23:30 UTC hôm trước) thuộc ngày VN, không phải ngày UTC", () => {
    // 2026-12-21 06:30 +07:00 = 2026-12-20T23:30:00Z
    const instant = new Date("2026-12-20T23:30:00Z");
    expect(getVNDateOnly(instant).toISOString()).toBe("2026-12-21T00:00:00.000Z");
  });

  test("sáng thứ Hai giờ VN là thứ Hai (1), không phải Chủ nhật", () => {
    // Thứ Hai 2026-12-21 06:30 giờ VN
    const instant = new Date("2026-12-20T23:30:00Z");
    expect(getVNDayOfWeek(instant)).toBe(1);
  });

  test("23:30 giờ VN vẫn là cùng ngày VN", () => {
    // 2026-12-21 23:30 +07:00 = 2026-12-21T16:30:00Z
    const instant = new Date("2026-12-21T16:30:00Z");
    expect(getVNDateOnly(instant).toISOString()).toBe("2026-12-21T00:00:00.000Z");
    expect(getVNDayOfWeek(instant)).toBe(1);
  });

  test("toVNDateKey giữ nguyên giá trị đã là 00:00 UTC (ví dụ '2026-12-21')", () => {
    expect(toVNDateKey("2026-12-21").toISOString()).toBe("2026-12-21T00:00:00.000Z");
    expect(toVNDateKey(new Date(Date.UTC(2026, 11, 21))).toISOString()).toBe(
      "2026-12-21T00:00:00.000Z"
    );
  });

  test("toVNDateKey đổi một thời điểm bất kỳ sang ngày VN", () => {
    expect(toVNDateKey("2026-12-20T23:30:00Z").toISOString()).toBe("2026-12-21T00:00:00.000Z");
  });
});
