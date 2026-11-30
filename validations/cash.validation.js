const objectIdPattern = "^[0-9a-fA-F]{24}$";

const closeCashSchema = {
  type: "object",
  required: ["countedCash"],
  additionalProperties: false,
  properties: {
    countedCash: { type: "number", minimum: 0 },
    amounts: {
      type: "object",
      additionalProperties: false,
      minProperties: 1,
      properties: {
        naqd: { type: "number", minimum: 0 },
        karta: { type: "number", minimum: 0 },
        click: { type: "number", minimum: 0 },
        bank: { type: "number", minimum: 0 },
      },
    },
    note: { type: "string", maxLength: 500 },
  },
};

const cashClosureIdParamsSchema = {
  type: "object",
  required: ["id"],
  additionalProperties: false,
  properties: {
    id: { type: "string", pattern: objectIdPattern },
  },
};

const decideCashClosureSchema = {
  type: "object",
  required: ["action"],
  additionalProperties: false,
  properties: {
    action: { type: "string", enum: ["approve", "reject"] },
    adminNote: { type: "string", maxLength: 500 },
  },
};

module.exports = {
  closeCashSchema,
  cashClosureIdParamsSchema,
  decideCashClosureSchema,
};
