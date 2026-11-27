const test = require("node:test");
const assert = require("node:assert/strict");
const moment = require("moment-timezone");
const {
  calculateDailyGuestBalance,
  getDailyReportRange,
  getDailyActiveGuestFilter,
  buildDailyReportGuestRows,
  getDailyReport,
  getGuestPaymentReportDay,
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

const reportFor = (guests, date = "2026-11-27", checkinTime = "09:00", checkoutTime = "13:00") => {
  const reportDay = moment.tz(date, "YYYY-MM-DD", timezone);
  const range = getDailyReportRange(reportDay, checkinTime);
  return buildDailyReportGuestRows(guests, {
    reportDay, dayStart: range.start, nextDayStart: range.end,
    checkinTime, checkoutTime,
  });
};
const reportGuest = (id, overrides = {}) => ({
  _id: id,
  firstname: id,
  lastname: "Guest",
  room: { _id: "room-202", roomNumber: "202", korpus: "A" },
  status: "active",
  checkInAt: "2026-11-27T10:00:00+05:00",
  stayDays: 1,
  billableDays: 1,
  dailyRate: 300000,
  payments: [],
  ...overrides,
});

test("November 27 includes the long stay and new arrival, excluding previous-day checkout", () => {
  const guests = [
    reportGuest("long-stay", { checkInAt: "2026-11-25T10:00:00+05:00", stayDays: 5, billableDays: 5 }),
    reportGuest("new-arrival"),
    reportGuest("leaving", {
      checkInAt: "2026-11-26T10:00:00+05:00",
      checkOutAt: "2026-11-27T10:45:00+05:00",
      status: "checked_out",
    }),
  ];
  const result = reportFor(guests);
  assert.equal(result.guestCount, 2);
  assert.deepEqual([...result.guestIds], ["long-stay", "new-arrival"]);
  assert.equal(result.guests[0].dailyRate, 600000);
  assert.equal(reportFor(guests, "2026-11-26").guestCount, 2);
});

test("a one-day stay awaiting morning checkout is not charged for a new day", () => {
  const result = reportFor([reportGuest("awaiting-checkout", {
    checkInAt: "2026-11-26T10:00:00+05:00",
  })]);
  assert.equal(result.guestCount, 0);
});

test("membership uses the configured check-in time, including its exact boundary", () => {
  const earlyArrival = reportGuest("early", { checkInAt: "2026-11-27T10:29:59+05:00" });
  const exactArrival = reportGuest("exact", { checkInAt: "2026-11-27T10:30:00+05:00" });
  assert.deepEqual([...reportFor([earlyArrival, exactArrival], "2026-11-27", "10:30").guestIds], ["exact"]);
  assert.deepEqual([...reportFor([earlyArrival, exactArrival], "2026-11-26", "10:30").guestIds], ["early"]);
});

test("room turnover separates the old guests' settlement from the new guest's tariff", () => {
  const oldGuests = ["old-1", "old-2"].map((id) => reportGuest(id, {
    status: "checked_out",
    checkInAt: "2026-11-26T10:00:00+05:00",
    checkOutAt: "2026-11-27T10:45:00+05:00",
    dailyRate: 250000,
    payments: [{ amount: 250000, type: "karta", createdAt: "2026-11-27T10:40:00+05:00" }],
  }));
  const result = reportFor([...oldGuests, reportGuest("new", { dailyRate: 400000 })]);
  assert.equal(result.guestCount, 1);
  assert.equal(result.guests.length, 1);
  assert.equal(result.guests[0].unitDailyRate, 400000);
  assert.equal(result.guests[0].card, 0);
  assert.equal(result.guests[0].openingDebt, 0);
  assert.equal(result.guests[0].closingDebt, 400000);
});

test("different guest tariffs are shown separately and a room is counted once", () => {
  const result = reportFor([reportGuest("first"), reportGuest("second", { dailyRate: 400000 })]);
  assert.equal(result.occupiedRooms, 1);
  assert.equal(result.guests.length, 2);
  assert.deepEqual(result.guests.map((row) => row.unitDailyRate), [300000, 400000]);
  assert.equal(result.debtors, 2);
});

test("debtors count individuals, preserving separate debt and prepayment in one room", () => {
  const result = reportFor([
    reportGuest("debtor-1"),
    reportGuest("debtor-2"),
    reportGuest("prepaid", { payments: [{ amount: 500000, type: "click", createdAt: "2026-11-27T10:00:00+05:00" }] }),
  ]);
  assert.equal(result.guests.length, 1);
  assert.equal(result.debtors, 2);
  assert.equal(result.guests[0].closingDebt, 600000);
  assert.equal(result.guests[0].closingPrepayment, 200000);
});

test("VIP guests and explicitly free tariff days still count as staying guests", () => {
  const result = reportFor([
    reportGuest("vip", { vip: true }),
    reportGuest("free", { dailyRates: [{ day: 1, amount: 0 }] }),
    reportGuest("zero-base", { dailyRate: 0, room: { _id: "free-room", prices: { oddiy: 500000 } } }),
  ]);
  assert.equal(result.guestCount, 3);
  assert.equal(result.debtors, 0);
  assert.equal(result.guests.reduce((sum, row) => sum + row.dailyRate, 0), 0);
});

test("next morning's checkout payment closes the arrival day's balance", () => {
  const guest = reportGuest("overnight", {
    checkInAt: "2026-11-27T17:23:00+05:00",
    checkOutAt: "2026-11-28T13:00:00+05:00",
    status: "checked_out",
    payments: [{ amount: 300000, type: "naqd", createdAt: "2026-11-28T10:45:00+05:00" }],
  });
  const previous = reportFor([guest]);
  assert.equal(previous.guests[0].cash, 300000);
  assert.equal(previous.guests[0].closingDebt, 0);
  assert.equal(reportFor([guest], "2026-11-28").guestCount, 0);
  assert.equal(getGuestPaymentReportDay(guest, guest.payments[0], {
    checkinTime: "09:00", checkoutTime: "13:00",
  }).format("YYYY-MM-DD"), "2026-11-27");
});

test("checkout cutoff is inclusive and later payments belong to the next report", () => {
  const guest = reportGuest("boundary");
  const settings = { checkinTime: "09:00", checkoutTime: "13:00" };
  for (const [at, expected] of [
    ["2026-11-28T08:59:59+05:00", "2026-11-27"],
    ["2026-11-28T09:00:00+05:00", "2026-11-27"],
    ["2026-11-28T13:00:00+05:00", "2026-11-27"],
    ["2026-11-28T13:00:00.001+05:00", "2026-11-28"],
  ]) {
    assert.equal(getGuestPaymentReportDay(guest, { createdAt: at }, settings).format("YYYY-MM-DD"), expected);
  }
});

test("a continuing guest's morning payment is carried once into the next opening balance", () => {
  const guest = reportGuest("long-stay", {
    checkInAt: "2026-11-25T17:23:00+05:00",
    stayDays: 5, billableDays: 5,
    payments: [{ amount: 300000, type: "click", createdAt: "2026-11-28T10:45:00+05:00" }],
  });
  const previous = reportFor([guest]).guests[0];
  const current = reportFor([guest], "2026-11-28").guests[0];
  assert.equal(previous.click, 300000);
  assert.equal(current.click, 0);
  assert.equal(previous.closingDebt, current.openingDebt);
  assert.equal(previous.closingPrepayment, current.openingPrepayment);
});

test("morning room turnover assigns each guest's payment to their own stay day", () => {
  const previous = reportGuest("previous", {
    status: "checked_out", checkOutAt: "2026-11-28T10:45:00+05:00",
    payments: [{ amount: 300000, type: "karta", createdAt: "2026-11-28T10:40:00+05:00" }],
  });
  const current = reportGuest("current", {
    checkInAt: "2026-11-28T10:50:00+05:00", dailyRate: 400000,
    payments: [{ amount: 400000, type: "naqd", createdAt: "2026-11-28T10:55:00+05:00" }],
  });
  const day27 = reportFor([previous, current]);
  const day28 = reportFor([previous, current], "2026-11-28");
  assert.equal(day27.guestCount, 1);
  assert.equal(day28.guestCount, 1);
  assert.equal(day27.guests[0].card, 300000);
  assert.equal(day28.guests[0].cash, 400000);
  assert.equal(day27.guests[0].closingDebt + day28.guests[0].closingDebt, 0);
});

test("payment allocation respects changed hotel times", () => {
  const guest = reportGuest("custom-times", { checkInAt: "2026-11-27T11:00:00+05:00" });
  const settings = { checkinTime: "10:30", checkoutTime: "15:20" };
  assert.equal(getGuestPaymentReportDay(guest, {
    createdAt: "2026-11-28T15:20:00+05:00",
  }, settings).format("YYYY-MM-DD"), "2026-11-27");
  assert.equal(getGuestPaymentReportDay(guest, {
    createdAt: "2026-11-28T15:20:00.001+05:00",
  }, settings).format("YYYY-MM-DD"), "2026-11-28");
});

test("deposits, late settlements, and invalid timestamps do not become a previous night's payment", () => {
  const settings = { checkinTime: "09:00", checkoutTime: "13:00" };
  const deposit = reportGuest("deposit", { status: "booked", checkInAt: "2026-11-29T10:00:00+05:00" });
  const late = reportGuest("late", { status: "checked_out", checkInAt: "2026-11-25T10:00:00+05:00", checkOutAt: "2026-11-26T12:00:00+05:00" });
  for (const guest of [deposit, late]) {
    assert.equal(getGuestPaymentReportDay(guest, { createdAt: "2026-11-28T10:45:00+05:00" }, settings).format("YYYY-MM-DD"), "2026-11-28");
  }
  assert.equal(getGuestPaymentReportDay(late, {}, settings), null);
  assert.equal(getGuestPaymentReportDay(late, { createdAt: "invalid" }, settings), null);
});

test("daily API morning payments appear once across two reports and match guest balances", async (t) => {
  const Guest = require("../model/Guest");
  const Room = require("../model/Room");
  const Expense = require("../model/Expense");
  const HallBooking = require("../model/HallBooking");
  const Setting = require("../model/Setting");
  const chain = (value) => ({ select() { return this; }, sort() { return this; }, populate() { return this; }, async lean() { return value; } });
  const previous = reportGuest("previous", {
    checkInAt: "2026-08-23T17:23:00+05:00", status: "checked_out",
    checkOutAt: "2026-08-24T13:00:00+05:00",
    payments: [
      { amount: 250000, type: "naqd", createdAt: "2026-08-24T10:45:00+05:00" },
      { amount: 50000, type: "karta", createdAt: "2026-08-24T13:00:00+05:00" },
      { amount: 20000, type: "click", createdAt: "2026-08-24T13:00:00.001+05:00" },
    ],
  });
  const current = reportGuest("current", {
    checkInAt: "2026-08-24T10:00:00+05:00", dailyRate: 400000,
    payments: [{ amount: 400000, type: "naqd", createdAt: "2026-08-24T10:30:00+05:00" }],
  });
  const guests = [previous, current];
  t.mock.method(Setting, "findOne", () => chain({ checkinTime: "09:00", checkoutTime: "13:00" }));
  t.mock.method(Guest, "find", (filter) => chain(guests.filter((guest) => new Date(guest.checkInAt) < filter.checkInAt.$lt)));
  t.mock.method(Guest, "aggregate", async (pipeline) => {
    if (pipeline[0].$unwind !== "$payments") return [];
    const window = pipeline[1].$match["payments.createdAt"];
    assert.ok(window.$lte);
    return guests.flatMap((guest) => guest.payments
      .filter((payment) => new Date(payment.createdAt) >= window.$gte && new Date(payment.createdAt) <= window.$lte)
      .map((payment) => ({ ...payment, guest, guestId: guest._id })));
  });
  t.mock.method(HallBooking, "aggregate", async () => []);
  t.mock.method(Expense, "find", () => chain([]));
  t.mock.method(Guest, "countDocuments", async () => 1);
  t.mock.method(Room, "countDocuments", async () => 9);
  const run = async (date) => {
    let result;
    const res = { status(code) { assert.equal(code, 200); return this; }, json(body) { result = body.innerData; } };
    await getDailyReport({ query: { date } }, res);
    return result;
  };
  const day23 = await run("2026-08-23");
  const day24 = await run("2026-08-24");
  assert.equal(day23.revenue.total, 300000);
  assert.equal(day23.guests[0].cash, 250000);
  assert.equal(day23.guests[0].card, 50000);
  assert.equal(day23.guests[0].closingDebt, 0);
  assert.equal(day24.revenue.total, 420000);
  assert.equal(day24.guests[0].cash, 400000);
  assert.equal(day23.revenue.total + day24.revenue.total, 720000);
  assert.equal(day23.period.checkoutTime, "13:00");
  assert.equal(moment(day23.period.end).tz(timezone).format("YYYY-MM-DD HH:mm"), "2026-08-24 13:00");
});

test("daily endpoint retains checkout and late payments without adding those guests to the list", async (t) => {
  const Guest = require("../model/Guest");
  const Room = require("../model/Room");
  const Expense = require("../model/Expense");
  const HallBooking = require("../model/HallBooking");
  const Setting = require("../model/Setting");
  const chain = (value) => ({ select() { return this; }, sort() { return this; }, populate() { return this; }, async lean() { return value; } });
  const candidates = [
    reportGuest("current", { checkInAt: "2026-08-24T10:00:00+05:00", payments: [{ amount: 100000, type: "naqd", createdAt: "2026-08-24T11:00:00+05:00" }] }),
    reportGuest("left", { status: "checked_out", checkInAt: "2026-08-23T10:00:00+05:00", checkOutAt: "2026-08-24T10:45:00+05:00" }),
    reportGuest("late", { status: "checked_out", checkInAt: "2026-08-22T10:00:00+05:00", checkOutAt: "2026-08-23T10:45:00+05:00" }),
  ];
  const receipt = (guestId, amount, type = "naqd") => ({
    guestId, amount, type, source: guestId,
    guest: candidates.find((guest) => guest._id === guestId),
    createdAt: new Date("2026-08-24T11:00:00+05:00"),
  });
  t.mock.method(Setting, "findOne", () => chain({ checkinTime: "09:00", checkoutTime: "13:00" }));
  t.mock.method(Guest, "find", (filter) => {
    assert.ok(filter.checkInAt.$lt);
    // The old stay has already left the occupancy query; its receipt must survive.
    return chain(candidates.filter((guest) => guest._id !== "late"));
  });
  t.mock.method(Guest, "aggregate", async (pipeline) => pipeline[0].$unwind === "$payments"
    ? [receipt("current", 100000), receipt("left", 300000), receipt("late", 250000, "karta")]
    : []);
  t.mock.method(HallBooking, "aggregate", async () => [receipt(undefined, 50000, "bank")]);
  t.mock.method(Expense, "find", () => chain([]));
  t.mock.method(Guest, "countDocuments", async () => 1);
  t.mock.method(Room, "countDocuments", async () => 9);
  let payload;
  const res = { status(code) { assert.equal(code, 200); return this; }, json(body) { payload = body.innerData; } };
  await getDailyReport({ query: { date: "2026-08-24" } }, res);
  assert.equal(payload.operations.guests, 1);
  assert.equal(payload.operations.occupiedRooms, 1);
  assert.equal(payload.debt.debtors, 1);
  assert.equal(payload.otherPayments.length, 2);
  const visiblePayments = payload.guests.reduce((sum, row) => sum + row.cash + row.card + row.click + row.transfer, 0)
    + payload.otherPayments.reduce((sum, payment) => sum + payment.amount, 0);
  assert.equal(visiblePayments, 400000);
  assert.equal(visiblePayments, payload.revenue.total);
});
