const NumberSequence = require("../models/numberSequenceModel");
const { SEQUENCE_KEYS } = require("../accountingConstants");
const ApiError = require("../../../utils/apiError");

/**
 * Allocates document numbers.
 *
 * The allocation is one atomic `findOneAndUpdate` with `$inc` and `upsert`,
 * which is what makes it correct under concurrency: two simultaneous posts
 * get two different numbers because the increment happens inside the
 * database, not in this process. A read-then-write here would hand both of
 * them `JE-000041` and the unique index on the document would then fail one
 * of them for a reason that has nothing to do with what the user did.
 */

/** The default shape of each sequence, used when one is created on demand. */
const DEFAULTS = Object.freeze({
  journalEntry: { prefix: "JE-", padding: 5, resetPolicy: "yearly" },
  account: { prefix: "", padding: 4, resetPolicy: "never" },
  invoice: { prefix: "INV-", padding: 5, resetPolicy: "yearly" },
  creditNote: { prefix: "CN-", padding: 5, resetPolicy: "yearly" },
  expense: { prefix: "EXP-", padding: 5, resetPolicy: "yearly" },
  purchaseBill: { prefix: "BILL-", padding: 5, resetPolicy: "yearly" },
  payment: { prefix: "PAY-", padding: 5, resetPolicy: "yearly" },
  payrollRun: { prefix: "PR-", padding: 4, resetPolicy: "yearly" },
  bankTransaction: { prefix: "BT-", padding: 6, resetPolicy: "yearly" },
});

const _pad = (value, width) => String(value).padStart(width, "0");

/** The reset window a date belongs to, under a policy. */
const periodKeyFor = (resetPolicy, date) => {
  const at = new Date(date);
  if (resetPolicy === "yearly") return String(at.getUTCFullYear());
  if (resetPolicy === "monthly") {
    return `${at.getUTCFullYear()}-${_pad(at.getUTCMonth() + 1, 2)}`;
  }
  return "";
};

/**
 * The next number for `key`, allocated and committed.
 *
 * `date` decides which reset window the number comes from, so a document
 * dated in December gets December's number even if it is entered in January.
 */
const next = async (companyId, key, date = new Date(), { session } = {}) => {
  if (!SEQUENCE_KEYS.includes(key)) {
    throw new ApiError(`Unknown numbering sequence: ${key}`, 400);
  }

  const defaults = DEFAULTS[key] || { prefix: "", padding: 5, resetPolicy: "yearly" };

  // The policy of an existing sequence wins over the default, so a company
  // that configured `never` does not get a yearly reset the first January
  // after. Read without a session: it is a configuration read, and the
  // allocation below is atomic regardless of what it returns.
  const configured = await NumberSequence.findOne({ companyId, key }).lean();
  const resetPolicy = configured ? configured.resetPolicy : defaults.resetPolicy;
  const periodKey = periodKeyFor(resetPolicy, date);

  const allocated = await NumberSequence.findOneAndUpdate(
    { companyId, key, periodKey },
    {
      $inc: { nextValue: 1 },
      $setOnInsert: {
        companyId,
        key,
        periodKey,
        prefix: configured ? configured.prefix : defaults.prefix,
        suffix: configured ? configured.suffix : "",
        padding: configured ? configured.padding : defaults.padding,
        resetPolicy,
      },
    },
    {
      new: false,
      upsert: true,
      setDefaultsOnInsert: true,
      ...(session ? { session } : {}),
    }
  );

  // `new: false` returns the document as it was, so the number to use is the
  // `nextValue` before the increment — and on an upsert there was no
  // document, so the first number is 1.
  const value = allocated ? allocated.nextValue : 1;
  const prefix = allocated ? allocated.prefix : (configured ? configured.prefix : defaults.prefix);
  const suffix = allocated ? allocated.suffix : "";
  const padding = allocated ? allocated.padding : (configured ? configured.padding : defaults.padding);

  const window = periodKey ? `${periodKey}/` : "";
  return `${prefix}${window}${_pad(value, padding)}${suffix}`;
};

/** A company's sequences, for the settings screen. */
const list = (companyId) =>
  NumberSequence.find({ companyId }).sort({ key: 1, periodKey: -1 });

/**
 * Reconfigures a sequence's shape.
 *
 * `nextValue` is deliberately not settable here: moving a counter backwards
 * produces duplicate document numbers, and moving it forwards produces gaps
 * that look like deleted documents to an auditor. The prefix, padding and
 * reset policy are presentational and safe to change.
 */
const configure = async (companyId, key, { prefix, suffix, padding, resetPolicy }) => {
  if (!SEQUENCE_KEYS.includes(key)) {
    throw new ApiError(`Unknown numbering sequence: ${key}`, 400);
  }

  const update = {};
  if (prefix !== undefined) update.prefix = String(prefix).trim();
  if (suffix !== undefined) update.suffix = String(suffix).trim();
  if (padding !== undefined) update.padding = Number(padding);
  if (resetPolicy !== undefined) update.resetPolicy = resetPolicy;

  const sequences = await NumberSequence.updateMany(
    { companyId, key },
    { $set: update }
  );

  if (sequences.matchedCount === 0) {
    const defaults = DEFAULTS[key] || {};
    return NumberSequence.create({
      companyId,
      key,
      periodKey: periodKeyFor(update.resetPolicy || defaults.resetPolicy, new Date()),
      ...defaults,
      ...update,
    });
  }

  return NumberSequence.findOne({ companyId, key });
};

module.exports = { next, list, configure, periodKeyFor, DEFAULTS };
