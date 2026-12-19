/**
 * Integration tests for the critical review findings (19/12/2026):
 * - POST /users/upgrade-trial let a trial user make themselves ADMIN for free
 * - /config writes changed settings for every company
 * - PATCH /attendance/:id/approve had no company/department check, any workCredit
 * - performance reviews leaked across companies (list, by id, export)
 */

import { jest, describe, test, expect, beforeAll, afterAll } from "@jest/globals";
import mongoose from "mongoose";

process.env.JWT_SECRET = "test_jwt_secret_64chars_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
process.env.REFRESH_TOKEN_SECRET = "test_refresh_secret_64chars_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
process.env.NODE_ENV = "test";

// ── Mocks ─────────────────────────────────────────────────────────────────────
jest.unstable_mockModule("../../src/config/redis.js", () => ({
  redisSet: jest.fn().mockResolvedValue("OK"),
  redisGet: jest.fn().mockResolvedValue(null),
  redisDel: jest.fn().mockResolvedValue(1),
  redisSAdd: jest.fn().mockResolvedValue(1),
  redisSRem: jest.fn().mockResolvedValue(1),
  redisSMembers: jest.fn().mockResolvedValue([]),
  isRedisEnabled: jest.fn().mockReturnValue(false),
  isRedisDegraded: jest.fn().mockReturnValue(false),
  isRedisBindingActive: jest.fn().mockReturnValue(false),
  logRedisStartupStatus: jest.fn().mockResolvedValue(undefined),
  cacheAside: jest.fn().mockImplementation((_k, _t, f) => f()),
}));

jest.unstable_mockModule("../../src/utils/email.util.js", () => ({
  sendOTPEmail: jest.fn().mockResolvedValue({ success: true }),
  sendResetPasswordEmail: jest.fn().mockResolvedValue({ success: true }),
  sendWelcomeEmail: jest.fn().mockResolvedValue({ success: true }),
  sendPaymentConfirmationEmail: jest.fn().mockResolvedValue({ success: true }),
  sendAiServiceInvoiceEmail: jest.fn().mockResolvedValue({ success: true }),
  sendAiPaymentConfirmationEmail: jest.fn().mockResolvedValue({ success: true }),
}));

jest.unstable_mockModule("../../src/utils/aiServiceClient.js", () => ({
  aiServiceClient: {
    healthCheck: jest.fn().mockResolvedValue({ status: "ok" }),
    registerFace: jest.fn(),
    verifyFace: jest.fn(),
    livenessDetection: jest.fn(),
  },
}));

// ── Dynamic imports ───────────────────────────────────────────────────────────
let request, app, connectTestDB, disconnectTestDB;
let UserModel, AttendanceModel, PerformanceReviewModel, SystemConfigModel;
let tokenFor, hashPassword;

const companyA = new mongoose.Types.ObjectId();
const companyB = new mongoose.Types.ObjectId();
const deptA1 = new mongoose.Types.ObjectId();
const deptA2 = new mongoose.Types.ObjectId();

const u = {}; // users by name

async function makeUser(key, role, extra = {}) {
  u[key] = await UserModel.create({
    email: `${key.toLowerCase()}@critical.test`,
    password: await hashPassword(),
    name: key,
    role,
    isVerified: true,
    isActive: true,
    isTrial: false,
    ...extra,
  });
  return u[key];
}

const auth = async (key) => `Bearer ${await tokenFor(u[key])}`;

