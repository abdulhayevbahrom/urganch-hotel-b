const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const CashTransaction = require("../model/CashTransaction");
const Expense = require("../model/Expense");
const Employee = require("../model/Employee");
const { createCashExpense } = require("../controllers/expense.controller");

const setup = (t, priorExpense = 0) => {
  const session = { async withTransaction(callback) { await callback(); }, endSession() {} };
  const receipt = new CashTransaction({ sourceType: "guest", sourceId: new mongoose.Types.ObjectId(), title: "To'lov", amount: 100000, paymentType: "naqd", cashier: { userId: "cashier" } });
  const expenses = priorExpense ? [new Expense({ title: "Avvalgi", category: "Boshqa", amount: priorExpense, paymentType: "naqd", cashRegister: true, createdBy: { userId: "cashier" } })] : [];
  const query = (value) => ({ sort() { return this; }, session(received) { assert.equal(received, session); return Promise.resolve(value); }, select() { return this; }, lean() { return Promise.resolve(value); } });
  t.mock.method(mongoose, "startSession", async () => session);
  t.mock.method(CashTransaction, "find", () => query([receipt]));
  t.mock.method(CashTransaction, "updateOne", async () => ({ modifiedCount: 1 }));
  t.mock.method(Expense, "find", () => query(expenses));
  t.mock.method(Expense, "create", async (rows, options) => {
    assert.equal(options.session, session);
    const docs = rows.map((row) => new Expense(row));
    for (const doc of docs) await doc.validate();
    expenses.push(...docs);
    return docs;
  });
  t.mock.method(Employee, "findById", () => query(null));
  const call = async (amount) => {
    let status, result;
    await createCashExpense({ admin: { id: "cashier", role: "kassir" }, body: { title: "Xo'jalik xarajati", category: "Xo'jalik", paymentType: "naqd", amount }, app: { get() {} } }, {
      status(code) { status = code; return this; }, json(value) { result = value; },
    });
    return { status, ...result };
  };
  return { call, expenses };
};

test("cashier expense is recorded in the cash register", async (t) => {
  const app = setup(t, 20000);
  const result = await app.call(30000);
  assert.equal(result.status, 201);
  assert.equal(result.innerData.cashRegister, true);
  assert.equal(app.expenses.length, 2);
});

test("cashier cannot spend more than the remaining cash", async (t) => {
  const app = setup(t, 20000);
  const result = await app.call(80001);
  assert.equal(result.status, 400);
  assert.equal(app.expenses.length, 1);
});
