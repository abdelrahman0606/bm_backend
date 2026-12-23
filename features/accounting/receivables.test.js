const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const { decimal: d } = require("./money");
const constants = require("./accountingConstants");
const documentMath = require("./documentMath");
const issuedGuard = require("./models/issuedGuard");
const tradeDocumentService = require("./services/tradeDocumentService");
const paymentService = require("./services/paymentService");

/**
 * Receivables, payables and spending: the unit tests.
 *
 * Same discipline as the rest of the module's tests — no database. What is
 * exercised here is the arithmetic and the rules, which is where an invoice
 * goes wrong: a tax charged on the pre-discount price, a total that does not
 * equal the column above it, an inclusive price treated as exclusive, an
 * ageing bucket off by a day, a posted document that let itself be edited.
 *
 * The services' database paths — posting under a transaction, settling two
 * payments at once, replaying an idempotent post — are integration behaviour
 * and are not claimed as covered here.
 */

// ── Line and document arithmetic ────────────────────────────────────────────

test("a plain line: quantity times price, tax on top", () => {
  const line = documentMath.computeLine(
    { quantity: "3", unitPrice: "250", taxPercent: "15" },
    { precision: 2 }
  );

  assert.equal(line.net.toString(), "750.00");
  assert.equal(line.tax.toString(), "112.50");
  assert.equal(line.total.toString(), "862.50");
});

test("a missing quantity means one, not zero", () => {
  const line = documentMath.computeLine({ unitPrice: "99.99" }, { precision: 2 });
  assert.equal(line.net.toString(), "99.99");
});

test("the discount comes off before the tax, never after", () => {
  const line = documentMath.computeLine(
    { quantity: "1", unitPrice: "1000", discountPercent: "10", taxPercent: "15" },
    { precision: 2 }
  );

  // 1000 less 10 % is 900; 15 % of 900 is 135. Taxing the 1000 first would
  // give 150 and overstate what is owed to the tax authority by 15.
  assert.equal(line.discount.toString(), "100.00");
  assert.equal(line.net.toString(), "900.00");
  assert.equal(line.tax.toString(), "135.00");
  assert.equal(line.total.toString(), "1035.00");
});

test("an inclusive price contains its tax rather than attracting it", () => {
  const line = documentMath.computeLine(
    { quantity: "1", unitPrice: "100", taxPercent: "15" },
    { precision: 2, taxMode: "inclusive" }
  );

  // 100 inclusive of 15 % is 86.96 plus 13.04, and the two add back to 100 —
  // not to 115, which is what treating it as exclusive would charge.
  assert.equal(line.net.toString(), "86.96");
  assert.equal(line.tax.toString(), "13.04");
  assert.equal(line.total.toString(), "100.00");
});

test("the document total equals the column of line totals", () => {
  // Three lines that each need rounding. Summing exact lines and rounding
  // once would give a total the printed column does not add up to.
  const document = documentMath.computeDocument({
    lines: [
      { quantity: "3", unitPrice: "0.335", taxPercent: "14" },
      { quantity: "7", unitPrice: "1.015", taxPercent: "14" },
      { quantity: "1", unitPrice: "19.995", taxPercent: "14" },
    ],
    precision: 2,
  });

  const columnTotal = document.lines.reduce(
    (total, line) => total.plus(line.total),
    d("0")
  );
  assert.equal(document.total.toString(), columnTotal.toString());
  assert.equal(
    document.total.toString(),
    document.subtotal.plus(document.taxTotal).toString()
  );
});

test("a zero-tax document carries no tax at all", () => {
  const document = documentMath.computeDocument({
    lines: [{ quantity: "2", unitPrice: "500" }],
    precision: 2,
  });

  assert.equal(document.taxTotal.toString(), "0.00");
  assert.equal(document.total.toString(), "1000.00");
});

test("precision is the currency's, not two by habit", () => {
  const zeroDecimal = documentMath.computeDocument({
    lines: [{ quantity: "3", unitPrice: "333.4", taxPercent: "10" }],
    precision: 0,
  });
  assert.equal(zeroDecimal.subtotal.toString(), "1000");
  assert.equal(zeroDecimal.taxTotal.toString(), "100");

  const threeDecimal = documentMath.computeDocument({
    lines: [{ quantity: "1", unitPrice: "12.3456", taxPercent: "5" }],
    precision: 3,
  });
  assert.equal(threeDecimal.subtotal.toString(), "12.346");
  assert.equal(threeDecimal.taxTotal.toString(), "0.617");
});

// ── Settlement ──────────────────────────────────────────────────────────────

test("status follows what has been paid, and nothing else", () => {
  assert.equal(
    documentMath.statusForSettlement({ total: "1000", paid: "0" }),
    "open"
  );
  assert.equal(
    documentMath.statusForSettlement({ total: "1000", paid: "400" }),
    "partiallyPaid"
  );
  assert.equal(
    documentMath.statusForSettlement({ total: "1000", paid: "1000" }),
    "paid"
  );
});

