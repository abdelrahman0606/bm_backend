const { decimal, sum, ZERO } = require("./money");

/**
 * What a trade document's figures are, as arithmetic.
 *
 * Kept apart from the services, and free of mongoose and of the database, for
 * the same reason `money.js` is: this is where the mistakes that matter would
 * live. An invoice total that is a hundredth out, a tax that was added to a
 * discounted line instead of a discounted line's tax, an inclusive price that
 * was treated as exclusive — none of those are caught by a test that needs a
 * replica set to run. Every rule below is a pure function of its arguments and
 * is exercised directly by the unit tests.
 *
 * Two decisions worth naming, because they are decisions and not conventions:
 *
 *  1. **Each line is rounded, and the document is the sum of rounded lines.**
 *     The alternative — summing exact lines and rounding once — produces a
 *     total that does not equal the column above it, and a customer reading
 *     the invoice adds the column.
 *  2. **The discount comes off before the tax.** Tax is charged on what is
 *     actually being paid for. A tax computed on the pre-discount price would
 *     overstate what is owed to the tax authority, which is the kind of error
 *     that is found years later by somebody who is not amused.
 */

/** A percentage as a fraction of 100, exactly. */
const _rate = (percent) => decimal(percent).dividedBy(100, 12);

/**
 * One line's net, tax and total.
 *
 * `taxMode` decides what `unitPrice` means. Under `exclusive` the price is
 * before tax and the tax is added; under `inclusive` the price already
 * contains the tax, which is then extracted from it rather than added to it —
 * a 100 line at 15 % inclusive is 86.96 net and 13.04 tax, not 115.
 */
const computeLine = (raw, { precision, taxMode = "exclusive" }) => {
  const quantity = decimal(raw.quantity === undefined || raw.quantity === null || raw.quantity === "" ? 1 : raw.quantity);
  const unitPrice = decimal(raw.unitPrice);
  const discountPercent = decimal(raw.discountPercent);
  const taxPercent = decimal(raw.taxPercent);

  const gross = quantity.times(unitPrice);
  const discount = gross.times(_rate(discountPercent));
  const afterDiscount = gross.minus(discount);

  let net;
  let tax;

  if (taxMode === "inclusive") {
    // The line total is what it says on the price list; the tax is inside it.
    const divisor = decimal(1).plus(_rate(taxPercent));
    net = afterDiscount.dividedBy(divisor, precision + 6).round(precision);
    tax = afterDiscount.round(precision).minus(net);
  } else {
    net = afterDiscount.round(precision);
    tax = net.times(_rate(taxPercent)).round(precision);
  }

  return {
    quantity,
    unitPrice,
    discountPercent,
    taxPercent,
    discount: discount.round(precision),
    net,
    tax,
    total: net.plus(tax),
  };
};

/**
 * Every line computed, and the document totals they add up to.
 *
 * Returns exact [Decimal]s, not strings: the caller stores them and the
 * caller's caller formats them. Nothing here turns an amount into a Number.
 */
const computeDocument = ({ lines, precision, taxMode = "exclusive" }) => {
  const computed = (lines || []).map((raw, index) => {
    const figures = computeLine(raw, { precision, taxMode });
    return { lineNo: index + 1, raw, ...figures };
  });

  const subtotal = sum(computed.map((line) => line.net));
  const discountTotal = sum(computed.map((line) => line.discount));
  const taxTotal = sum(computed.map((line) => line.tax));

  return {
    lines: computed,
    subtotal,
    discountTotal,
    taxTotal,
    total: subtotal.plus(taxTotal),
  };
};

/**
 * What a document's status is, given what has been allocated against it.
 *
 * Derived, never set: a document is "paid" because the payments add up, and
 * the only way to change that is to record or reverse a payment. `paid` is
 * reached on the exact amount, so a document 0.01 short stays
 * `partiallyPaid` and shows up in the ageing report — which is the correct
 * behaviour, however annoying, because somebody has to decide whether to
 * write that cent off.
 */
const statusForSettlement = ({ total, paid }) => {
  const outstanding = decimal(total).minus(decimal(paid));
  if (decimal(paid).isZero()) return "open";
  if (outstanding.isZero() || outstanding.isNegative()) return "paid";
  return "partiallyPaid";
};

/** What is still owed on a document. Never negative in a report. */
const amountDue = ({ total, paid }) => {
  const due = decimal(total).minus(decimal(paid));
  return due.isNegative() ? ZERO : due;
};

/**
 * Which ageing bucket a document falls in.
 *
 * `daysOverdue` of 0 or less is the "current" bucket — not yet due — and the
 * boundaries are inclusive at the top, so with the default 30/60/90 a
 * document 30 days overdue is in "1-30" rather than starting the next bucket.
 */
const agingBucketOf = (daysOverdue, buckets) => {
  if (daysOverdue <= 0) return "current";

  let lower = 1;
  for (const edge of buckets) {
    if (daysOverdue <= edge) return `${lower}-${edge}`;
    lower = edge + 1;
  }
  return `${lower}+`;
};

/** The bucket names a report has columns for, in order. */
const agingBucketNames = (buckets) => {
  const names = ["current"];
  let lower = 1;
  for (const edge of buckets) {
    names.push(`${lower}-${edge}`);
    lower = edge + 1;
  }
  names.push(`${lower}+`);
  return names;
};

/** Whole days between two dates, counted in UTC so a timezone cannot shift it. */
const daysBetween = (from, to) => {
  const a = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate());
  const b = Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate());
  return Math.round((b - a) / 86400000);
};

module.exports = {
  computeLine,
  computeDocument,
  statusForSettlement,
  amountDue,
  agingBucketOf,
  agingBucketNames,
  daysBetween,
};
