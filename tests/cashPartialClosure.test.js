const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const CashTransaction = require("../model/CashTransaction");
const CashClosure = require("../model/CashClosure");
const Expense = require("../model/Expense");
const Guest = require("../model/Guest");
const { closeCash, decideCashClosure, getCashSummary } = require("../controllers/cash.controller");
const { updateCashTransaction } = require("../utils/cashRegister");
const { getOpenCashAmount, planCashClosure } = require("../utils/cashClosure");
const validate = require("../middleware/validate.middleware");
const { closeCashSchema } = require("../validations/cash.validation");

const cashier = { id: "cashier", role: "kassir", firstname: "Kassir" };
const owner = { id: "owner", role: "owner" };

const setup = (t, payments = [{ amount: 100000, paymentType: "naqd" }], expenseAmounts = []) => {
  const transactions = payments.map((payment, index) => new CashTransaction({
    sourceType: "guest", sourceId: new mongoose.Types.ObjectId(), sourcePaymentIndex: 0,
    title: `Receipt ${index}`, cashier: { userId: cashier.id }, paidAt: new Date(2026, 10, 1 + index),
    ...payment,
  }));
  const closures = [];
  const expenses = expenseAmounts.map((amount) => new Expense({ title: "Xarajat", category: "Boshqa", amount, paymentType: "naqd", cashRegister: true, cashStatus: "open", createdBy: { userId: cashier.id } }));
  const session = { async withTransaction(callback) { await callback(); }, endSession() {} };
  const match = (doc, filter) => Object.entries(filter).every(([key, value]) => {
    const actual = key === "cashier.userId" ? doc.cashier.userId : key === "createdBy.userId" ? doc.createdBy?.userId : doc[key];
    return String(actual) === String(value);
  });
  const query = (value) => ({
    sort() { return this; }, skip() { return this; }, limit() { return this; },
    select() { return this; }, populate() { return this; },
    async session(received) { assert.equal(received, session); return value; },
    async lean() { return Array.isArray(value) ? value.map((doc) => doc.toObject ? doc.toObject() : doc) : value; },
  });
  t.mock.method(mongoose, "startSession", async () => session);
  for (const model of [CashTransaction, CashClosure]) {
    t.mock.method(model.prototype, "save", async function (options) {
      assert.equal(options.session, session);
      await this.validate();
      return this;
    });
  }
  t.mock.method(CashTransaction, "find", (filter) => query(transactions.filter((doc) => match(doc, filter))));
  t.mock.method(CashTransaction, "findOne", (filter) => query(transactions.find((doc) => match(doc, filter))));
  t.mock.method(CashTransaction, "findById", (id) => query(transactions.find((doc) => String(doc._id) === String(id))));
  t.mock.method(CashTransaction, "aggregate", async (pipeline) => {
    if (!pipeline[1].$set) return [{ total: transactions.reduce((sum, doc) => sum + Number(doc.amount), 0) }];
    assert.ok(pipeline[1].$set.amount.$subtract, "open totals must subtract allocated amounts");
    const docs = transactions.filter((doc) => match(doc, pipeline[0].$match));
    const totals = { naqd: 0, karta: 0, click: 0, bank: 0, total: 0, count: docs.length };
    for (const doc of docs) { totals[doc.paymentType] += getOpenCashAmount(doc); totals.total += getOpenCashAmount(doc); }
    return [totals];
  });
  t.mock.method(CashClosure, "create", async (docs, options) => {
    assert.equal(options.session, session);
    const closure = new CashClosure(docs[0]);
    await closure.validate();
    closures.push(closure);
    return [closure];
  });
  t.mock.method(CashClosure, "findById", (id) => query(closures.find((doc) => String(doc._id) === String(id))));
  t.mock.method(CashClosure, "find", (filter) => query(closures.filter((doc) => match(doc, filter))));
  t.mock.method(CashClosure, "aggregate", async () => ["submitted", "approved"].map((status) => ({
    _id: status,
    total: closures.filter((doc) => doc.status === status).reduce((sum, doc) => sum + Number(doc.totals.total), 0),
  })));
  t.mock.method(Expense, "find", (filter) => query(expenses.filter((doc) => match(doc, filter))));
  t.mock.method(Expense, "aggregate", async () => [{ total: expenses.reduce((sum, doc) => sum + Number(doc.amount), 0) }]);
  t.mock.method(Expense, "updateMany", async (filter, update, options) => {
    assert.equal(options.session, session);
    let count = 0;
    for (const doc of expenses) {
      if (!filter._id.$in.some((id) => String(id) === String(doc._id))) continue;
      if (filter.cashStatus !== doc.cashStatus) continue;
      for (const [key, value] of Object.entries(update.$set)) doc[key] = value;
      count++;
    }
    return { modifiedCount: count };
  });
  t.mock.method(Guest, "find", () => query([]));
  const call = async (controller, body = {}, admin = cashier, params = {}) => {
    let status, result;
    await controller({ body, admin, params, query: {}, app: { get() {} } }, {
      status(code) { status = code; return this; }, json(data) { result = data; },
    });
    return { status, ...result };
  };
  return {
    transactions, closures, expenses, session, call,
    close: (amounts, countedCash = amounts?.naqd || 0) => call(closeCash, { amounts, countedCash }),
    decide: (closure, action) => call(decideCashClosure, { action }, owner, { id: closure._id }),
    summary: () => call(getCashSummary),
  };
};

