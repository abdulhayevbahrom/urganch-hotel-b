const test = require("node:test");
const assert = require("node:assert/strict");
const moment = require("moment-timezone");
const {
  calculateDailyGuestBalance,
  getDailyReportRange,
  getDailyActiveGuestFilter,
} = require("../controllers/reports.controller");

const timezone = process.env.APP_TIMEZONE || "Asia/Tashkent";
const reportDay = moment.tz("2026-08-24", "YYYY-MM-DD", timezone);
const dayStart = reportDay.clone().hour(12).toDate();
const nextDayStart = reportDay.clone().add(1, "day").hour(12).toDate();

const calculate = (checkInAt, payments = []) => calculateDailyGuestBalance({
  guest: { checkInAt, payments },
  reportDay,
  dayStart,
  nextDayStart,
  dailyRate: 300000,
});

test("new guest starts with zero and carries today's unpaid rate as debt", () => {
  const result = calculate("2026-08-24T13:00:00+05:00");

  assert.deepEqual(result.opening, { prepayment: 0, debt: 0 });
  assert.deepEqual(result.closing, { prepayment: 0, debt: 300000 });
});

test("only payments made during the report day appear in payment columns", () => {
  const result = calculate("2026-08-24T13:00:00+05:00", [
    { amount: 500000, type: "naqd", createdAt: "2026-08-24T14:00:00+05:00" },
  ]);

  assert.equal(result.payments.cash, 500000);
  assert.deepEqual(result.closing, { prepayment: 200000, debt: 0 });
});

test("returning guest opening and closing balances include prior days", () => {
  const result = calculate("2026-08-22T13:00:00+05:00", [
    { amount: 400000, type: "naqd", createdAt: "2026-08-22T13:30:00+05:00" },
    { amount: 250000, type: "karta", createdAt: "2026-08-24T16:00:00+05:00" },
  ]);

  assert.deepEqual(result.opening, { prepayment: 0, debt: 200000 });
  assert.equal(result.payments.card, 250000);
  assert.deepEqual(result.closing, { prepayment: 0, debt: 250000 });
});

test("Click payments have their own daily report column", () => {
  const result = calculate("2026-08-24T13:00:00+05:00", [
    { amount: 350000, type: "click", createdAt: "2026-08-24T15:00:00+05:00" },
  ]);

  assert.equal(result.payments.click, 350000);
  assert.equal(result.payments.card, 0);
  assert.deepEqual(result.closing, { prepayment: 50000, debt: 0 });
});

test("unused old payment is carried as opening and closing prepayment", () => {
  const result = calculate("2026-08-23T13:00:00+05:00", [
    { amount: 700000, type: "naqd", createdAt: "2026-08-23T14:00:00+05:00" },
  ]);

  assert.deepEqual(result.opening, { prepayment: 400000, debt: 0 });
  assert.deepEqual(result.closing, { prepayment: 100000, debt: 0 });
});

test("payments after the report cutoff are excluded", () => {
  const result = calculate("2026-08-24T13:00:00+05:00", [
    { amount: 300000, type: "bank", createdAt: "2026-08-25T12:00:00+05:00" },
  ]);

  assert.equal(result.payments.transfer, 0);
  assert.deepEqual(result.closing, { prepayment: 0, debt: 300000 });
});

test("checkout exactly at operational day start belongs to the previous day", () => {
  const filter = getDailyActiveGuestFilter({ dayStart, nextDayStart });

  assert.deepEqual(filter, {
    checkInAt: { $lt: nextDayStart },
    $or: [
      { status: "active" },
      { status: "checked_out", checkOutAt: { $gt: dayStart } },
    ],
  });
});

test("consecutive daily reports meet at the configured check-in time", () => {
  const range = getDailyReportRange(reportDay, "09:30");
  const next = getDailyReportRange(reportDay.clone().add(1, "day"), "09:30");

  assert.equal(moment(range.start).tz(timezone).format("HH:mm"), "09:30");
  assert.equal(range.end.getTime(), next.start.getTime());
});

test("morning arrival after check-in starts with zero opening debt", () => {
  const range = getDailyReportRange(reportDay, "09:30");
  const result = calculateDailyGuestBalance({
    guest: { checkInAt: "2026-08-24T10:00:00+05:00" },
    reportDay,
    dayStart: range.start,
    nextDayStart: range.end,
    dailyRate: 300000,
  });

  assert.equal(result.opening.debt, 0);
  assert.equal(result.closing.debt, 300000);
});

test("a second-day override leaves the first-day rate intact", () => {
  const result = calculateDailyGuestBalance({
    guest: {
      checkInAt: "2026-08-23T13:00:00+05:00",
      dailyRates: [{ day: 2, amount: 500000 }],
    },
    reportDay,
    dayStart,
    nextDayStart,
    dailyRate: 300000,
  });

  assert.equal(result.currentDayRate, 500000);
  assert.equal(result.opening.debt, 300000);
  assert.equal(result.closing.debt, 800000);
});

test("morning checkout after the report cutoff does not add a lodging day", () => {
  const range = getDailyReportRange(reportDay, "09:30");
  const result = calculateDailyGuestBalance({
    guest: {
      checkInAt: "2026-08-23T13:00:00+05:00",
      checkOutAt: "2026-08-24T12:00:00+05:00",
      status: "checked_out",
      billableDays: 1,
    },
    reportDay,
    dayStart: range.start,
    nextDayStart: range.end,
    dailyRate: 300000,
  });

  assert.equal(result.currentDayRate, 0);
  assert.equal(result.closing.debt, 300000);
});