test("a document a cent short is still partially paid", () => {
  // Annoying, and correct: somebody has to decide whether to write the cent
  // off, and a document that called itself paid would hide the decision.
  assert.equal(
    documentMath.statusForSettlement({ total: "1000.00", paid: "999.99" }),
    "partiallyPaid"
  );
  assert.equal(
    documentMath.amountDue({ total: "1000.00", paid: "999.99" }).toString(),
    "0.01"
  );
});

test("what is due is never reported as negative", () => {
  assert.equal(
    documentMath.amountDue({ total: "1000", paid: "1200" }).toString(),
    "0"
  );
});

// ── Ageing ──────────────────────────────────────────────────────────────────

test("ageing buckets are inclusive at the top", () => {
  const buckets = [30, 60, 90];

  assert.equal(documentMath.agingBucketOf(-5, buckets), "current");
  assert.equal(documentMath.agingBucketOf(0, buckets), "current");
  assert.equal(documentMath.agingBucketOf(1, buckets), "1-30");
  assert.equal(documentMath.agingBucketOf(30, buckets), "1-30");
  assert.equal(documentMath.agingBucketOf(31, buckets), "31-60");
  assert.equal(documentMath.agingBucketOf(60, buckets), "31-60");
  assert.equal(documentMath.agingBucketOf(91, buckets), "91+");
  assert.equal(documentMath.agingBucketOf(900, buckets), "91+");
});

test("the bucket names are the columns, in order", () => {
  assert.deepEqual(documentMath.agingBucketNames([30, 60, 90]), [
    "current",
    "1-30",
    "31-60",
    "61-90",
    "91+",
  ]);
  assert.deepEqual(documentMath.agingBucketNames([7, 14]), [
    "current",
    "1-7",
    "8-14",
    "15+",
  ]);
});

test("days are counted in UTC, so a timezone cannot shift a bucket", () => {
  const due = new Date("2026-03-01T22:00:00Z");
  const at = new Date("2026-03-31T02:00:00Z");
  assert.equal(documentMath.daysBetween(due, at), 30);
});

// ── Immutability ────────────────────────────────────────────────────────────

test("a draft may change anything; an issued document may not", () => {
  const guard = issuedGuard.guardFor({
    draftStatuses: ["draft"],
    mutable: ["status", "amountPaid", "amountDue", "attachments"],
  });

  assert.deepEqual(guard.violations("draft", ["lines", "total", "partnerId"]), []);
  assert.deepEqual(guard.violations("open", ["amountPaid", "status"]), []);
  assert.deepEqual(guard.violations("open", ["lines.0.unitPrice", "total"]), [
    "lines.0.unitPrice",
    "total",
  ]);
  // The settlement fields stay open at every status, including `paid`, so a
  // reversed payment can put the balance back.
  assert.deepEqual(guard.violations("paid", ["amountDue"]), []);
});

test("a payment has no draft, so nothing about it is editable", () => {
  const guard = issuedGuard.guardFor({
    draftStatuses: [],
    mutable: ["status", "attachments"],
  });

  assert.deepEqual(guard.violations("posted", ["allocations", "amount"]), [
    "allocations",
    "amount",
  ]);
  assert.deepEqual(guard.violations("posted", ["status"]), []);
});

// ── The posting tables ──────────────────────────────────────────────────────

test("an invoice and a bill post to opposite sides", () => {
  const invoice = tradeDocumentService.KINDS.invoice;
  const bill = tradeDocumentService.KINDS.bill;

  assert.equal(invoice.controlSide, "debit");
  assert.equal(invoice.lineSide, "credit");
  assert.equal(bill.controlSide, "credit");
  assert.equal(bill.lineSide, "debit");

  // And they are exact mirrors: no third state, no side shared.
  assert.notEqual(invoice.controlSide, bill.controlSide);
  assert.equal(invoice.controlSide, bill.lineSide);
});

test("every control and tax account a posting needs is a configured default", () => {
  for (const descriptor of Object.values(tradeDocumentService.KINDS)) {
    assert.ok(
      constants.DEFAULT_ACCOUNT_KEYS.includes(descriptor.controlKey),
      `${descriptor.controlKey} is not a default account key`
    );
    assert.ok(
      constants.DEFAULT_ACCOUNT_KEYS.includes(descriptor.taxKey),
      `${descriptor.taxKey} is not a default account key`
    );
    assert.ok(
      constants.SOURCE_TYPES.includes(descriptor.sourceType),
      `${descriptor.sourceType} is not a journal source type`
    );
    assert.ok(
      constants.SEQUENCE_KEYS.includes(descriptor.sequenceKey),
      `${descriptor.sequenceKey} is not a numbering sequence`
    );
    for (const action of Object.values(descriptor.actions)) {
      assert.ok(
        constants.AUDIT_ACTIONS.includes(action),
        `${action} is not an audited action`
      );
    }
  }
});

