const ReceiptCounter = require("../model/ReceiptCounter");

let collectionReady;

const ensureReceiptCounterCollection = async () => {
  if (!collectionReady) {
    collectionReady = ReceiptCounter.createCollection().catch((error) => {
      if (error.code !== 48 && error.codeName !== "NamespaceExists") throw error;
    });
  }
  try {
    await collectionReady;
  } catch (error) {
    collectionReady = null;
    throw error;
  }
};

const nextReceiptNumber = async (session) => {
  const counter = await ReceiptCounter.findOneAndUpdate(
    { _id: "guest-payment" },
    { $inc: { value: 1 } },
    { upsert: true, returnDocument: "after", setDefaultsOnInsert: false, session },
  );
  return Number(counter.value) + 99;
};

module.exports = { ensureReceiptCounterCollection, nextReceiptNumber };
