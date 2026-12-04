const moment = require("moment-timezone");
const Guest = require("../model/Guest");
const Expense = require("../model/Expense");
const Room = require("../model/Room");
const Employee = require("../model/Employee");
const Service = require("../model/Service");
const VipRequest = require("../model/VipRequest");
const HallBooking = require("../model/HallBooking");
const response = require("../utils/response");
const { getDailyRateForDay, getLodgingTotal } = require("../utils/guestDailyRates");
const { getHotelSettings, parseTime } = require("../utils/hotelSettings");

const TIMEZONE = process.env.APP_TIMEZONE || "Asia/Tashkent";
const DATE_PATTERN = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

const getReportDay = (dateQuery) => {
  const value = String(dateQuery || "");
  if (!DATE_PATTERN.test(value)) return null;

  const day = moment.tz(value, "YYYY-MM-DD", true, TIMEZONE);
  return day.isValid() && day.format("YYYY-MM-DD") === value ? day : null;
};

const compareRoomRows = (a, b) => {
  const korpusA = String(a?.korpus || "").trim();
  const korpusB = String(b?.korpus || "").trim();
  const korpusCompare = korpusA.localeCompare(korpusB, "uz", {
    numeric: true,
    sensitivity: "base",
  });
  if (korpusCompare !== 0) return korpusCompare;

  const roomA = String(a?.roomNumber || "").trim();
  const roomB = String(b?.roomNumber || "").trim();
  const roomNumericA = Number(roomA);
  const roomNumericB = Number(roomB);
  const roomAIsNumeric = Number.isFinite(roomNumericA) && roomA !== "";
  const roomBIsNumeric = Number.isFinite(roomNumericB) && roomB !== "";
  if (roomAIsNumeric && roomBIsNumeric && roomNumericA !== roomNumericB) {
    return roomNumericA - roomNumericB;
  }

  return roomA.localeCompare(roomB, "uz", {
    numeric: true,
    sensitivity: "base",
  });
};

const splitBalance = (balance) => ({
  prepayment: Math.max(0, balance),
  debt: Math.max(0, -balance),
});

const getDailyReportRange = (
  day,
  checkinTime = "09:00",
  endTime = checkinTime,
) => {
  const checkin = parseTime(checkinTime);
  const end = parseTime(endTime);
  return {
    start: day
      .clone()
      .hour(checkin.hour)
      .minute(checkin.minute)
      .second(0)
      .millisecond(0)
      .toDate(),
    end: day
      .clone()
      .add(1, "day")
      .hour(end.hour)
      .minute(end.minute)
      .second(0)
      .millisecond(0)
      .toDate(),
  };
};

const getDailyGuestStayState = ({ guest, reportDay, checkinTime }) => {
  const checkin = parseTime(checkinTime);
  const dayStart = reportDay.clone().startOf("day")
    .hour(checkin.hour).minute(checkin.minute);
  const checkInDay = moment(guest.checkInAt || dayStart).tz(TIMEZONE);
  const checkInDayStart = checkInDay.clone().startOf("day")
    .hour(checkin.hour).minute(checkin.minute);
  if (checkInDay.isBefore(checkInDayStart)) checkInDay.subtract(1, "day");
  const stayDayIndex = reportDay.clone().startOf("day")
    .diff(checkInDay.startOf("day"), "day");
  const finalBillableDays = Number(guest.billableDays || guest.stayDays) > 0
    ? Number(guest.billableDays || guest.stayDays)
    : Infinity;
  const isBillableDay = stayDayIndex >= 0 && stayDayIndex < finalBillableDays &&
    ["active", "checked_out"].includes(guest.status) &&
    (!guest.checkOutAt || new Date(guest.checkOutAt) > dayStart.toDate());
  return { stayDayIndex, finalBillableDays, isBillableDay };
};