beforeAll(async () => {
  const supertest = await import("supertest");
  request = supertest.default;

  const dbHelper = await import("../helpers/db.js");
  connectTestDB = dbHelper.connectTestDB;
  disconnectTestDB = dbHelper.disconnectTestDB;
  await connectTestDB();

  ({ default: app } = await import("../../src/app.js"));
  ({ UserModel } = await import("../../src/modules/users/user.model.js"));
  ({ AttendanceModel } = await import("../../src/modules/attendance/attendance.model.js"));
  ({ PerformanceReviewModel } = await import("../../src/modules/performance/performance.model.js"));
  ({ SystemConfigModel } = await import("../../src/modules/config/config.model.js"));
  ({ tokenFor, hashPassword } = await import("../fixtures/seed.js"));

  await makeUser("SuperAdmin", "SUPER_ADMIN");
  await makeUser("AdminA", "ADMIN", { companyId: companyA });
  await makeUser("HrA", "HR_MANAGER", { companyId: companyA });
  await makeUser("ManagerA1", "MANAGER", { companyId: companyA, department: deptA1 });
  await makeUser("EmpA1", "EMPLOYEE", { companyId: companyA, department: deptA1 });
  await makeUser("EmpA2", "EMPLOYEE", { companyId: companyA, department: deptA2 });
  await makeUser("AdminB", "ADMIN", { companyId: companyB });
  await makeUser("HrB", "HR_MANAGER", { companyId: companyB });
  await makeUser("ManagerB", "MANAGER", { companyId: companyB, department: deptA1 });
  await makeUser("EmpB", "EMPLOYEE", { companyId: companyB });
  await makeUser("Trial", "TRIAL", {
    companyId: companyB,
    isTrial: true,
    trialExpiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
  });
});

afterAll(async () => {
  await disconnectTestDB();
});

