const PAYMENT_TYPES = ["naqd", "karta", "click", "bank"];

const getOpenCashAmount = (transaction) =>
  Math.max(Number(transaction.amount || 0) - Number(transaction.allocatedAmount || 0), 0);

const invalidClosure = (message) => {
  const error = new Error(message);
  error.code = "CASH_CLOSE_INVALID";
  return error;
};

const planCashClosure = (transactions, requestedAmounts) => {
  const available = { naqd: 0, karta: 0, click: 0, bank: 0 };
  for (const transaction of transactions) {
    available[transaction.paymentType] += getOpenCashAmount(transaction);
  }
  const totals = { ...available, total: 0 };
  for (const type of PAYMENT_TYPES) {
    const amount = requestedAmounts === undefined ? available[type] : Number(requestedAmounts[type] ?? 0);
    if (!Number.isFinite(amount) || amount < 0 || amount > available[type]) {
      throw invalidClosure("Topshiriladigan summa kassadagi qoldiqdan oshmasligi kerak");
    }
    totals[type] = amount;
    totals.total += amount;
  }
  if (totals.total <= 0) throw invalidClosure("Topshiriladigan summa noldan katta bo'lishi kerak");

  const remaining = { ...totals };
  const allocations = [];
  for (const transaction of transactions) {
    const type = transaction.paymentType;
    const amount = Math.min(getOpenCashAmount(transaction), remaining[type]);
    if (amount <= 0) continue;
    allocations.push({ transaction: transaction._id, amount });
    remaining[type] -= amount;
  }
  return { totals, allocations };
};

// Preserve the original receipt; only its available and pending portions change.
const applyCashAllocation = (transaction, amount, action) => {
  const allocated = Number(transaction.allocatedAmount || 0);
  const pending = Number(transaction.pendingAmount || 0);
  if (action === "submit") {
    if (amount > getOpenCashAmount(transaction)) throw invalidClosure("Kassadagi qoldiq o'zgardi");
    transaction.allocatedAmount = allocated + amount;
    transaction.pendingAmount = pending + amount;
  } else {
    if (amount > pending || amount > allocated) throw new Error("Kassa topshirig'i summasi mos kelmadi");
    transaction.allocatedAmount = allocated - (action === "reject" ? amount : 0);
    transaction.pendingAmount = pending - amount;
  }
  transaction.status = getOpenCashAmount(transaction) > 0
    ? "open"
    : transaction.pendingAmount > 0 ? "submitted" : "approved";
};

module.exports = { getOpenCashAmount, planCashClosure, applyCashAllocation };
