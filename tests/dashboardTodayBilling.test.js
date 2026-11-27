const test = require("node:test");
const assert = require("node:assert/strict");
const {
  getDashboardOperationalRange,
  getStayDayForDate,
  getTodayExpectedBilling,
} = require("../controllers/dashboard.controller");

test("dashboard operational day follows configured check-in and checkout", () => {
  const beforeCheckout = getDashboardOperationalRange(
    new Date("2026-09-04T10:00:00+05:00"),
    "09:00",
    "12:00",
  );
  assert.equal(beforeCheckout.start.format(), "2026-09-03T09:00:00+05:00");
  assert.equal(beforeCheckout.end.format(), "2026-09-04T12:00:00+05:00");

  const afterCheckout = getDashboardOperationalRange(
    new Date("2026-09-04T12:01:00+05:00"),
    "09:00",
    "12:00",
  );
  assert.equal(afterCheckout.start.format(), "2026-09-04T09:00:00+05:00");
  assert.equal(afterCheckout.end.format(), "2026-09-05T12:00:00+05:00");
});

test("dashboard expected billing uses the current hotel stay day", () => {
  const settings = { checkinTime: "09:00", checkoutTime: "12:00" };
  const targetAt = new Date("2026-09-03T23:00:00+05:00");
  const guests = [
    {
      status: "active",
      vip: false,
      checkInAt: "2026-09-03T18:21:18+05:00",
      stayDays: 1,
      dailyRate: 600000,
      dailyRates: [],
      payments: [],
    },
    {
      status: "active",
      vip: false,
      checkInAt: "2026-09-02T13:08:15+05:00",
      stayDays: 2,
      dailyRate: 400000,
      dailyRates: [],
      payments: [],
    },
    {
      status: "active",
      vip: false,
      checkInAt: "2026-09-03T16:08:15+05:00",
      stayDays: 1,
      dailyRate: 380000,
      dailyRates: [],
      payments: [{ amount: 380000, type: "naqd", createdAt: "2026-09-03T16:10:00+05:00" }],
    },
  ];

  assert.equal(
    getStayDayForDate(guests[1].checkInAt, targetAt, "12:00", "09:00"),
    2,
  );
  assert.deepEqual(getTodayExpectedBilling(guests, targetAt, settings), {
    expected: 1380000,
    paid: 380000,
    prepaymentApplied: 0,
    debt: 1000000,
  });
});

const prepaidGuest = (payments, overrides = {}) => ({
  status: "active",
  checkInAt: "2026-11-26T17:23:00+05:00",
  dailyRate: 300000,
  stayDays: 3,
  payments,
  ...overrides,
});
const before = (amount) => ({ amount, type: "naqd", createdAt: "2026-11-26T17:23:00+05:00" });
const billingAt = new Date("2026-11-27T14:00:00+05:00");
const hotelSettings = { checkinTime: "09:00", checkoutTime: "13:00" };

test("full advance payment covers today's lodging without pretending cash arrived today", () => {
  assert.deepEqual(getTodayExpectedBilling([prepaidGuest([before(900000)])], billingAt, hotelSettings), {
    expected: 300000, paid: 0, prepaymentApplied: 300000, debt: 0,
  });
});

test("only unused advance payment remains available after previous nights", () => {
  assert.deepEqual(getTodayExpectedBilling([prepaidGuest([before(500000)])], billingAt, hotelSettings), {
    expected: 300000, paid: 0, prepaymentApplied: 200000, debt: 100000,
  });
  assert.equal(getTodayExpectedBilling([prepaidGuest([before(300000)])], billingAt, hotelSettings).debt, 300000);
});

test("advance payment respects past day prices and previous services", () => {
  const guest = prepaidGuest([before(600000)], {
    dailyRates: [{ day: 1, amount: 200000 }, { day: 2, amount: 500000 }],
    services: [{ totalAmount: 100000, usedAt: "2026-11-26T19:00:00+05:00" }],
  });
  assert.deepEqual(getTodayExpectedBilling([guest], billingAt, hotelSettings), {
    expected: 500000, paid: 0, prepaymentApplied: 300000, debt: 200000,
  });
});

test("one guest's advance cannot settle another guest and is capped at the daily charge", () => {
  const result = getTodayExpectedBilling([
    prepaidGuest([before(900000)]), prepaidGuest([]),
  ], billingAt, hotelSettings);
  assert.equal(result.prepaymentApplied, 300000);
  assert.equal(result.debt, 300000);
});

test("today's receipts and advance credit are not counted twice, and future receipts are ignored", () => {
  const guest = prepaidGuest([
    before(500000),
    { amount: 150000, type: "karta", createdAt: "2026-11-27T13:30:00+05:00" },
    { amount: 900000, type: "karta", createdAt: "2026-11-27T16:00:00+05:00" },
  ]);
  assert.deepEqual(getTodayExpectedBilling([guest], billingAt, hotelSettings), {
    expected: 300000, paid: 150000, prepaymentApplied: 150000, debt: 0,
  });
});

test("one guest's extra payment does not cover another guest's daily debt", () => {
  const settings = { checkinTime: "09:00", checkoutTime: "12:00" };
  const targetAt = new Date("2026-09-04T10:00:00+05:00");
  const result = getTodayExpectedBilling(
    [
      {
        vip: false,
        checkInAt: "2026-09-04T01:06:00+05:00",
        stayDays: 2,
        dailyRate: 233333,
        dailyRates: [],
        payments: [{ amount: 466666, type: "naqd", createdAt: "2026-09-04T01:06:00+05:00" }],
      },
      {
        vip: false,
        checkInAt: "2026-09-02T13:08:00+05:00",
        stayDays: 3,
        dailyRate: 400000,
        dailyRates: [],
        payments: [],
      },
    ],
    targetAt,
    settings,
  );

  assert.equal(result.expected, 633333);
  assert.equal(result.paid, 466666);
  assert.equal(result.debt, 400000);
});
