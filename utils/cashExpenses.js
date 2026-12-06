const Expense = require("../model/Expense");

const TYPES = ["naqd", "karta", "click", "bank"];
const empty = () => ({ naqd: 0, karta: 0, click: 0, bank: 0, total: 0 });

const sumExpenses = (expenses) => expenses.reduce((totals, expense) => {
  const amount = Number(expense.amount || 0);
  totals[expense.paymentType] += amount;
  totals.total += amount;
  return totals;
}, empty());

const subtractTotals = (income, expenses) => {
  const result = empty();
  for (const type of TYPES) result[type] = Number(income[type] || 0) - Number(expenses[type] || 0);
  result.total = TYPES.reduce((sum, type) => sum + result[type], 0);
  return result;
};

const getOpenExpenses = (cashierId, session) => {
  const query = Expense.find({ cashRegister: true, cashStatus: "open", "createdBy.userId": String(cashierId) });
  return session ? query.session(session) : query;
};

module.exports = { TYPES, empty, sumExpenses, subtractTotals, getOpenExpenses };