// ─────────────────────────────────────────────────────────────────────────────
describe("POST /api/users/upgrade-trial", () => {
  test("a trial user cannot upgrade themselves to ADMIN", async () => {
    const res = await request(app)
      .post("/api/users/upgrade-trial")
      .set("Authorization", await auth("Trial"))
      .send({ targetRole: "ADMIN" });

    expect(res.status).toBe(403);
    const fresh = await UserModel.findById(u.Trial._id).lean();
    expect(fresh.role).toBe("TRIAL");
    expect(fresh.isTrial).toBe(true);
  });

  test("a company ADMIN cannot use it either", async () => {
    const res = await request(app)
      .post("/api/users/upgrade-trial")
      .set("Authorization", await auth("AdminA"))
      .send({ userId: u.Trial._id.toString(), targetRole: "ADMIN" });
    expect(res.status).toBe(403);
  });

  test("SUPER_ADMIN can convert a named trial user", async () => {
    const res = await request(app)
      .post("/api/users/upgrade-trial")
      .set("Authorization", await auth("SuperAdmin"))
      .send({ userId: u.Trial._id.toString(), targetRole: "EMPLOYEE" });

    expect(res.status).toBe(200);
    const fresh = await UserModel.findById(u.Trial._id).lean();
    expect(fresh.role).toBe("EMPLOYEE");
    expect(fresh.isTrial).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("/api/config is scoped per company", () => {
  beforeAll(async () => {
    await SystemConfigModel.create({
      companyId: null,
      key: "PAYROLL.STANDARD_WORK_DAYS",
      category: "payroll",
      value: 26,
      editableBy: ["ADMIN", "HR_MANAGER"],
    });
  });

  test("company A admin's update creates an override and leaves the global value", async () => {
    const res = await request(app)
      .put("/api/config/PAYROLL.STANDARD_WORK_DAYS")
      .set("Authorization", await auth("AdminA"))
      .send({ value: 22 });
    expect(res.status).toBe(200);

    const global = await SystemConfigModel.findOne({ companyId: null, key: "PAYROLL.STANDARD_WORK_DAYS" }).lean();
    const own = await SystemConfigModel.findOne({ companyId: companyA, key: "PAYROLL.STANDARD_WORK_DAYS" }).lean();
    expect(global.value).toBe(26);
    expect(own.value).toBe(22);
  });

  test("company B still reads the global value", async () => {
    const res = await request(app)
      .get("/api/config/PAYROLL.STANDARD_WORK_DAYS")
      .set("Authorization", await auth("AdminB"));
    expect(res.status).toBe(200);
    expect(res.body.data.value).toBe(26);
  });

  test("a company admin cannot delete the global config", async () => {
    const res = await request(app)
      .delete("/api/config/PAYROLL.STANDARD_WORK_DAYS")
      .set("Authorization", await auth("AdminB"));
    expect(res.status).toBe(403);
    const global = await SystemConfigModel.findOne({ companyId: null, key: "PAYROLL.STANDARD_WORK_DAYS" });
    expect(global).not.toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("PATCH /api/attendance/:id/approve checks company and department", () => {
  let record;
  beforeAll(async () => {
    record = await AttendanceModel.create({
      userId: u.EmpA1._id,
      companyId: companyA,
      date: new Date(),
      checkIn: new Date(Date.now() - 4 * 3600000),
      checkOut: new Date(),
      status: "present",
      approvalStatus: "PENDING",
    });
  });

  test("a manager from another company is refused", async () => {
    const res = await request(app)
      .patch(`/api/attendance/${record._id}/approve`)
      .set("Authorization", await auth("ManagerB"))
      .send({ approvalStatus: "APPROVED", workCredit: 1 });
    expect(res.status).toBe(403);
    const fresh = await AttendanceModel.findById(record._id).lean();
    expect(fresh.approvalStatus).toBe("PENDING");
  });

  test("workCredit outside 0–1 is rejected", async () => {
    const res = await request(app)
      .patch(`/api/attendance/${record._id}/approve`)
      .set("Authorization", await auth("ManagerA1"))
      .send({ approvalStatus: "APPROVED", workCredit: 30 });
    expect(res.status).toBe(400);
  });

  test("the employee's own department manager can approve", async () => {
    const res = await request(app)
      .patch(`/api/attendance/${record._id}/approve`)
      .set("Authorization", await auth("ManagerA1"))
      .send({ approvalStatus: "APPROVED", workCredit: 0.5 });
    expect(res.status).not.toBe(403);
    expect(res.status).toBeLessThan(500);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("performance reviews stay inside the company", () => {
  let reviewA1, reviewA2, reviewB;
  beforeAll(async () => {
    reviewA1 = await PerformanceReviewModel.create({
      companyId: companyA, employeeId: u.EmpA1._id, reviewerId: u.ManagerA1._id, period: "2026-Q4",
    });
    reviewA2 = await PerformanceReviewModel.create({
      companyId: companyA, employeeId: u.EmpA2._id, reviewerId: u.HrA._id, period: "2026-Q4",
    });
    reviewB = await PerformanceReviewModel.create({
      companyId: companyB, employeeId: u.EmpB._id, reviewerId: u.HrB._id, period: "2026-Q4",
    });
  });

  const ids = (res) => (res.body.reviews || []).map((r) => String(r._id));

  test("an employee only sees their own review", async () => {
    const res = await request(app)
      .get("/api/performance/reviews")
      .set("Authorization", await auth("EmpA1"));
    expect(res.status).toBe(200);
    expect(ids(res)).toEqual([String(reviewA1._id)]);
  });

  test("HR of company B does not see company A reviews", async () => {
    const res = await request(app)
      .get("/api/performance/reviews")
      .set("Authorization", await auth("HrB"));
    expect(res.status).toBe(200);
    expect(ids(res)).toEqual([String(reviewB._id)]);
  });

  test("HR of company A sees both company A reviews", async () => {
    const res = await request(app)
      .get("/api/performance/reviews")
      .set("Authorization", await auth("HrA"));
    expect(res.status).toBe(200);
    expect(ids(res).sort()).toEqual([String(reviewA1._id), String(reviewA2._id)].sort());
  });

  test("reading another company's review by id returns 404", async () => {
    const res = await request(app)
      .get(`/api/performance/reviews/${reviewA1._id}`)
      .set("Authorization", await auth("HrB"));
    expect(res.status).toBe(404);
  });

  test("an employee cannot read a colleague's review by id", async () => {
    const res = await request(app)
      .get(`/api/performance/reviews/${reviewA2._id}`)
      .set("Authorization", await auth("EmpA1"));
    expect(res.status).toBe(404);
  });

  test("export only contains the caller's company", async () => {
    const res = await request(app)
      .get("/api/performance/export")
      .set("Authorization", await auth("HrB"));
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(1);
    expect(res.body.data[0]["Mã đánh giá"]).toBe(String(reviewB._id));
  });
});
