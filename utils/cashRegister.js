const CashTransaction = require("../model/CashTransaction");
const { ensureReceiptCounterCollection, nextReceiptNumber } = require("./receiptNumber");

const buildCashActor = (user = {}) => ({
  userId: String(user.id || ""),
  role: String(user.role || ""),
  login: String(user.login || ""),
  firstname: String(user.firstname || ""),
  lastname: String(user.lastname || ""),
});

const isCashierUser = (user = {}) =>
  String(user.role || "").toLowerCase().trim() === "kassir";

const recordCashTransaction = async ({
  user,
  sourceType,
  sourceId,
  sourcePaymentIndex = null,
  title,
  amount,
  paymentType,
  paidAt = new Date(),
  note = "",
  session = null,
}) => {
  if (!user?.id || !isCashierUser(user)) return null;
  const payload = {
    sourceType,
    sourceId,
    sourcePaymentIndex,
    title: String(title || "").trim() || "To'lov",
    amount: Number(amount || 0),
    paymentType: String(paymentType || "naqd"),
    paidAt,
    note: String(note || "").trim(),
    cashier: buildCashActor(user),
  };

  if (sourcePaymentIndex === null || sourcePaymentIndex === undefined) {
    const docs = await CashTransaction.create([payload], { session });
    return docs[0];
  }

  return CashTransaction.findOneAndUpdate(
    { sourceType, sourceId, sourcePaymentIndex },
    { $setOnInsert: payload },
    { upsert: true, returnDocument: "after", setDefaultsOnInsert: true, session },
  );
};

const createWithInitialCashPayments = async ({ model, documents, user, sourceType, title }) => {
  if (!documents.some((doc) => doc.payments?.length)) {
    return model.insertMany(documents, { ordered: true });
  }

  if (sourceType === "guest") await ensureReceiptCounterCollection();
  return model.db.transaction(async (session) => {
    if (sourceType === "guest") {
      for (const document of documents) {
        for (const payment of document.payments || []) {
          payment.receiptNumber = await nextReceiptNumber(session);
        }
      }
    }
    const created = await model.insertMany(documents, { ordered: true, session });
    if (!isCashierUser(user)) return created;
    for (const doc of created) {
      const payment = doc.payments[0];
      if (!payment) continue;
      await recordCashTransaction({
        user,
        sourceType,
        sourceId: doc._id,
        sourcePaymentIndex: 0,
        title: title(doc),
        amount: payment.amount,
        paymentType: payment.type,
        paidAt: payment.createdAt,
        note: payment.note,
        session,
      });
    }
    return created;
  });
};

const updateCashTransaction = async ({
  sourceType,
  sourceId,
  sourcePaymentIndex,
  amount,
  paymentType,
  paidAt,
  note,
  session = null,
}) => {
  const transaction = await CashTransaction.findOne({
    sourceType,
    sourceId,
    sourcePaymentIndex,
  }).session(session);
  if (!transaction) return null;
  if (transaction.status !== "open" || Number(transaction.allocatedAmount || 0) > 0) {
    const error = new Error("Topshirilgan yoki tasdiqlangan to'lovni o'zgartirib bo'lmaydi");
    error.code = "CASH_TRANSACTION_LOCKED";
    throw error;
  }
  transaction.amount = Number(amount || 0);
  transaction.paymentType = String(paymentType || "naqd");
  if (paidAt) transaction.paidAt = paidAt;
  transaction.note = String(note || "").trim();
  await transaction.save({ session });
  return transaction;
};

module.exports = {
  buildCashActor,
  isCashierUser,
  recordCashTransaction,
  createWithInitialCashPayments,
  updateCashTransaction,
};
