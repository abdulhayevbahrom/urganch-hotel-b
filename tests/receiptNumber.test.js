const test = require("node:test");
const assert = require("node:assert/strict");
const ReceiptCounter = require("../model/ReceiptCounter");
const { nextReceiptNumber } = require("../utils/receiptNumber");

test("payment receipt numbers begin at 100 and increment atomically", async (t) => {
  let value = 0;
  const session = {};
  t.mock.method(ReceiptCounter, "findOneAndUpdate", async (filter, update, options) => {
    assert.deepEqual(filter, { _id: "guest-payment" });
    assert.deepEqual(update, { $inc: { value: 1 } });
    assert.equal(options.session, session);
    assert.equal(options.upsert, true);
    assert.equal(options.setDefaultsOnInsert, false);
    return { value: ++value };
  });

  assert.equal(await nextReceiptNumber(session), 100);
  assert.equal(await nextReceiptNumber(session), 101);
});
