const createExpenseSchema = {
  type: "object",
  additionalProperties: false,
  required: ["title", "category", "amount", "paymentType"],
  properties: {
    title: { type: "string", minLength: 2 },
    category: { type: "string", minLength: 2 },
    amount: { type: "number", minimum: 1 },
    paymentType: { type: "string", enum: ["naqd", "karta", "bank", "click"] },
    spentAt: { type: "string" },
    note: { type: "string" },
  },
};

const createCashExpenseSchema = {
  ...createExpenseSchema,
  properties: {
    ...createExpenseSchema.properties,
    category: { type: "string", enum: ["Oylik", "Xo'jalik", "Ta'mirlash", "Boshqa"] },
    employeeId: { type: "string", pattern: "^[0-9a-fA-F]{24}$" },
    month: { type: "string", pattern: "^\\d{4}-\\d{2}$" },
  },
};

const updateExpenseSchema = {
  type: "object",
  additionalProperties: false,
  minProperties: 1,
  properties: {
    title: { type: "string", minLength: 2 },
    category: { type: "string", minLength: 2 },
    amount: { type: "number", minimum: 1 },
    paymentType: { type: "string", enum: ["naqd", "karta", "bank", "click"] },
    spentAt: { type: "string" },
    note: { type: "string" },
  },
};

const expenseIdParamsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id"],
  properties: {
    id: { type: "string", pattern: "^[0-9a-fA-F]{24}$" },
  },
};

const deleteExpensesBulkSchema = {
  type: "object",
  additionalProperties: false,
  required: ["ids"],
  properties: {
    ids: {
      type: "array",
      minItems: 1,
      maxItems: 100,
      uniqueItems: true,
      items: { type: "string", pattern: "^[0-9a-fA-F]{24}$" },
    },
  },
};

module.exports = {
  createExpenseSchema,
  createCashExpenseSchema,
  updateExpenseSchema,
  expenseIdParamsSchema,
  deleteExpensesBulkSchema,
};
