const Expense = require("../model/Expense");
const Employee = require("../model/Employee");
const response = require("../utils/response");
const mongoose = require("mongoose");
const CashTransaction = require("../model/CashTransaction");
const Payroll = require("../model/Payroll");
const { getOpenCashAmount } = require("../utils/cashClosure");
const { getOpenExpenses, sumExpenses } = require("../utils/cashExpenses");

const normalizeCategory = (value) => String(value || "").trim();

const buildCreatedBy = async (user) => {
  const actor = {
    userId: String(user?.id || ""),
    role: String(user?.role || ""),
    login: String(user?.login || ""),
    firstname: "",
    lastname: "",
  };

  if (!actor.userId) return actor;

  const employee = await Employee.findById(actor.userId)
    .select("firstname lastname")
    .lean();

  actor.firstname = String(employee?.firstname || "");
  actor.lastname = String(employee?.lastname || "");

  return actor;
};

const createExpense = async (req, res) => {
  try {
    const payload = { ...req.body };
    payload.category = normalizeCategory(payload.category);
    if (payload.spentAt) payload.spentAt = new Date(payload.spentAt);
    payload.createdBy = await buildCreatedBy(req.admin);

    const expense = await Expense.create(payload);
    return response.created(res, "Xarajat muvaffaqiyatli qo'shildi", expense);
  } catch (error) {
    return response.serverError(res, error.message);
  }
};

const createCashExpense = async (req, res) => {
  if (String(req.admin?.role || "").toLowerCase().trim() !== "kassir") {
    return response.forbidden(res, "Kassa xarajatini faqat kassir kiritishi mumkin");
  }
  const session = await mongoose.startSession();
  try {
    let expense;
    await session.withTransaction(async () => {
      const cashierId = String(req.admin.id);
      const [income, previousExpenses] = await Promise.all([
        CashTransaction.find({ status: "open", "cashier.userId": cashierId, paymentType: req.body.paymentType }).sort({ _id: 1 }).session(session),
        getOpenExpenses(cashierId, session),
      ]);
      const available = income.reduce((sum, item) => sum + getOpenCashAmount(item), 0) -
        Number(sumExpenses(previousExpenses)[req.body.paymentType] || 0);
      if (Number(req.body.amount) > available) {
        const error = new Error("Xarajat kassadagi qoldiqdan oshmasligi kerak");
        error.code = "INSUFFICIENT_CASH";
        throw error;
      }
      // Serializes spending and closing against the same open receipt.
      const locked = await CashTransaction.updateOne(
        { _id: income[0]?._id, status: "open" },
        { $inc: { __v: 1 } },
        { session },
      );
      if (!locked.modifiedCount) {
        const error = new Error("Kassa qoldig'i o'zgardi. Qayta urinib ko'ring");
        error.code = "INSUFFICIENT_CASH";
        throw error;
      }
      const isSalary = normalizeCategory(req.body.category) === "Oylik";
      let employee = null;
      if (isSalary) {
        if (!req.body.employeeId || !req.body.month) {
          const error = new Error("Oylik uchun xodim va oyni tanlang"); error.code = "INVALID_SALARY"; throw error;
        }
        employee = await Employee.findById(req.body.employeeId).session(session);
        if (!employee) { const error = new Error("Xodim topilmadi"); error.code = "INVALID_SALARY"; throw error; }
      } else if (req.body.employeeId || req.body.month) {
        const error = new Error("Xodim va oy faqat oylik uchun kiritiladi"); error.code = "INVALID_SALARY"; throw error;
      }
      const { employeeId, month, ...expenseInput } = req.body;
      const created = await Expense.create([{ ...expenseInput, category: normalizeCategory(req.body.category), spentAt: new Date(), createdBy: await buildCreatedBy(req.admin), cashRegister: true, cashStatus: "open" }], { session });
      expense = created[0];
      if (isSalary) {
        let payroll = await Payroll.findOne({ employee: employee._id, month }).session(session);
        if (!payroll) {
          const [year, monthNumber] = month.split("-").map(Number);
          const previous = new Date(Date.UTC(year, monthNumber - 2, 1));
          const previousMonth = `${previous.getUTCFullYear()}-${String(previous.getUTCMonth() + 1).padStart(2, "0")}`;
          const prior = await Payroll.findOne({ employee: employee._id, month: previousMonth }).session(session);
          const previousBalance = prior ? Number(prior.previousBalance || 0) + Number(prior.baseSalary || 0) + Number(prior.bonus || 0) - Number(prior.deduction || 0) - Number(prior.paidAmount || 0) : 0;
          payroll = new Payroll({ employee: employee._id, month, baseSalary: Number(employee.salary || 0), previousBalance, createdBy: expense.createdBy, actions: [] });
        }
        if (!payroll.actions.length) {
          if (Number(payroll.paidAmount || 0) > 0) payroll.actions.push({ type: "payment", amount: Number(payroll.paidAmount), paymentType: payroll.paymentType || "naqd", date: payroll.paidAt || new Date(), note: payroll.note || "" });
          if (Number(payroll.bonus || 0) > 0) payroll.actions.push({ type: "bonus", amount: Number(payroll.bonus), note: payroll.note || "" });
          if (Number(payroll.deduction || 0) > 0) payroll.actions.push({ type: "deduction", amount: Number(payroll.deduction), note: payroll.note || "" });
        }
        payroll.actions.push({ type: "payment", amount: Number(expense.amount), paymentType: expense.paymentType, date: expense.spentAt, note: expense.note, cashExpense: expense._id });
        payroll.paidAmount = payroll.actions.reduce((sum, action) => sum + (action.type === "payment" ? Number(action.amount || 0) : 0), 0);
        payroll.paymentType = expense.paymentType;
        payroll.paidAt = expense.spentAt;
        await payroll.save({ session });
      }
    });
    req.app.get("socket")?.emit("cash_updated", { reason: "cash_expense", cashierId: String(req.admin.id) });
    return response.created(res, "Kassa xarajati qo'shildi", expense);
  } catch (error) {
    if (["INSUFFICIENT_CASH", "INVALID_SALARY"].includes(error.code)) return response.error(res, error.message);
    return response.serverError(res, error.message);
  } finally {
    session.endSession();
  }
};

