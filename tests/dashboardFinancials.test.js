const test = require("node:test");
const assert = require("node:assert/strict");
const moment = require("moment-timezone");
const { calculateDashboardPayroll, calculatePaymentShare, getDashboardSummary } = require("../controllers/dashboard.controller");

test("salary remaining includes balance, bonus, deduction, and actual payment actions", () => {
  const result = calculateDashboardPayroll([{
    employee: "first", baseSalary: 2000000, previousBalance: 500000,
    paidAmount: 999, bonus: 999, deduction: 999,
    actions: [
      { type: "payment", amount: 1000000 },
      { type: "bonus", amount: 300000 },
      { type: "deduction", amount: 100000 },
    ],
  }], [{ _id: "first", salary: 3000000 }, { _id: "second", salary: 5000000 }], [{
    employee: "second", baseSalary: 4000000, paidAmount: 3500000,
  }]);
  assert.deepEqual(result, { paid: 1000000, remaining: 7200000 });
});

test("salary overpayment never cancels another employee's outstanding salary", () => {
  assert.deepEqual(calculateDashboardPayroll([
    { employee: "overpaid", baseSalary: 1000000, paidAmount: 2000000 },
    { employee: "unpaid", baseSalary: 1000000 },
  ]), { paid: 2000000, remaining: 1000000 });
});

test("missing payroll drafts include previous negative or positive balances without writing records", () => {
  assert.deepEqual(calculateDashboardPayroll([], [
    { _id: "credit", salary: 2000000 }, { _id: "debt", salary: 2000000 },
  ], [
    { employee: "credit", baseSalary: 3000000, paidAmount: 4000000 },
    { employee: "debt", baseSalary: 3000000, paidAmount: 2000000 },
  ]), { paid: 0, remaining: 4000000 });
  assert.deepEqual(calculateDashboardPayroll([], [{ _id: "new", salary: 2000000 }]), {
    paid: 0, remaining: 2000000,
  });
});

test("existing salaries use saved rates, including records for employees who have left", () => {
  assert.deepEqual(calculateDashboardPayroll([
    { employee: "active", baseSalary: 1000000, paidAmount: 250000 },
    { employee: "inactive", baseSalary: 2000000, paidAmount: 500000 },
  ], [{ _id: "active", salary: 3000000 }]), { paid: 750000, remaining: 2250000 });
});

test("payment share percentages sum to exactly 100 after rounding", () => {
  const rows = [55945005, 29788000, 23387000, 28894002].map((total, i) => ({
    _id: ["naqd", "karta", "click", "bank"][i], total,
  }));
  const shares = calculatePaymentShare(rows);
  assert.equal(shares.reduce((sum, item) => sum + item.percent, 0), 100);
  const total = rows.reduce((sum, item) => sum + item.total, 0);
  for (const share of shares) assert.ok(Math.abs(share.percent - share.amount / total * 100) < 1);
  assert.deepEqual(calculatePaymentShare([
    { _id: "naqd", total: 1 }, { _id: "karta", total: 1 }, { _id: "click", total: 1 },
  ]).map((item) => item.percent), [34, 33, 33, 0]);
});

test("no receipts produce zero shares, and a single payment method produces 100 percent", () => {
  assert.deepEqual(calculatePaymentShare([]).map((item) => item.percent), [0, 0, 0, 0]);
  assert.deepEqual(calculatePaymentShare([{ _id: "click", total: 500000 }]).map((item) => item.percent), [0, 0, 100, 0]);
});

test("dashboard API exposes today's shares, unused advance coverage, and remaining salary", async (t) => {
  const Guest = require("../model/Guest");
  const Expense = require("../model/Expense");
  const Payroll = require("../model/Payroll");
  const Employee = require("../model/Employee");
  const Room = require("../model/Room");
  const Setting = require("../model/Setting");
  const chain = (value) => ({ select() { return this; }, async lean() { return value; } });
  t.mock.method(moment, "now", () => Date.parse("2026-11-27T14:00:00+05:00"));
  t.mock.method(Guest, "aggregate", async (pipeline) => {
    const facet = pipeline.find((stage) => stage.$facet)?.$facet;
    if (facet?.dailyPaymentTypes) {
      const range = facet.dailyPaymentTypes[0].$match["payments.createdAt"];
      assert.equal(range.$gte.toISOString(), "2026-11-26T19:00:00.000Z");
      assert.equal(range.$lt.toISOString(), "2026-11-27T19:00:00.000Z");
      return [{ daily: [{ _id: 26, total: 970000 }, { _id: 27, total: 30000 }], monthlyTotal: [{ total: 1000000 }], dailyPaymentTypes: [{ _id: "naqd", total: 10000 }, { _id: "karta", total: 20000 }] }];
    }
    return [];
  });
  t.mock.method(Guest, "countDocuments", async () => 1);
  t.mock.method(Guest, "find", () => chain([{
    checkInAt: "2026-11-26T17:23:00+05:00", stayDays: 3, dailyRate: 300000,
    payments: [{ amount: 900000, type: "naqd", createdAt: "2026-11-26T17:23:00+05:00" }],
  }]));
  t.mock.method(Setting, "findOne", () => chain({ checkinTime: "09:00", checkoutTime: "13:00" }));
  t.mock.method(Expense, "aggregate", async () => []);
  t.mock.method(Room, "aggregate", async () => [{ total: 1, capacityTotal: 2, byStatus: { band: 1 } }]);
  t.mock.method(Employee, "find", () => chain([{ _id: "employee", salary: 2000000 }]));
  t.mock.method(Payroll, "find", (filter) => chain(filter.month === "2026-11" ? [{
    employee: "employee", baseSalary: 2000000, previousBalance: 100000,
    paidAmount: 500000, bonus: 200000, deduction: 100000,
  }] : []));
  let result;
  await getDashboardSummary({ query: { month: "2026-11" } }, {
    status(code) { assert.equal(code, 200); return this; }, json(body) { result = body.innerData; },
  });
  assert.equal(result.kpis.todayExpectedDebt, 0);
  assert.equal(result.kpis.todayPrepaymentApplied, 300000);
  assert.equal(result.kpis.salariesPaid, 500000);
  assert.equal(result.kpis.payrollRemaining, 1700000);
  assert.equal(result.kpis.balance, 500000);
  assert.deepEqual(result.paymentShare.map((item) => item.amount), [10000, 20000, 0, 0]);
  assert.equal(result.paymentShare.reduce((sum, item) => sum + item.percent, 0), 100);
});