const getGuestPaymentReportDay = (guest, payment, { checkinTime, checkoutTime }) => {
  if (!payment.createdAt) return null;
  const createdAt = new Date(payment.createdAt);
  if (Number.isNaN(createdAt.getTime())) return null;
  const paidAt = moment(createdAt).tz(TIMEZONE);
  const calendarDay = paidAt.clone().startOf("day");
  const checkin = parseTime(checkinTime);
  const checkout = parseTime(checkoutTime);
  const checkinAt = calendarDay.clone().hour(checkin.hour).minute(checkin.minute);
  const checkoutAt = calendarDay.clone().hour(checkout.hour).minute(checkout.minute);
  const reportDay = calendarDay.clone();
  if (paidAt.isBefore(checkinAt)) reportDay.subtract(1, "day");

  // During the overlap, an existing stay settles yesterday until checkout time.
  // A new arrival (or a late payment for an older stay) belongs to today's report.
  if (paidAt.isSameOrAfter(checkinAt) && paidAt.isSameOrBefore(checkoutAt)) {
    const previousDay = calendarDay.clone().subtract(1, "day");
    if (getDailyGuestStayState({ guest, reportDay: previousDay, checkinTime }).isBillableDay) {
      return previousDay;
    }
  }
  return reportDay;
};

const calculateDailyGuestBalance = ({
  guest, reportDay, dayStart, nextDayStart, dailyRate,
  checkinTime = moment(dayStart).tz(TIMEZONE).format("HH:mm"),
  checkoutTime = moment(nextDayStart).tz(TIMEZONE).format("HH:mm"),
}) => {
  const { stayDayIndex, finalBillableDays, isBillableDay } = getDailyGuestStayState({
    guest, reportDay, checkinTime,
  });
  const previousBillableDays = Math.max(0, stayDayIndex);
  const payments = (guest.payments || []).reduce(
    (totals, payment) => {
      const paymentDay = getGuestPaymentReportDay(guest, payment, { checkinTime, checkoutTime });
      const amount = Number(payment.amount || 0);
      if (!paymentDay || paymentDay.isAfter(reportDay, "day")) return totals;

      if (paymentDay.isBefore(reportDay, "day")) {
        totals.beforeDay += amount;
        return totals;
      }

      const type = String(payment.type || "").toLowerCase();
      if (type === "naqd" || type === "cash") totals.cash += amount;
      else if (type === "karta" || type === "card") totals.card += amount;
      else if (type === "click") totals.click += amount;
      else if (type === "bank" || type === "transfer") totals.transfer += amount;
      return totals;
    },
    { beforeDay: 0, cash: 0, card: 0, click: 0, transfer: 0 },
  );

  const billableGuest = { ...guest, dailyRate };
  const priorChargedDays = Math.min(previousBillableDays, finalBillableDays);
  const currentDayRate = guest.vip || previousBillableDays >= finalBillableDays
    ? 0
    : getDailyRateForDay(billableGuest, previousBillableDays + 1);
  const previousLodgingAmount = !guest.vip && priorChargedDays
    ? getLodgingTotal(billableGuest, priorChargedDays)
    : 0;
  const opening = splitBalance(payments.beforeDay - previousLodgingAmount);
  const todayPayments =
    payments.cash + payments.card + payments.click + payments.transfer;
  const closing = splitBalance(
    opening.prepayment - opening.debt + todayPayments - currentDayRate,
  );

  return { opening, closing, payments, currentDayRate, isBillableDay };
};