test("a receipt debits the money and credits the receivable", () => {
  const received = paymentService.DIRECTIONS.received;
  const paid = paymentService.DIRECTIONS.paid;

  assert.equal(received.settlementSide, "debit");
  assert.equal(received.controlSide, "credit");
  assert.equal(paid.settlementSide, "credit");
  assert.equal(paid.controlSide, "debit");

  assert.equal(received.documentKind, "invoice");
  assert.equal(paid.documentKind, "bill");

  for (const descriptor of [received, paid]) {
    assert.ok(constants.SOURCE_TYPES.includes(descriptor.sourceType));
    assert.ok(constants.DEFAULT_ACCOUNT_KEYS.includes(descriptor.controlKey));
  }
});

// ── Line building, against stubbed account lookups ──────────────────────────

const _account = (over = {}) => ({
  _id: new mongoose.Types.ObjectId(),
  code: "4100",
  name: "Sales Revenue",
  isActive: true,
  isPostable: true,
  ...over,
});

/** Stubs the one lookup `_buildLines` makes, so the arithmetic is real. */
const _stubAccounts = (t, accounts) => {
  const accountsService = require("./services/chartOfAccountsService");
  t.mock.method(accountsService, "resolvePostable", async () => {
    const byId = new Map();
    for (const account of accounts) byId.set(String(account._id), account);
    return byId;
  });
};

test("_buildLines computes the figures and denormalizes the account", async (t) => {
  const revenue = _account();
  _stubAccounts(t, [revenue]);

  const { lines, computed } = await tradeDocumentService._buildLines({
    companyId: "c1",
    precision: 2,
    taxMode: "exclusive",
    rawLines: [
      {
        accountId: String(revenue._id),
        description: "Consulting, March",
        quantity: "10",
        unitPrice: "150",
        taxPercent: "14",
      },
    ],
  });

  assert.equal(lines.length, 1);
  assert.equal(lines[0].accountCode, "4100");
  assert.equal(lines[0].accountName, "Sales Revenue");
  assert.equal(String(lines[0].net), "1500.00");
  assert.equal(String(lines[0].tax), "210.00");
  assert.equal(computed.total.toString(), "1710.00");
});

test("_buildLines refuses a document with no lines, and one that adds to nothing", async (t) => {
  const revenue = _account();
  _stubAccounts(t, [revenue]);

  await assert.rejects(
    tradeDocumentService._buildLines({
      companyId: "c1",
      precision: 2,
      taxMode: "exclusive",
      rawLines: [],
    }),
    /at least one line/i
  );

  await assert.rejects(
    tradeDocumentService._buildLines({
      companyId: "c1",
      precision: 2,
      taxMode: "exclusive",
      rawLines: [{ accountId: String(revenue._id), quantity: "1", unitPrice: "0" }],
    }),
    /for nothing/i
  );
});

test("_buildLines names the line that has no account", async (t) => {
  const revenue = _account();
  _stubAccounts(t, [revenue]);

  await assert.rejects(
    tradeDocumentService._buildLines({
      companyId: "c1",
      precision: 2,
      taxMode: "exclusive",
      rawLines: [
        { accountId: String(revenue._id), unitPrice: "100" },
        { unitPrice: "50" },
      ],
    }),
    /Line 2 needs an account/
  );
});

test("_buildLines keeps each line with its own account, in order", async (t) => {
  const services = _account({ code: "4200", name: "Service Revenue" });
  const goods = _account({ code: "4100", name: "Sales Revenue" });
  _stubAccounts(t, [services, goods]);

  const { lines } = await tradeDocumentService._buildLines({
    companyId: "c1",
    precision: 2,
    taxMode: "exclusive",
    // Deliberately with whitespace around the ids: the resolved list is what
    // the lines are keyed by, not the raw payload.
    rawLines: [
      { accountId: ` ${String(services._id)} `, unitPrice: "100" },
      { accountId: String(goods._id), unitPrice: "200" },
    ],
  });

  assert.equal(lines[0].accountCode, "4200");
  assert.equal(lines[1].accountCode, "4100");
  assert.equal(lines[0].lineNo, 1);
  assert.equal(lines[1].lineNo, 2);
});

// ── The vocabulary ──────────────────────────────────────────────────────────

test("the statuses say what they are allowed to say", () => {
  // `open` and `partiallyPaid` are the two that owe money, and the ageing
  // report's query depends on that being exactly true.
  for (const status of constants.OUTSTANDING_STATUSES) {
    assert.ok(constants.DOCUMENT_STATUSES.includes(status));
  }
  assert.ok(!constants.OUTSTANDING_STATUSES.includes("paid"));
  assert.ok(!constants.OUTSTANDING_STATUSES.includes("draft"));
  assert.ok(!constants.OUTSTANDING_STATUSES.includes("reversed"));

  // An expense is never partially paid: it is money that already left.
  assert.ok(!constants.EXPENSE_STATUSES.includes("partiallyPaid"));
  assert.ok(!constants.EXPENSE_STATUSES.includes("paid"));
});