test("100000 receipt can be closed for 30000, leaving 70000 available after approval", async (t) => {
  const app = setup(t);
  const result = await app.close({ naqd: 30000 });
  assert.equal(result.status, 200);
  assert.equal(result.innerData.totals.total, 30000);
  assert.equal(result.innerData.difference, 0);
  assert.equal(app.transactions[0].amount, 100000);
  assert.equal(app.transactions[0].allocatedAmount, 30000);
  assert.equal(app.transactions[0].pendingAmount, 30000);
  assert.equal(app.transactions[0].status, "open");
  let summary = (await app.summary()).innerData;
  assert.equal(summary.open.totals.total, 70000);
  assert.equal(summary.open.transactions[0].amount, 70000);
  assert.equal((await app.decide(app.closures[0], "approve")).status, 200);
  summary = (await app.summary()).innerData;
  assert.equal(summary.open.totals.naqd, 70000);
  assert.equal(app.transactions[0].pendingAmount, 0);
  assert.equal((await app.close({ naqd: 70000 })).status, 200);
  assert.equal(app.transactions[0].status, "submitted");
  assert.equal((await app.decide(app.closures[1], "approve")).status, 200);
  assert.equal(app.transactions[0].status, "approved");
  assert.equal((await app.summary()).innerData.open.totals.total, 0);
});

test("cash expense reduces balance and follows closure approval", async (t) => {
  const app = setup(t, [{ amount: 100000, paymentType: "naqd" }], [20000]);
  let summary = (await app.summary()).innerData;
  assert.equal(summary.open.income.total, 100000);
  assert.equal(summary.open.spent.total, 20000);
  assert.equal(summary.open.totals.total, 80000);
  const result = await app.close({ naqd: 30000 }, 30000);
  assert.equal(result.status, 200);
  assert.equal(result.innerData.totals.total, 30000);
  assert.equal(app.transactions[0].allocatedAmount, 50000);
  assert.equal(app.expenses[0].cashStatus, "submitted");
  summary = (await app.summary()).innerData;
  assert.equal(summary.open.totals.total, 50000);
  assert.equal(summary.lifetime.pending, 30000);
  assert.equal(summary.lifetime.approved, 0);
  assert.equal((await app.decide(app.closures[0], "approve")).status, 200);
  assert.equal(app.expenses[0].cashStatus, "approved");
  summary = (await app.summary()).innerData;
  assert.equal(summary.open.totals.total, 50000);
  assert.equal(summary.lifetime.pending, 0);
  assert.equal(summary.lifetime.approved, 30000);
});

test("rejected closure restores its cash expense and available balance", async (t) => {
  const app = setup(t, [{ amount: 100000, paymentType: "naqd" }], [20000]);
  assert.equal((await app.close({ naqd: 30000 }, 30000)).status, 200);
  assert.equal((await app.decide(app.closures[0], "reject")).status, 200);
  assert.equal(app.expenses[0].cashStatus, "open");
  assert.equal((await app.summary()).innerData.open.totals.total, 80000);
});

test("rejecting a partial closure restores only its own portion once", async (t) => {
  const app = setup(t);
  await app.close({ naqd: 30000 });
  await app.close({ naqd: 20000 });
  assert.equal((await app.summary()).innerData.open.totals.total, 50000);
  await app.decide(app.closures[1], "approve");
  await app.decide(app.closures[0], "reject");
  assert.equal((await app.summary()).innerData.open.totals.total, 80000);
  assert.equal(app.transactions[0].allocatedAmount, 20000);
  assert.equal(app.transactions[0].pendingAmount, 0);
  assert.equal((await app.decide(app.closures[0], "reject")).status, 400);
  assert.equal((await app.summary()).innerData.open.totals.total, 80000);
});

test("multiple pending portions stay submitted until all portions are approved", async (t) => {
  const app = setup(t);
  await app.close({ naqd: 30000 });
  await app.close({ naqd: 70000 });
  await app.decide(app.closures[1], "approve");
  assert.equal(app.transactions[0].status, "submitted");
  assert.equal(app.transactions[0].pendingAmount, 30000);
  await app.decide(app.closures[0], "approve");
  assert.equal(app.transactions[0].status, "approved");
});