const buildDailyReportGuestRows = (candidates, context) => {
  const rooms = new Map();
  const guestIds = new Set();
  const occupiedRoomIds = new Set();
  let guestCount = 0;
  let debtors = 0;
  for (const guest of candidates) {
    const room = guest.room || {};
    const balance = calculateDailyGuestBalance({
      ...context,
      guest,
      dailyRate: Number(guest.dailyRate ?? room.prices?.oddiy ?? 0),
    });
    if (!balance.isBillableDay) continue;

    guestIds.add(String(guest._id));
    occupiedRoomIds.add(String(room._id || guest.room));
    guestCount += 1;
    if (balance.closing.debt > 0) debtors += 1;
    const organization = String(guest.organization || "").trim();
    const organizationInn = String(guest.organizationInn || "").trim();
    // Different tariffs and organizations need distinct rows, never an average.
    const key = JSON.stringify([String(room._id), balance.currentDayRate, organization, organizationInn]);
    if (!rooms.has(key)) {
      rooms.set(key, {
        rowId: key,
        roomId: room._id,
        roomNumber: room.roomNumber || "-",
        floor: room.floor || "-",
        korpus: room.korpus || "-",
        organization,
        organizationInn,
        guestCount: 0,
        unitDailyRate: balance.currentDayRate,
        dailyRate: 0,
        openingPrepayment: 0,
        openingDebt: 0,
        cash: 0,
        card: 0,
        click: 0,
        transfer: 0,
        fullName: [],
        closingPrepayment: 0,
        closingDebt: 0,
      });
    }
    const row = rooms.get(key);
    row.guestCount += 1;
    row.dailyRate += balance.currentDayRate;
    row.openingPrepayment += balance.opening.prepayment;
    row.openingDebt += balance.opening.debt;
    row.cash += balance.payments.cash;
    row.card += balance.payments.card;
    row.click += balance.payments.click;
    row.transfer += balance.payments.transfer;
    row.closingPrepayment += balance.closing.prepayment;
    row.closingDebt += balance.closing.debt;
    row.fullName.push(`${guest.firstname || ""} ${guest.lastname || ""}`.trim());
  }
  return {
    guests: [...rooms.values()].map((row) => ({
      ...row,
      fullName: row.fullName.filter(Boolean).join("\n"),
    })).sort(compareRoomRows),
    guestIds,
    guestCount,
    debtors,
    occupiedRooms: occupiedRoomIds.size,
  };
};

const getDailyActiveGuestFilter = ({ dayStart, nextDayStart }) => ({
  checkInAt: { $lt: nextDayStart },
  $or: [
    { status: "active" },
    // Occupancy intervals are half-open: a checkout exactly at dayStart
    // belongs to the previous operational day, not the new one.
    { status: "checked_out", checkOutAt: { $gt: dayStart } },
  ],
});

