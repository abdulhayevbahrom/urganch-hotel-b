const test = require("node:test");
const assert = require("node:assert/strict");
const moment = require("moment-timezone");
const { getDashboardSummary, getTodayExpectedBilling } = require("../controllers/dashboard.controller");
const Guest = require("../model/Guest");
const Expense = require("../model/Expense");
const Payroll = require("../model/Payroll");
const Employee = require("../model/Employee");
const Room = require("../model/Room");
const Setting = require("../model/Setting");

const chain = (value) => ({ select() { return this; }, async lean() { return value; } });

const matches = (guest, filter) => Object.entries(filter).every(([key, condition]) => {
  if (key === "$or") return condition.some((part) => matches(guest, part));
  if (key === "$and") return condition.every((part) => matches(guest, part));
  const value = guest[key];
  if (condition === null) return value == null;
  if (typeof condition !== "object") return value === condition;
  return Object.entries(condition).every(([operator, target]) => {
    if (operator === "$gt") return value > target;
    if (operator === "$gte") return value >= target;
    if (operator === "$lt") return value < target;
    if (operator === "$lte") return value <= target;
    throw new Error(`Unsupported test operator: ${operator}`);
  });
});

for (const { now, withActive = false } of [
  { now: "2026-11-28T14:00:00+05:00" },
  { now: "2026-11-29T14:00:00+05:00" },
  { now: "2026-11-28T14:00:00+05:00", withActive: true },
]) {
  test(`departed guests stay out of cards as of ${now}, active guests: ${withActive}`, async (t) => {
    t.mock.method(moment, "now", () => Date.parse(now));
    const guests = Array.from({ length: 9 }, (_, index) => ({
      status: "checked_out", vip: false,
      checkInAt: new Date("2026-11-27T14:00:00+05:00"),
      checkOutAt: new Date("2026-11-28T11:00:00+05:00"),
      checkoutDueAt: new Date("2026-11-28T12:00:00+05:00"),
      dailyRate: index === 8 ? 250000 : 300000, stayDays: 1, payments: [],
    }));
    if (withActive) {
      for (const dailyRate of [400000, 600000]) {
        guests.push({
          status: "active", vip: false, checkOutAt: null,
          checkInAt: new Date("2026-11-28T13:00:00+05:00"),
          checkoutDueAt: new Date("2026-11-30T12:00:00+05:00"),
          dailyRate, stayDays: 2,
          payments: dailyRate === 400000
            ? [{ amount: 400000, createdAt: new Date("2026-11-28T13:30:00+05:00") }]
            : [],
        });
      }
    }
    t.mock.method(Guest, "find", (filter) => chain(guests.filter((guest) => matches(guest, filter))));
    t.mock.method(Guest, "countDocuments", async (filter) => guests.filter((guest) => matches(guest, filter)).length);
    t.mock.method(Guest, "aggregate", async (pipeline) => {
      const facet = pipeline.find((stage) => stage.$facet)?.$facet;
      if (facet?.dailyPaymentTypes) return [{ daily: [], monthlyTotal: [{ total: 140414007 }] }];
      if (facet?.previousDayTotal) return [];
      return [{ count: 11, totalDebt: 6020000 }];
    });
    t.mock.method(Setting, "findOne", () => chain({ checkinTime: "09:00", checkoutTime: "12:00" }));
    t.mock.method(Expense, "aggregate", async () => []);
    t.mock.method(Room, "aggregate", async () => [{ capacityTotal: 22 }]);
    t.mock.method(Employee, "find", () => chain([]));
    t.mock.method(Payroll, "find", () => chain([]));
    const summary = async (query) => {
      let result;
      await getDashboardSummary({ query }, {
        status(code) { assert.equal(code, 200); return this; },
        json(body) { result = body.innerData; },
      });
      return result;
    };
    const legacy = await summary({ month: "2026-11" });
    const selected = await summary({ month: "2026-11", date: "2026-11-28" });
    const expected = withActive
      ? { activeGuests: 2, todayExpectedRevenue: 1000000, todayExpectedPaid: 400000, todayExpectedDebt: 600000 }
      : { activeGuests: 0, todayExpectedRevenue: 0, todayExpectedPaid: 0, todayExpectedDebt: 0 };
    for (const [key, value] of Object.entries(expected)) {
      assert.equal(legacy.kpis[key], value);
      assert.equal(selected.kpis[key], value, `${key} must exclude all 9 departed guests`);
    }
    assert.equal(selected.dailySnapshot.left, 9, "departures still appear in the daily activity card");
    assert.equal(selected.kpis.monthRevenue, 140414007);
    assert.equal(selected.kpis.debtorsCount, 11);
    assert.equal(selected.kpis.debtorsAmount, 6020000);
    if (now.startsWith("2026-11-28")) {
      assert.deepEqual(selected.kpis, legacy.kpis, "selecting today must preserve all original KPI calculations");
    }
    const beforeDeparture = await summary({ month: "2026-11", date: "2026-11-27" });
    assert.equal(beforeDeparture.kpis.activeGuests, 9, "past dates include guests who left later");
    assert.equal(beforeDeparture.kpis.todayExpectedRevenue, 2650000);
  });
}