test("partial amounts are independent for cash, card, Click and bank", async (t) => {
  const app = setup(t, [
    { amount: 100000, paymentType: "naqd" }, { amount: 200000, paymentType: "karta" },
    { amount: 300000, paymentType: "click" }, { amount: 400000, paymentType: "bank" },
  ]);
  const result = await app.close({ naqd: 30000, karta: 50000, click: 0, bank: 400000 });
  assert.equal(result.status, 200);
  assert.deepEqual(result.innerData.totals.toObject(), { naqd: 30000, karta: 50000, click: 0, bank: 400000, total: 480000 });
  assert.equal(result.innerData.transactionCount, 3);
  const summary = (await app.summary()).innerData;
  assert.deepEqual(summary.open.totals, { naqd: 70000, karta: 150000, click: 300000, bank: 0, total: 520000 });
  assert.equal(app.transactions.length, 4, "receipts are never split or duplicated");
});

test("closing across receipts preserves original amounts, dates and source payment indexes", async (t) => {
  const app = setup(t, [{ amount: 50000, paymentType: "naqd" }, { amount: 70000, paymentType: "naqd" }]);
  const dates = app.transactions.map((doc) => doc.paidAt.toISOString());
  const result = await app.close({ naqd: 80000 });
  assert.deepEqual(result.innerData.allocations.map((item) => item.amount), [50000, 30000]);
  assert.deepEqual(app.transactions.map((doc) => doc.amount), [50000, 70000]);
  assert.deepEqual(app.transactions.map((doc) => doc.sourcePaymentIndex), [0, 0]);
  assert.deepEqual(app.transactions.map((doc) => doc.paidAt.toISOString()), dates);
  assert.equal((await app.summary()).innerData.open.totals.total, 40000);
});

test("invalid or excessive closures never consume the remaining balance", async (t) => {
  const app = setup(t);
  for (const amounts of [{ naqd: 100001 }, { karta: 1 }, { naqd: -1 }, { naqd: NaN }, { naqd: 0 }]) {
    if (Number.isNaN(amounts.naqd)) {
      assert.throws(() => planCashClosure(app.transactions, amounts), { code: "CASH_CLOSE_INVALID" });
    } else {
      assert.equal((await app.close(amounts)).status, 400);
    }
    assert.equal(app.closures.length, 0);
    assert.equal(app.transactions[0].allocatedAmount, 0);
  }
  await app.close({ naqd: 30000 });
  assert.equal((await app.close({ naqd: 80000 })).status, 400);
  assert.equal(app.transactions[0].allocatedAmount, 30000);
});

test("legacy close requests still close the full balance and record counted cash differences", async (t) => {
  const app = setup(t);
  const result = await app.call(closeCash, { countedCash: 99000 });
  assert.equal(result.status, 200);
  assert.equal(result.innerData.totals.total, 100000);
  assert.equal(result.innerData.difference, -1000);
  assert.equal(app.transactions[0].status, "submitted");
});

test("legacy closures can still be approved or rejected", async (t) => {
  const app = setup(t);
  const closure = new CashClosure({ cashier: { userId: cashier.id }, totals: { naqd: 100000, total: 100000 } });
  app.closures.push(closure);
  app.transactions[0].status = "submitted";
  app.transactions[0].closure = closure._id;
  t.mock.method(CashTransaction, "updateMany", async (filter, update, options) => {
    assert.equal(String(filter.closure), String(closure._id));
    assert.equal(options.session, app.session);
    Object.assign(app.transactions[0], update.$set);
  });
  await app.decide(closure, "reject");
  assert.equal(app.transactions[0].status, "open");
  assert.equal((await app.summary()).innerData.open.totals.total, 100000);
});

test("a partially submitted receipt is locked for edits until its closure is rejected", async (t) => {
  const app = setup(t);
  const transaction = app.transactions[0];
  const update = { sourceType: "guest", sourceId: transaction.sourceId, sourcePaymentIndex: 0, amount: 90000, paymentType: "naqd", session: app.session };
  await app.close({ naqd: 30000 });
  await assert.rejects(updateCashTransaction(update), { code: "CASH_TRANSACTION_LOCKED" });
  assert.equal(transaction.amount, 100000);
  await app.decide(app.closures[0], "reject");
  await updateCashTransaction(update);
  assert.equal(transaction.amount, 90000);
});

test("only the cashier can submit a closure", async (t) => {
  const app = setup(t);
  assert.equal((await app.call(closeCash, { countedCash: 100000 }, owner)).status, 403);
  assert.equal(app.closures.length, 0);
});

test("close request validation accepts per-method amounts and rejects invalid values", () => {
  const middleware = validate(closeCashSchema);
  for (const [amounts, valid] of [[{ naqd: 30000, karta: 0 }, true], [{ naqd: -1 }, false], [{}, false], [null, false]]) {
    let accepted = false, status;
    middleware({ body: { countedCash: 30000, amounts } }, {
      status(code) { status = code; return this; }, json() {},
    }, () => { accepted = true; });
    assert.equal(accepted, valid);
    if (!valid) assert.equal(status, 400);
  }
});