const getReportsSummary = async (req, res) => {
  try {
    const defaultMonth = moment.tz(TIMEZONE).startOf("month");
    const fromDay = req.query.from
      ? getReportDay(req.query.from)
      : defaultMonth.clone();
    const toDay = req.query.to
      ? getReportDay(req.query.to)
      : defaultMonth.clone().endOf("month").startOf("day");
    if (!fromDay || !toDay) {
      return response.error(res, "Sanalar YYYY-MM-DD formatida bo'lishi kerak");
    }
    if (fromDay.isAfter(toDay, "day")) {
      return response.error(
        res,
        "Boshlanish sanasi tugash sanasidan keyin bo'lishi mumkin emas",
      );
    }

    const hotelSettings = await getHotelSettings();
    // Summary totals use calendar dates, like the dashboard monthly totals.
    const reportStart = fromDay.clone().startOf("day").toDate();
    const reportEnd = toDay.clone().add(1, "day").startOf("day").toDate();

    const [paymentsAgg = {}, expensesAgg = {}, roomStatusAgg = {}, bookingStats = {}, hallStats = {}, servicesAgg = {}, guestStats = {}, blacklistedCount, vipPendingCount, loyalGuestsCount, activeEmployees, activeServices, arrivalsAgg = {}] =
      await Promise.all([
        Guest.aggregate([
          { $unwind: "$payments" },
          {
            $match: {
              "payments.createdAt": {
                $gte: reportStart,
                $lt: reportEnd,
              },
            },
          },
          {
            $lookup: {
              from: "rooms",
              localField: "room",
              foreignField: "_id",
              as: "roomDoc",
            },
          },
          {
            $unwind: {
              path: "$roomDoc",
              preserveNullAndEmptyArrays: true,
            },
          },
          {
            $facet: {
              totals: [
                {
                  $group: {
                    _id: null,
                    count: { $sum: 1 },
                    totalAmount: { $sum: { $ifNull: ["$payments.amount", 0] } },
                  },
                },
              ],
              byRoom: [
                {
                  $group: {
                    _id: "$roomDoc.roomNumber",
                    totalAmount: { $sum: { $ifNull: ["$payments.amount", 0] } },
                  },
                },
                { $sort: { totalAmount: -1 } },
              ],
              byCategory: [
                {
                  $group: {
                    _id: "$roomDoc.category",
                    totalAmount: { $sum: { $ifNull: ["$payments.amount", 0] } },
                  },
                },
                { $sort: { totalAmount: -1 } },
              ],
              byPaymentType: [
                {
                  $group: {
                    _id: "$payments.type",
                    totalAmount: { $sum: { $ifNull: ["$payments.amount", 0] } },
                  },
                },
              ],
            },
          },
        ]).then((result) => result?.[0] || {}),
        Expense.aggregate([
          {
            $match: {
              spentAt: {
                $gte: reportStart,
                $lt: reportEnd,
              },
            },
          },
          {
            $facet: {
              totals: [
                {
                  $group: {
                    _id: null,
                    totalAmount: { $sum: { $ifNull: ["$amount", 0] } },
                    categoriesCount: { $addToSet: "$category" },
                  },
                },
              ],
            },
          },
        ]).then((result) => result?.[0] || {}),
        Room.aggregate([
          {
            $group: {
              _id: "$status",
              count: { $sum: 1 },
            },
          },
          {
            $group: {
              _id: null,
              total: { $sum: "$count" },
              byStatus: {
                $push: {
                  k: "$_id",
                  v: "$count",
                },
              },
            },
          },
          {
            $project: {
              _id: 0,
              total: 1,
              byStatus: { $arrayToObject: "$byStatus" },
            },
          },
        ]).then((result) => result?.[0] || {}),
        Guest.aggregate([
          {
            $facet: {
              booked: [
                {
                  $match: {
                    status: { $ne: "cancelled" },
                    bookedForAt: {
                      $gte: reportStart,
                      $lt: reportEnd,
                    },
                  },
                },
                { $count: "count" },
              ],
              overdue: [
                {
                  $match: {
                    status: "active",
                    checkInAt: { $gte: reportStart, $lt: reportEnd },
                    checkoutDueAt: { $lt: new Date() },
                  },
                },
                {
                  $group: {
                    _id: null,
                    count: { $sum: 1 },
                    totalDebt: { $sum: { $ifNull: ["$debtAmount", 0] } },
                  },
                },
              ],
            },
          },
        ]).then((result) => result?.[0] || {}),
        HallBooking.aggregate([
          {
            $match: {
              startDate: { $gte: reportStart, $lt: reportEnd },
              status: { $ne: "canceled" },
            },
          },
          {
            $group: {
              _id: null,
              count: { $sum: 1 },
              totalAmount: { $sum: { $ifNull: ["$totalAmount", 0] } },
              totalDebt: { $sum: { $ifNull: ["$debtAmount", 0] } },
            },
          },
        ]).then((result) => result?.[0] || {}),
        Guest.aggregate([
          { $unwind: "$services" },
          {
            $match: {
              "services.usedAt": {
                $gte: reportStart,
                $lt: reportEnd,
              },
            },
          },
          {
            $group: {
              _id: null,
              count: { $sum: 1 },
              totalAmount: { $sum: { $ifNull: ["$services.totalAmount", 0] } },
            },
          },
        ]).then((result) => result?.[0] || {}),
        Guest.aggregate([
          {
            $facet: {
              arrived: [
                {
                  $match: {
                    checkInAt: {
                      $gte: reportStart,
                      $lt: reportEnd,
                    },
                  },
                },
                { $count: "count" },
              ],
              left: [
                {
                  $match: {
                    checkOutAt: {
                      $gte: reportStart,
                      $lt: reportEnd,
                    },
                  },
                },
                { $count: "count" },
              ],
              debtors: [
                {
                  $match: {
                    debtAmount: { $gt: 0 },
                    checkInAt: { $lt: reportEnd },
                    $or: [
                      { checkOutAt: null },
                      { checkOutAt: { $gte: reportStart } },
                    ],
                  },
                },
                {
                  $group: {
                    _id: null,
                    count: { $sum: 1 },
                    totalDebt: { $sum: { $ifNull: ["$debtAmount", 0] } },
                    over7Days: {
                      $sum: {
                        $cond: [
                          {
                            $lt: [
                              "$checkInAt",
                              moment(reportEnd).subtract(7, "days").toDate(),
                            ],
                          },
                          1,
                          0,
                        ],
                      },
                    },
                  },
                },
              ],
              vip: [
                { $match: { vip: true } },
                { $count: "count" },
              ],
            },
          },
        ]).then((result) => result?.[0] || {}),
        Guest.countDocuments({ isBlacklisted: true }),
        VipRequest.countDocuments({ status: "pending" }),
        Guest.aggregate([
          {
            $group: {
              _id: "$passport",
              visits: { $sum: 1 },
              inRange: { $sum: { $cond: [{ $and: [
                { $gte: ["$checkInAt", reportStart] },
                { $lt: ["$checkInAt", reportEnd] },
                { $in: ["$status", ["active", "checked_out"]] },
              ] }, 1, 0] } },
            },
          },
          {
            $match: {
              _id: { $nin: [null, ""] },
              visits: { $gt: 1 },
              inRange: { $gt: 0 },
            },
          },
          { $count: "count" },
        ]).then((result) => Number(result?.[0]?.count || 0)),
        Employee.countDocuments({ isActive: true }),
        Service.countDocuments({ isActive: true }),
        Guest.aggregate([
          {
            $match: {
              checkInAt: { $gte: reportStart, $lt: reportEnd },
              status: { $in: ["active", "checked_out"] },
            },
          },
          {
            $facet: {
              totals: [{
                $group: {
                  _id: null,
                  guestCount: { $sum: 1 },
                  sales: { $sum: { $ifNull: ["$totalAmount", 0] } },
                  paid: { $sum: { $ifNull: ["$paidAmount", 0] } },
                  debt: { $sum: { $ifNull: ["$debtAmount", 0] } },
                  debtorCount: { $sum: { $cond: [{ $gt: ["$debtAmount", 0] }, 1, 0] } },
                  over7Days: { $sum: { $cond: [{ $and: [
                    { $gt: ["$debtAmount", 0] },
                    { $lt: ["$checkInAt", moment(reportEnd).subtract(7, "days").toDate()] },
                  ] }, 1, 0] } },
                  paymentCount: { $sum: { $size: { $ifNull: ["$payments", []] } } },
                },
              }],
              paymentMethods: [
                { $unwind: "$payments" },
                { $group: { _id: "$payments.type", amount: { $sum: "$payments.amount" } } },
              ],
              byRoom: [
                { $group: { _id: "$room", sales: { $sum: { $ifNull: ["$totalAmount", 0] } } } },
                { $lookup: { from: "rooms", localField: "_id", foreignField: "_id", as: "room" } },
                { $unwind: "$room" },
                { $project: { sales: 1, roomNumber: "$room.roomNumber" } },
                { $sort: { sales: -1 } },
              ],
              byCategory: [
                { $lookup: { from: "rooms", localField: "room", foreignField: "_id", as: "room" } },
                { $unwind: "$room" },
                { $group: { _id: "$room.category", sales: { $sum: { $ifNull: ["$totalAmount", 0] } } } },
                { $sort: { sales: -1 } },
              ],
              services: [
                { $unwind: "$services" },
                { $group: { _id: null, count: { $sum: 1 }, totalAmount: { $sum: "$services.totalAmount" } } },
              ],
              vip: [{ $match: { vip: true } }, { $count: "count" }],
              blacklist: [{ $match: { isBlacklisted: true } }, { $count: "count" }],
            },
          },
        ]).then((result) => result?.[0] || {}),
      ]);

    const paymentTotals = paymentsAgg?.totals?.[0] || {};
    const paymentMethods = (paymentsAgg?.byPaymentType || []).reduce(
      (totals, item) => {
        const type = String(item?._id || "").toLowerCase();
        const amount = Number(item?.totalAmount || 0);
        if (type === "naqd" || type === "cash") totals.cash += amount;
        else if (type === "karta" || type === "card") totals.card += amount;
        else if (type === "click") totals.click += amount;
        else if (type === "bank" || type === "transfer") totals.transfer += amount;
        return totals;
      },
      { cash: 0, card: 0, click: 0, transfer: 0 },
    );
    const topRoom = paymentsAgg?.byRoom?.[0] || {};
    const topCategory = paymentsAgg?.byCategory?.[0] || {};
    const expenseTotals = expensesAgg?.totals?.[0] || {};
    const occupiedRooms = Number(roomStatusAgg?.byStatus?.band || 0);
    const totalRooms = Number(roomStatusAgg?.total || 0);
    const occupancyPercent =
      totalRooms > 0
        ? Number(((occupiedRooms / totalRooms) * 100).toFixed(1))
        : 0;
    const bookedCount = Number(bookingStats?.booked?.[0]?.count || 0);
    const overdue = bookingStats?.overdue?.[0] || {};
    const arrivedCount = Number(guestStats?.arrived?.[0]?.count || 0);
    const leftCount = Number(guestStats?.left?.[0]?.count || 0);
    const debtors = guestStats?.debtors?.[0] || {};
    const arrivalsTotals = arrivalsAgg?.totals?.[0] || {};
    const arrivalsTopRoom = arrivalsAgg?.byRoom?.[0] || {};
    const arrivalsTopCategory = arrivalsAgg?.byCategory?.[0] || {};
    const arrivalsServices = arrivalsAgg?.services?.[0] || {};
    const arrivalsPaymentMethods = (arrivalsAgg?.paymentMethods || []).reduce((totals, item) => {
      const type = String(item?._id || "").toLowerCase();
      const amount = Number(item?.amount || 0);
      if (type === "naqd" || type === "cash") totals.cash += amount;
      else if (type === "karta" || type === "card") totals.card += amount;
      else if (type === "click") totals.click += amount;
      else if (type === "bank" || type === "transfer") totals.transfer += amount;
      return totals;
    }, { cash: 0, card: 0, click: 0, transfer: 0 });
    const vipCount = Number(guestStats?.vip?.[0]?.count || 0);

    return response.success(res, "Hisobotlar summary ma'lumotlari", {
      from: fromDay.format("YYYY-MM-DD"),
      to: toDay.format("YYYY-MM-DD"),
      rangeStart: reportStart,
      rangeEnd: reportEnd,
      checkinTime: hotelSettings.checkinTime,
      checkoutTime: hotelSettings.checkoutTime,
      timezone: TIMEZONE,
      generatedAt: new Date().toISOString(),
      arrivals: {
        guestCount: Number(arrivalsTotals.guestCount || 0),
        sales: Number(arrivalsTotals.sales || 0),
        paid: Number(arrivalsTotals.paid || 0),
        debt: Number(arrivalsTotals.debt || 0),
        debtorCount: Number(arrivalsTotals.debtorCount || 0),
        paymentCount: Number(arrivalsTotals.paymentCount || 0),
        paymentMethods: arrivalsPaymentMethods,
      },
      sections: {
        finance: {
          paymentRegistry: {
            count: Number(arrivalsTotals.paymentCount || 0),
            totalAmount: Number(arrivalsTotals.paid || 0),
          },
          paymentMethods: arrivalsPaymentMethods,
          roomRevenue: {
            activeRoomsCount: Number(arrivalsAgg?.byRoom?.length || 0),
            topRoomNumber: arrivalsTopRoom.roomNumber || "-",
            topRoomAmount: Number(arrivalsTopRoom.sales || 0),
          },
          categoryRevenue: {
            categoriesCount: Number(arrivalsAgg?.byCategory?.length || 0),
            topCategory: arrivalsTopCategory._id || "-",
            topCategoryAmount: Number(arrivalsTopCategory.sales || 0),
          },
          profitLoss: {
            revenue: Number(paymentTotals?.totalAmount || 0),
            expense: Number(expenseTotals?.totalAmount || 0),
            net:
              Number(paymentTotals?.totalAmount || 0) -
              Number(expenseTotals?.totalAmount || 0),
          },
          expenseBreakdown: {
            totalAmount: Number(expenseTotals?.totalAmount || 0),
            categoriesCount: Number(expenseTotals?.categoriesCount?.length || 0),
          },
        },
        operations: {
          occupancyHistory: {
            occupancyPercent,
            occupiedRooms,
            totalRooms,
          },
          bookings: {
            count: bookedCount,
          },
          checkoutDelays: {
            count: Number(overdue?.count || 0),
            totalDebt: Number(overdue?.totalDebt || 0),
          },
          hallBookings: {
            count: Number(hallStats?.count || 0),
            totalAmount: Number(hallStats?.totalAmount || 0),
            totalDebt: Number(hallStats?.totalDebt || 0),
          },
        },
        guests: {
          guestFlow: {
            arrived: Number(arrivalsTotals.guestCount || 0),
            left: leftCount,
          },
          debtAging: {
            count: Number(arrivalsTotals.debtorCount || 0),
            totalDebt: Number(arrivalsTotals.debt || 0),
            over7Days: Number(arrivalsTotals.over7Days || 0),
          },
          vipGuests: {
            count: Number(arrivalsAgg?.vip?.[0]?.count || 0),
            pendingRequests: Number(vipPendingCount || 0),
          },
          blacklist: {
            count: Number(arrivalsAgg?.blacklist?.[0]?.count || 0),
          },
          loyalGuests: {
            repeatGuests: Number(loyalGuestsCount || 0),
          },
        },
        extra: {
          servicesRevenue: {
            count: Number(arrivalsServices.count || 0),
            totalAmount: Number(arrivalsServices.totalAmount || 0),
            activeServices: Number(activeServices || 0),
          },
          employeeActivity: {
            activeEmployees: Number(activeEmployees || 0),
          },
        },
      },
    });
  } catch (error) {
    return response.serverError(res, error.message);
  }
};