const getExpenses = async (req, res) => {
  try {
    const page = Math.max(Number(req.query.page || 1), 1);
    const limit = Math.min(Math.max(Number(req.query.limit || 20), 1), 100);
    const query = String(req.query.query || "").trim();
    const category = String(req.query.category || "").trim();
    const paymentType = String(req.query.paymentType || "").trim();
    const startDate = String(req.query.startDate || "").trim();
    const endDate = String(req.query.endDate || "").trim();

    const filter = {};

    if (query) {
      filter.$or = [
        { title: { $regex: query, $options: "i" } },
        { note: { $regex: query, $options: "i" } },
      ];
    }

    if (category) filter.category = category;
    if (paymentType) filter.paymentType = paymentType;

    if (startDate || endDate) {
      filter.spentAt = {};
      if (startDate) {
        const from = new Date(startDate);
        if (!Number.isNaN(from.getTime())) filter.spentAt.$gte = from;
      }
      if (endDate) {
        const to = new Date(endDate);
        if (!Number.isNaN(to.getTime())) {
          to.setHours(23, 59, 59, 999);
          filter.spentAt.$lte = to;
        }
      }
      if (Object.keys(filter.spentAt).length === 0) delete filter.spentAt;
    }

    const [items, total, summaryByCategory, summaryByPaymentType, categories] =
      await Promise.all([
      Expense.find(filter)
        .sort({ spentAt: -1, createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit),
      Expense.countDocuments(filter),
      Expense.aggregate([
        { $match: filter },
        {
          $group: {
            _id: "$category",
            totalAmount: { $sum: "$amount" },
          },
        },
      ]),
      Expense.aggregate([
        { $match: filter },
        {
          $group: {
            _id: "$paymentType",
            totalAmount: { $sum: "$amount" },
          },
        },
      ]),
      Expense.distinct("category"),
    ]);

    const totalAmount = summaryByCategory.reduce(
      (acc, item) => acc + Number(item.totalAmount || 0),
      0,
    );
    const byCategory = summaryByCategory.reduce((acc, item) => {
      acc[item._id] = Number(item.totalAmount || 0);
      return acc;
    }, {});
    const byPaymentType = summaryByPaymentType.reduce((acc, item) => {
      acc[item._id] = Number(item.totalAmount || 0);
      return acc;
    }, {});

    return response.success(res, "Xarajatlar ro'yxati", {
      items,
      categories: categories.filter(Boolean).sort((a, b) => a.localeCompare(b)),
      summary: {
        totalAmount,
        byCategory,
        byPaymentType,
      },
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(Math.ceil(total / limit), 1),
      },
    });
  } catch (error) {
    return response.serverError(res, error.message);
  }
};

const updateExpense = async (req, res) => {
  try {
    const current = await Expense.findById(req.params.id);
    if (current?.cashRegister) return response.error(res, "Kassa xarajati o'zgartirilmaydi");
    const updates = { ...req.body };
    if (updates.category) updates.category = normalizeCategory(updates.category);
    if (updates.spentAt) updates.spentAt = new Date(updates.spentAt);

    const expense = await Expense.findByIdAndUpdate(req.params.id, updates, {
      returnDocument: "after",
      runValidators: true,
    });
    if (!expense) return response.notFound(res, "Xarajat topilmadi");
    return response.success(res, "Xarajat yangilandi", expense);
  } catch (error) {
    return response.serverError(res, error.message);
  }
};

const deleteExpense = async (req, res) => {
  try {
    const current = await Expense.findById(req.params.id);
    if (current?.cashRegister) return response.error(res, "Kassa xarajati o'chirilmaydi");
    const expense = await Expense.findByIdAndDelete(req.params.id);
    if (!expense) return response.notFound(res, "Xarajat topilmadi");
    return response.success(res, "Xarajat o'chirildi");
  } catch (error) {
    return response.serverError(res, error.message);
  }
};

const deleteExpensesBulk = async (req, res) => {
  try {
    if (await Expense.exists({ _id: { $in: req.body.ids }, cashRegister: true })) return response.error(res, "Kassa xarajati o'chirilmaydi");
    const result = await Expense.deleteMany({ _id: { $in: req.body.ids } });
    return response.success(res, `${result.deletedCount || 0} ta xarajat o'chirildi`, {
      deletedCount: result.deletedCount || 0,
    });
  } catch (error) {
    return response.serverError(res, error.message);
  }
};

module.exports = {
  createExpense,
  createCashExpense,
  getExpenses,
  updateExpense,
  deleteExpense,
  deleteExpensesBulk,
};
