/**
 * Nghỉ không lương / vắng không phép chỉ được trừ một lần.
 * Lỗi cũ: lương cơ bản đã chia theo số ngày làm, rồi lại trừ thêm base/ngày cho
 * cùng những ngày đó, nên lương có thể âm.
 */
import { describe, test, expect } from "@jest/globals";

const {
  calculateActualBaseSalary,
  calculateDeductions,
  roundSalary,
} = await import("../../src/modules/payroll/payroll.service.js");
const { PAYROLL_RULES } = await import("../../src/config/payroll.config.js");

describe("payroll deductions", () => {
  const base = 22_000_000;

  test("khi tính lương theo ngày làm, ngày nghỉ không lương không bị trừ thêm", () => {
    const rules = { ...PAYROLL_RULES, CALCULATE_BY_WORK_DAYS: true };
    const workDays = rules.STANDARD_WORK_DAYS - 5; // nghỉ không lương 5 ngày
    const actual = calculateActualBaseSalary(base, workDays, rules);
    const deductions = calculateDeductions(0, 5, base, rules);

    expect(deductions).toBe(0);
    expect(actual - deductions).toBe(actual);
    expect(actual).toBeGreaterThan(0);
  });

  test("khi không tính theo ngày làm, ngày nghỉ không lương bị trừ đúng một lần", () => {
    const rules = { ...PAYROLL_RULES, CALCULATE_BY_WORK_DAYS: false };
    const deductions = calculateDeductions(0, 2, base, rules);
    expect(deductions).toBe(roundSalary((base / rules.STANDARD_WORK_DAYS) * 2));
  });

  test("nghỉ cả tháng không làm lương âm", () => {
    const rules = { ...PAYROLL_RULES, CALCULATE_BY_WORK_DAYS: true };
    const actual = calculateActualBaseSalary(base, 0, rules);
    const deductions = calculateDeductions(0, rules.STANDARD_WORK_DAYS, base, rules);
    expect(actual - deductions).toBeGreaterThanOrEqual(0);
  });
});