const getDailyReport = async (req, res) => {
  try {
    const day = getReportDay(req.query.date);
    if (!day) {
      return response.error(res, "Sana YYYY-MM-DD formatida bo'lishi kerak");
    }

    const today = moment.tz(TIMEZONE).startOf("day");
    if (day.isAfter(today, "day")) {
      return response.error(res, "Kelajak sanasi uchun hisobot olib bo'lmaydi");
    }

    const hotelSettings = await getHotelSettings();
    const dailyReportRange = getDailyReportRange(
      day, hotelSettings.checkinTime, hotelSettings.checkoutTime,
    );
    const operationalRange = getDailyReportRange(day, hotelSettings.checkinTime);
    const dayStart = operationalRange.start;
    const nextDayStart = operationalRange.end;
    const paymentWindow = {
      $gte: dayStart,
      $lte: new Date(Math.max(dailyReportRange.end.getTime(), nextDayStart.getTime())),
    };

    const [guestPaymentCandidates, hallPaymentRows, expenses, servicesAgg, activeGuests, totalRooms] =
      await Promise.all([
        Guest.aggregate([
          { $unwind: "$payments" },
          { $match: { "payments.createdAt": paymentWindow } },
          { $lookup: { from: "rooms", localField: "room", foreignField: "_id", as: "roomDoc" } },
          { $unwind: { path: "$roomDoc", preserveNullAndEmptyArrays: true } },
          { $sort: { "payments.createdAt": 1 } },
          { $project: {
            _id: 0,
            guestId: "$_id",
            guest: {
              status: "$status",
              checkInAt: "$checkInAt",
              checkOutAt: "$checkOutAt",
              stayDays: "$stayDays",
              billableDays: "$billableDays",
            },
            amount: { $ifNull: ["$payments.amount", 0] },
            type: "$payments.type",
            createdAt: "$payments.createdAt",
            source: {
              $concat: [
                "Xona ", { $ifNull: ["$roomDoc.roomNumber", "-"] }, " - ",
                { $ifNull: ["$firstname", ""] }, " ", { $ifNull: ["$lastname", ""] },
              ],
            },
          } },
        ]),
        HallBooking.aggregate([
          { $unwind: "$payments" },
          { $match: { "payments.createdAt": { $gte: dayStart, $lt: nextDayStart } } },
          { $sort: { "payments.createdAt": 1 } },
          { $project: {
            _id: 0,
            amount: { $ifNull: ["$payments.amount", 0] },
            type: "$payments.type",
            createdAt: "$payments.createdAt",
            source: { $concat: [{ $ifNull: ["$hallName", "Zal"] }, " - ", { $ifNull: ["$eventName", ""] }] },
          } },
        ]),
        Expense.find({ spentAt: { $gte: dayStart, $lt: nextDayStart } })
          .select("title category amount paymentType spentAt")
          .sort({ spentAt: 1 })
          .lean(),
        Guest.aggregate([
          { $unwind: "$services" },
          { $match: { "services.usedAt": { $gte: dayStart, $lt: nextDayStart } } },
          { $group: { _id: null, totalAmount: { $sum: { $ifNull: ["$services.totalAmount", 0] } } } },
        ]).then((rows) => rows?.[0] || {}),
        Guest.find(getDailyActiveGuestFilter({ dayStart, nextDayStart }))
          .populate("room", "roomNumber floor korpus capacity activeGuestsCount category prices status")
          .select(
            "firstname lastname organization organizationInn room stayDays billableDays dailyRate dailyRates totalAmount paidAmount debtAmount payments status vip checkInAt checkOutAt checkoutDueAt",
          )
          .sort({ "room.roomNumber": 1, createdAt: 1 })
          .lean(),
        Room.countDocuments({ createdAt: { $lt: nextDayStart } }),
      ]);

    const guestPaymentRows = guestPaymentCandidates.filter((payment) => {
      const paymentDay = getGuestPaymentReportDay(payment.guest, payment, hotelSettings);
      return paymentDay?.isSame(day, "day");
    }).map(({ guest, ...payment }) => payment);
    const payments = [...guestPaymentRows, ...hallPaymentRows]
      .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
    const paymentTotals = payments.reduce(
      (totals, payment) => {
        const amount = Number(payment.amount || 0);
        totals.total += amount;
        totals[payment.type] = Number(totals[payment.type] || 0) + amount;
        return totals;
      },
      { total: 0, naqd: 0, karta: 0, click: 0, bank: 0 },
    );
    const expenseTotal = expenses.reduce((sum, item) => sum + Number(item.amount || 0), 0);
    const guestReport = buildDailyReportGuestRows(activeGuests, {
      reportDay: day, dayStart, nextDayStart,
      checkinTime: hotelSettings.checkinTime,
      checkoutTime: hotelSettings.checkoutTime,
    });
    const groupedGuestRows = guestReport.guests;
    const occupiedRooms = guestReport.occupiedRooms;
    const otherPayments = [
      ...guestPaymentRows.filter((payment) => !guestReport.guestIds.has(String(payment.guestId))),
      ...hallPaymentRows,
    ].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
    const arrivals = await Guest.countDocuments({ checkInAt: { $gte: dayStart, $lt: nextDayStart } });
    const departures = await Guest.countDocuments({ checkOutAt: { $gte: dayStart, $lt: nextDayStart } });

    return response.success(res, "Kunlik hisobot ma'lumotlari", {
      date: day.format("YYYY-MM-DD"),
      timezone: TIMEZONE,
      generatedAt: new Date().toISOString(),
      period: {
        start: dailyReportRange.start,
        end: dailyReportRange.end,
        checkinTime: hotelSettings.checkinTime,
        checkoutTime: hotelSettings.checkoutTime,
      },
      otherPayments,
      revenue: {
        total: paymentTotals.total,
        room: guestPaymentRows.reduce((sum, item) => sum + Number(item.amount || 0), 0),
        services: Number(servicesAgg.totalAmount || 0),
        hall: hallPaymentRows.reduce((sum, item) => sum + Number(item.amount || 0), 0),
      },
      expenses: {
        total: expenseTotal,
        items: expenses.map((item) => ({
          title: item.title,
          category: item.category,
          amount: Number(item.amount || 0),
          paymentType: item.paymentType,
        })),
      },
      balance: paymentTotals.total - expenseTotal,
      paymentTypes: {
        cash: paymentTotals.naqd,
        card: paymentTotals.karta,
        click: paymentTotals.click,
        transfer: paymentTotals.bank,
      },
      operations: {
        occupiedRooms,
        availableRooms: Math.max(0, Number(totalRooms || 0) - occupiedRooms),
        arrivals,
        departures,
        guests: guestReport.guestCount,
      },
      debt: {
        debtors: guestReport.debtors,
        total: groupedGuestRows.reduce((sum, row) => sum + row.closingDebt, 0),
      },
      guests: groupedGuestRows,
    });
  } catch (error) {
    return response.serverError(res, error.message);
  }
};

module.exports = {
  calculateDailyGuestBalance,
  getGuestPaymentReportDay,
  buildDailyReportGuestRows,
  getDailyReportRange,
  getDailyActiveGuestFilter,
  getDailyReport,
  getReportsSummary,
};