for (const date of ["2026-11-12", "2026-11-01", "2024-02-29"]) {
  test(`dashboard daily figures follow ${date} in the hotel timezone`, async (t) => {
    t.mock.method(moment, "now", () => Date.parse("2026-11-28T14:00:00+05:00"));
    const start = moment.tz(date, "Asia/Tashkent");
    const end = start.clone().add(1, "day");
    const month = start.format("YYYY-MM");
    const monthStart = start.clone().startOf("month");
    const filters = [];
    let guestFilter;
    t.mock.method(Guest, "aggregate", async (pipeline) => {
      const facet = pipeline.find((stage) => stage.$facet)?.$facet;
      if (facet?.dailyPaymentTypes) {
        assert.deepEqual(pipeline[1].$match["payments.createdAt"], {
          $gte: monthStart.toDate(), $lt: monthStart.clone().add(1, "month").toDate(),
        });
        assert.deepEqual(facet.dailyPaymentTypes[0].$match["payments.createdAt"], {
          $gte: start.toDate(), $lt: end.toDate(),
        });
        return [{
          daily: [{ _id: start.date(), total: 200000 }, ...(start.date() > 1 ? [{ _id: start.date() - 1, total: 100000 }] : [])],
          monthlyTotal: [{ total: 900000 }],
          dailyPaymentTypes: [{ _id: "karta", total: 200000 }],
        }];
      }
      if (facet?.previousDayTotal) {
        assert.deepEqual(facet.previousDayTotal[0].$match["payments.createdAt"], {
          $gte: start.clone().subtract(1, "day").toDate(), $lt: start.toDate(),
        });
        return [{ previousMonthTotal: [{ total: 500000 }], previousDayTotal: [{ total: 100000 }] }];
      }
      return [];
    });
    t.mock.method(Guest, "countDocuments", async (filter) => { filters.push(filter); return 2; });
    t.mock.method(Guest, "find", (filter) => {
      guestFilter = filter;
      return chain([{
        checkInAt: start.clone().hour(14).toDate(), checkOutAt: end.clone().hour(11).toDate(),
        dailyRate: 300000, stayDays: 1,
        payments: [
          { amount: 200000, createdAt: start.clone().hour(15).toDate() },
          { amount: 100000, createdAt: end.clone().hour(10).toDate() },
        ],
      }]);
    });
    t.mock.method(Setting, "findOne", () => chain({ checkinTime: "09:00", checkoutTime: "12:00" }));
    t.mock.method(Expense, "aggregate", async () => []);
    t.mock.method(Room, "aggregate", async () => []);
    t.mock.method(Employee, "find", () => chain([]));
    t.mock.method(Payroll, "find", () => chain([]));
    let result;
    // A selected date also sets the report month, even across a year boundary.
    await getDashboardSummary({ query: { month: "2026-11", date } }, {
      status(code) { assert.equal(code, 200); return this; },
      json(body) { result = body.innerData; },
    });
    assert.equal(result.month, month);
    assert.equal(result.date, date);
    assert.equal(result.dailySnapshot.date, date);
    assert.equal(result.dailySnapshot.arrived, 2);
    assert.equal(result.kpis.todayRevenue, 200000);
    assert.equal(result.kpis.yesterdayRevenue, 100000);
    assert.equal(result.kpis.todayChange.percent, 100);
    assert.equal(result.kpis.monthRevenue, 900000);
    assert.equal(result.kpis.todayExpectedRevenue, 300000);
    assert.equal(result.kpis.todayExpectedPaid, 200000);
    assert.equal(result.kpis.todayExpectedDebt, 100000);
    assert.equal(result.paymentShare.find((item) => item.type === "karta").percent, 100);
    assert.equal(result.weeklyRevenue.at(-1).date, date);
    assert.deepEqual(guestFilter.checkInAt, { $lt: end.toDate() });
    assert.deepEqual(guestFilter.$or[0], { status: "checked_out", checkOutAt: { $gt: start.clone().endOf("day").toDate() } });
    assert.deepEqual(filters[0], guestFilter);
    assert.deepEqual(filters[2].checkInAt, { $gte: start.toDate(), $lt: end.toDate() });
    assert.deepEqual(filters[3].checkOutAt, { $gte: start.toDate(), $lt: end.toDate() });
    assert.deepEqual(filters[4].bookedForAt, { $gte: end.toDate(), $lt: end.clone().add(1, "day").toDate() });
  });
}

test("invalid calendar dates are rejected before querying the database", async () => {
  for (const date of ["2026-02-30", "2026-13-01", "28.11.2026"]) {
    await getDashboardSummary({ query: { date } }, {
      status(code) { assert.equal(code, 400); return this; },
      json(body) { assert.equal(body.state, false); },
    });
  }
});

test("a checked-out guest is billed only up to their actual departure", () => {
  const result = getTodayExpectedBilling([{
    checkInAt: "2026-11-11T14:00:00+05:00",
    checkOutAt: "2026-11-12T11:00:00+05:00",
    dailyRate: 300000,
    dailyRates: [{ day: 1, amount: 200000 }, { day: 2, amount: 400000 }],
    payments: [{ amount: 200000, createdAt: "2026-11-11T14:00:00+05:00" }],
  }], new Date("2026-11-12T23:59:59+05:00"));
  assert.deepEqual(result, { expected: 200000, paid: 200000, prepaymentApplied: 0, debt: 0 });
});
