const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const money = require("./money");
const constants = require("./accountingConstants");
const postedGuard = require("./models/postedGuard");
const sequenceService = require("./services/sequenceService");
const periodService = require("./services/periodService");
const ledgerService = require("./services/ledgerService");
const journalService = require("./services/journalService");
const defaultChart = require("./services/defaultChart");
const JournalEntry = require("./models/journalEntryModel");

const { decimal, d } = money;

/**
 * Accounting unit tests.
 *
 * These run with **no database**: they exercise the decisions, which is where
 * the bugs that matter live — decimal arithmetic, the balance rule, currency
 * translation, the posted-entry guard, period generation and the sign of a
 * balance. The services' database paths (posting under a transaction, closing
 * a period with drafts in it, idempotent replay) are integration behaviour
 * and are not claimed as covered here; the module README records that.
 *
 * `_buildLines` is tested against stubbed account and currency lookups, so
 * the translation and balance logic is exercised for real while the queries
 * are not.
 */

// ── Decimal arithmetic ──────────────────────────────────────────────────────

test("money: parses and renders decimal strings exactly", () => {
  assert.equal(d("0").toString(), "0");
  assert.equal(d("12.34").toString(), "12.34");
  assert.equal(d("-12.34").toString(), "-12.34");
  assert.equal(d("0.001").toString(), "0.001");
  assert.equal(d(".5").toString(), "0.5");
  assert.equal(d("1e3").toString(), "1000");
  assert.equal(d("1.5e2").toString(), "150");
  assert.equal(d("1e-3").toString(), "0.001");
  assert.equal(d("-0.50").toString(), "-0.50");
  assert.equal(d(null).toString(), "0");
  assert.equal(d(undefined).toString(), "0");
  assert.equal(d("").toString(), "0");
});

test("money: the float trap that is the reason this type exists", () => {
  // 0.1 + 0.2 === 0.30000000000000004 in IEEE 754.
  assert.equal(d("0.1").plus("0.2").toString(), "0.3");

  // A hundred thousand of them, which is a payroll run's worth of lines.
  let total = money.ZERO;
  for (let i = 0; i < 100000; i += 1) total = total.plus("0.01");
  assert.equal(total.toString(), "1000.00");

  // And the one everybody meets: 1.005 rounded to two places.
  assert.equal(d("1.005").round(2).toString(), "1.01");
  assert.equal(Number((1.005).toFixed(2)), 1); // what the naive version does
});

test("money: addition and subtraction keep the larger scale", () => {
  assert.equal(d("1.5").plus("2.25").toString(), "3.75");
  assert.equal(d("10").minus("0.001").toString(), "9.999");
  assert.equal(d("1.10").minus("1.10").toString(), "0.00");
  assert.ok(d("1.10").minus("1.10").isZero());
});

test("money: multiplication is exact", () => {
  assert.equal(d("1.1").times("1.1").toString(), "1.21");
  assert.equal(d("0.07").times("0.07").toString(), "0.0049");
  // Trailing zeros are trimmed: the value is 375 exactly. Presentation scale
  // is applied once, on the way out, by `toWire`.
  assert.equal(d("2500").times("0.15").toString(), "375");
  assert.equal(money.toWire(d("2500").times("0.15"), 2), "375.00");
});

test("money: division rounds only where it is told to", () => {
  assert.equal(d("10").dividedBy("3", 4).toString(), "3.3333");
  assert.equal(d("1").dividedBy("8", 3).toString(), "0.125");
  assert.equal(d("-10").dividedBy("4", 2).toString(), "-2.50");
  assert.throws(() => d("1").dividedBy("0"), /division by zero/);
});

test("money: rounding modes", () => {
  assert.equal(d("2.5").round(0, money.ROUND_HALF_UP).toString(), "3");
  assert.equal(d("2.5").round(0, money.ROUND_HALF_EVEN).toString(), "2");
  assert.equal(d("3.5").round(0, money.ROUND_HALF_EVEN).toString(), "4");
  assert.equal(d("2.9").round(0, money.ROUND_DOWN).toString(), "2");
  assert.equal(d("-2.5").round(0, money.ROUND_HALF_UP).toString(), "-3");
});

test("money: percentages", () => {
  assert.equal(d("1000").percent("15", 2).toString(), "150.00");
  assert.equal(d("99.99").percent("7.5", 2).toString(), "7.50");
});

test("money: comparison", () => {
  assert.equal(d("1.10").compare("1.1"), 0);
  assert.ok(d("1.10").equals("1.1"));
  assert.ok(d("2").greaterThan("1.999"));
  assert.ok(d("-1").lessThan("0"));
});

test("money: sum of an empty list is zero, not undefined", () => {
  assert.equal(money.sum([]).toString(), "0");
  assert.equal(money.sum(["1.01", "2.02", "3.03"]).toString(), "6.06");
});

test("money: round-trips through Decimal128", () => {
  const stored = d("12345.678901").toDecimal128();
  assert.ok(stored instanceof mongoose.Types.Decimal128);
  assert.equal(decimal(stored).toString(), "12345.678901");

  // And through Mongo's extended JSON, which is what a raw aggregation
  // result looks like.
  assert.equal(decimal({ $numberDecimal: "0.07" }).toString(), "0.07");
});

test("money: refuses what is not an amount", () => {
  assert.throws(() => d("abc"), /not a monetary amount/);
  assert.throws(() => d(Number.NaN), /not a monetary amount/);
  assert.throws(() => d(Number.POSITIVE_INFINITY), /not a monetary amount/);
  assert.equal(money.isAmount("1.23"), true);
  assert.equal(money.isAmount("1.2.3"), false);
});

test("money: toWire gives a fixed number of decimals", () => {
  assert.equal(money.toWire("5", 2), "5.00");
  assert.equal(money.toWire("5.005", 2), "5.01");
  assert.equal(money.toWire("5", 0), "5");
});

// ── The account type table ──────────────────────────────────────────────────

test("every account type has a normal balance, statement and group", () => {
  for (const type of constants.ACCOUNT_TYPE_NAMES) {
    const normalBalance = constants.normalBalanceOf(type);
    assert.ok(
      constants.NORMAL_BALANCES.includes(normalBalance),
      `${type} has no normal balance`
    );
    assert.ok(constants.STATEMENTS.includes(constants.statementOf(type)));
    assert.ok(constants.ACCOUNT_GROUPS.includes(constants.groupOf(type)));
  }
});

test("assets and expenses are debit-normal; liabilities, equity and revenue are credit-normal", () => {
  assert.equal(constants.normalBalanceOf("currentAsset"), "debit");
  assert.equal(constants.normalBalanceOf("fixedAsset"), "debit");
  assert.equal(constants.normalBalanceOf("operatingExpense"), "debit");
  assert.equal(constants.normalBalanceOf("costOfSales"), "debit");
  assert.equal(constants.normalBalanceOf("currentLiability"), "credit");
  assert.equal(constants.normalBalanceOf("longTermLiability"), "credit");
  assert.equal(constants.normalBalanceOf("equity"), "credit");
  assert.equal(constants.normalBalanceOf("revenue"), "credit");
});

// ── The sign of a balance ───────────────────────────────────────────────────

test("balanceOf respects the account's normal balance", () => {
  // A bank account with 1000 in and 300 out holds 700.
  assert.equal(ledgerService.balanceOf("debit", "1000", "300").toString(), "700");
  // A payable credited 1000 and paid 300 still owes 700.
  assert.equal(ledgerService.balanceOf("credit", "300", "1000").toString(), "700");
  // An overdrawn bank account reads negative, not "700 credit".
  assert.equal(ledgerService.balanceOf("debit", "300", "1000").toString(), "-700");
});

// ── The posted-entry guard ──────────────────────────────────────────────────

test("a draft may change anything", () => {
  assert.deepEqual(
    postedGuard.violations("draft", ["lines", "date", "description"]),
    []
  );
});

test("a posted entry may only be marked reversed", () => {
  assert.deepEqual(
    postedGuard.violations("posted", ["status", "reversedBy", "reversalReason"]),
    []
  );
  assert.deepEqual(postedGuard.violations("posted", ["attachments.0.fileId"]), []);

  assert.deepEqual(postedGuard.violations("posted", ["lines.0.debit"]), [
    "lines.0.debit",
  ]);
  assert.deepEqual(postedGuard.violations("posted", ["date"]), ["date"]);
  assert.deepEqual(
    postedGuard.violations("reversed", ["totalDebit", "status"]),
    ["totalDebit"]
  );
});

// ── Entry-level schema validation, with no database ─────────────────────────

const _line = (over = {}) => ({
  lineNo: 1,
  accountId: new mongoose.Types.ObjectId(),
  debit: mongoose.Types.Decimal128.fromString("0"),
  credit: mongoose.Types.Decimal128.fromString("0"),
  currency: "USD",
  fxRate: mongoose.Types.Decimal128.fromString("1"),
  baseDebit: mongoose.Types.Decimal128.fromString("0"),
  baseCredit: mongoose.Types.Decimal128.fromString("0"),
  ...over,
});

const _entry = (lines) =>
  new JournalEntry({
    companyId: new mongoose.Types.ObjectId(),
    number: "JE-2026/00001",
    date: new Date("2026-03-15T00:00:00.000Z"),
    periodId: new mongoose.Types.ObjectId(),
    fiscalYearId: new mongoose.Types.ObjectId(),
    status: "draft",
    kind: "manual",
    currency: "USD",
    baseCurrency: "USD",
    lines,
  });

// `validate()` rather than `validateSync()` throughout: mongoose runs
// `pre('validate')` middleware only on the async path, and the entry-level
// rules (balance, one side per line, no negatives) live in that hook. It needs
// no database connection.

test("a balanced entry validates, and its totals are derived from its lines", async () => {
  const entry = _entry([
    _line({
      lineNo: 1,
      debit: mongoose.Types.Decimal128.fromString("150.75"),
      baseDebit: mongoose.Types.Decimal128.fromString("150.75"),
    }),
    _line({
      lineNo: 2,
      credit: mongoose.Types.Decimal128.fromString("150.75"),
      baseCredit: mongoose.Types.Decimal128.fromString("150.75"),
    }),
  ]);

  await entry.validate();
  assert.ok(entry.isBalanced());
  assert.equal(decimal(entry.totalDebit).toString(), "150.75");
  assert.equal(decimal(entry.totalCredit).toString(), "150.75");
});

test("an unbalanced entry cannot even be saved as a draft", async () => {
  const entry = _entry([
    _line({
      lineNo: 1,
      debit: mongoose.Types.Decimal128.fromString("100"),
      baseDebit: mongoose.Types.Decimal128.fromString("100"),
    }),
    _line({
      lineNo: 2,
      credit: mongoose.Types.Decimal128.fromString("99.99"),
      baseCredit: mongoose.Types.Decimal128.fromString("99.99"),
    }),
  ]);

  await assert.rejects(entry.validate(), /does not balance/);
  assert.equal(entry.isBalanced(), false);
});

test("a line is a debit or a credit, never both and never neither", async () => {
  const both = _entry([
    _line({
      lineNo: 1,
      debit: mongoose.Types.Decimal128.fromString("50"),
      credit: mongoose.Types.Decimal128.fromString("50"),
      baseDebit: mongoose.Types.Decimal128.fromString("50"),
      baseCredit: mongoose.Types.Decimal128.fromString("50"),
    }),
    _line({ lineNo: 2 }),
  ]);
  await assert.rejects(both.validate(), /either a debit or a credit/);

  const neither = _entry([_line({ lineNo: 1 }), _line({ lineNo: 2 })]);
  await assert.rejects(neither.validate(), /has no amount/);
});

test("a negative amount is refused rather than silently flipped", async () => {
  const entry = _entry([
    _line({
      lineNo: 1,
      debit: mongoose.Types.Decimal128.fromString("-100"),
      baseDebit: mongoose.Types.Decimal128.fromString("-100"),
    }),
    _line({
      lineNo: 2,
      credit: mongoose.Types.Decimal128.fromString("-100"),
      baseCredit: mongoose.Types.Decimal128.fromString("-100"),
    }),
  ]);
  await assert.rejects(entry.validate(), /never negative/);
});

test("an entry needs at least two lines", () => {
  const entry = _entry([
    _line({
      lineNo: 1,
      debit: mongoose.Types.Decimal128.fromString("10"),
      baseDebit: mongoose.Types.Decimal128.fromString("10"),
    }),
  ]);
  const error = entry.validateSync();
  assert.ok(error);
  assert.match(JSON.stringify(error.errors), /at least two lines/);
});

// ── Line building, balance and translation ──────────────────────────────────

/**
 * Stubs the two lookups `_buildLines` makes, so the arithmetic is real and
 * the database is not involved.
 */
const _stubLookups = (t, { accounts, rates, precisions }) => {
  const accountsService = require("./services/chartOfAccountsService");
  const currencyService = require("./services/currencyService");

  t.mock.method(accountsService, "resolvePostable", async () => {
    const byId = new Map();
    for (const account of accounts) byId.set(String(account._id), account);
    return byId;
  });

  t.mock.method(currencyService, "assertUsable", async (companyId, code) => ({
    code,
    precision: precisions[code] === undefined ? 2 : precisions[code],
  }));

  t.mock.method(currencyService, "rateOn", async (companyId, from) =>
    decimal(rates[from] === undefined ? 1 : rates[from])
  );
};

const _account = (over = {}) => ({
  _id: new mongoose.Types.ObjectId(),
  code: "1110",
  name: "Cash on Hand",
  currency: null,
  branchId: null,
  ...over,
});

const settings = { baseCurrency: "USD", currencyPrecision: 2 };

test("_buildLines balances a simple two-line entry and denormalizes the account", async (t) => {
  const cash = _account({ code: "1110", name: "Cash on Hand" });
  const revenue = _account({ code: "4100", name: "Sales Revenue" });
  _stubLookups(t, { accounts: [cash, revenue], rates: {}, precisions: {} });

  const built = await journalService._buildLines({
    companyId: "c1",
    settings,
    date: new Date("2026-03-15"),
    entryCurrency: "USD",
    rawLines: [
      { accountId: cash._id, debit: "1200.50" },
      { accountId: revenue._id, credit: "1200.50" },
    ],
  });

  assert.equal(built.lines.length, 2);
  assert.equal(built.lines[0].accountCode, "1110");
  assert.equal(built.lines[0].accountName, "Cash on Hand");
  assert.equal(built.lines[0].lineNo, 1);
  assert.equal(built.lines[1].lineNo, 2);
  assert.equal(decimal(built.lines[0].baseDebit).toString(), "1200.50");
  assert.equal(built.totalDebit.toString(), "1200.50");
  assert.ok(built.totalDebit.equals(built.totalCredit));
});

test("_buildLines refuses an entry whose sides differ, and says by how much", async (t) => {
  const a = _account();
  const b = _account({ code: "4100" });
  _stubLookups(t, { accounts: [a, b], rates: {}, precisions: {} });

  await assert.rejects(
    journalService._buildLines({
      companyId: "c1",
      settings,
      date: new Date("2026-03-15"),
      entryCurrency: "USD",
      rawLines: [
        { accountId: a._id, debit: "100.00" },
        { accountId: b._id, credit: "99.50" },
      ],
    }),
    (error) => {
      assert.match(error.message, /does not balance/);
      assert.match(error.message, /0\.50/);
      assert.equal(error.statusCode, 400);
      return true;
    }
  );
});

test("_buildLines refuses an entry of zero", async (t) => {
  const a = _account();
  const b = _account({ code: "4100" });
  _stubLookups(t, { accounts: [a, b], rates: {}, precisions: {} });

  await assert.rejects(
    journalService._buildLines({
      companyId: "c1",
      settings,
      date: new Date("2026-03-15"),
      entryCurrency: "USD",
      rawLines: [
        { accountId: a._id, debit: "0" },
        { accountId: b._id, credit: "0" },
      ],
    }),
    /has no amount/
  );
});

test("_buildLines balances a multi-currency entry on the base amounts", async (t) => {
  // 1000 EUR invoiced, received as 1100 USD at 1.1 — the two sides are equal
  // only after translation, which is the only check that means anything.
  const receivable = _account({ code: "1130", name: "Accounts Receivable" });
  const revenue = _account({ code: "4100", name: "Sales Revenue" });
  _stubLookups(t, {
    accounts: [receivable, revenue],
    rates: { EUR: "1.1", USD: "1" },
    precisions: { EUR: 2, USD: 2 },
  });

  const built = await journalService._buildLines({
    companyId: "c1",
    settings,
    date: new Date("2026-03-15"),
    entryCurrency: "USD",
    rawLines: [
      { accountId: receivable._id, debit: "1000", currency: "EUR" },
      { accountId: revenue._id, credit: "1100", currency: "USD" },
    ],
  });

  assert.equal(decimal(built.lines[0].debit).toString(), "1000.00");
  assert.equal(decimal(built.lines[0].baseDebit).toString(), "1100.00");
  assert.equal(decimal(built.lines[0].fxRate).toString(), "1.1000000000");
  assert.equal(decimal(built.lines[1].baseCredit).toString(), "1100.00");
  assert.ok(built.totalDebit.equals(built.totalCredit));
});

test("_buildLines refuses a line in a currency the account is not held in", async (t) => {
  const euroBank = _account({ code: "1121", name: "EUR Bank", currency: "EUR" });
  const revenue = _account({ code: "4100" });
  _stubLookups(t, {
    accounts: [euroBank, revenue],
    rates: { EUR: "1.1", USD: "1" },
    precisions: {},
  });

  await assert.rejects(
    journalService._buildLines({
      companyId: "c1",
      settings,
      date: new Date("2026-03-15"),
      entryCurrency: "USD",
      rawLines: [
        { accountId: euroBank._id, debit: "100", currency: "USD" },
        { accountId: revenue._id, credit: "100", currency: "USD" },
      ],
    }),
    /is held in EUR, not USD/
  );
});

test("_buildLines rounds each line to its own currency's precision", async (t) => {
  // A zero-decimal currency: 100.4 and 100.6 are not valid amounts in it, and
  // the rounding has to happen before the balance check or the entry is
  // refused for a difference the user never entered.
  const a = _account();
  const b = _account({ code: "4100" });
  _stubLookups(t, {
    accounts: [a, b],
    rates: { JPY: "1", USD: "1" },
    precisions: { JPY: 0, USD: 2 },
  });

  const built = await journalService._buildLines({
    companyId: "c1",
    settings: { baseCurrency: "USD", currencyPrecision: 2 },
    date: new Date("2026-03-15"),
    entryCurrency: "JPY",
    rawLines: [
      { accountId: a._id, debit: "1000.4", currency: "JPY" },
      { accountId: b._id, credit: "1000.4", currency: "JPY" },
    ],
  });

  assert.equal(decimal(built.lines[0].debit).toString(), "1000");
  assert.equal(built.totalDebit.toString(), "1000.00");
});

test("_buildLines needs two lines and an account on each", async (t) => {
  const a = _account();
  _stubLookups(t, { accounts: [a], rates: {}, precisions: {} });

  await assert.rejects(
    journalService._buildLines({
      companyId: "c1",
      settings,
      date: new Date("2026-03-15"),
      entryCurrency: "USD",
      rawLines: [{ accountId: a._id, debit: "10" }],
    }),
    /at least two lines/
  );

  await assert.rejects(
    journalService._buildLines({
      companyId: "c1",
      settings,
      date: new Date("2026-03-15"),
      entryCurrency: "USD",
      rawLines: [{ debit: "10" }, { credit: "10" }],
    }),
    /needs an account/
  );
});

// ── Numbering sequences ─────────────────────────────────────────────────────

test("sequence reset windows", () => {
  const march = new Date("2026-03-15T12:00:00.000Z");
  assert.equal(sequenceService.periodKeyFor("never", march), "");
  assert.equal(sequenceService.periodKeyFor("yearly", march), "2026");
  assert.equal(sequenceService.periodKeyFor("monthly", march), "2026-03");
  // A single-digit month is padded, so keys sort lexicographically.
  assert.equal(
    sequenceService.periodKeyFor("monthly", new Date("2026-07-02T00:00:00Z")),
    "2026-07"
  );
});

test("every sequence key has a default shape", () => {
  for (const key of constants.SEQUENCE_KEYS) {
    assert.ok(sequenceService.DEFAULTS[key], `${key} has no default`);
    assert.ok(
      constants.SEQUENCE_RESETS.includes(sequenceService.DEFAULTS[key].resetPolicy)
    );
  }
});

// ── Period boundaries ───────────────────────────────────────────────────────

test("day boundaries are UTC, so a period does not move with the server", () => {
  const start = periodService.startOfDay("2026-03-15T23:30:00.000Z");
  assert.equal(start.toISOString(), "2026-03-15T00:00:00.000Z");

  const end = periodService.endOfDay("2026-03-15T00:00:01.000Z");
  assert.equal(end.toISOString(), "2026-03-15T23:59:59.999Z");

  // A timestamp anywhere in the day falls inside its own day's window.
  const at = new Date("2026-03-15T19:45:12.345Z");
  assert.ok(at >= start && at <= end);
});

// ── The default chart ───────────────────────────────────────────────────────

test("the default chart has unique codes and consistent groups", () => {
  const codes = new Set();

  const walk = (nodes, parent) => {
    for (const node of nodes) {
      assert.ok(!codes.has(node.code), `duplicate code ${node.code}`);
      codes.add(node.code);

      assert.ok(
        constants.ACCOUNT_TYPE_NAMES.includes(node.type),
        `${node.code} has an unknown type ${node.type}`
      );

      if (parent) {
        assert.equal(
          constants.groupOf(node.type),
          constants.groupOf(parent.type),
          `${node.code} (${node.type}) sits under ${parent.code} (${parent.type})`
        );
      }

      if (node.defaultFor) {
        assert.ok(
          constants.DEFAULT_ACCOUNT_KEYS.includes(node.defaultFor),
          `${node.code} claims unknown default key ${node.defaultFor}`
        );
      }

      if (node.children) walk(node.children, node);
    }
  };

  walk(defaultChart.TEMPLATE, null);
  assert.ok(codes.size > 40, "the default chart should be a usable starting point");
});

test("the default chart names at most one account per default key", () => {
  const seen = new Map();
  const walk = (nodes) => {
    for (const node of nodes) {
      if (node.defaultFor) {
        assert.ok(
          !seen.has(node.defaultFor),
          `${node.defaultFor} is claimed by both ${seen.get(node.defaultFor)} and ${node.code}`
        );
        seen.set(node.defaultFor, node.code);
      }
      if (node.children) walk(node.children);
    }
  };
  walk(defaultChart.TEMPLATE);
});

// ── The audit vocabulary ────────────────────────────────────────────────────

test("every audited action is a declared one", () => {
  // The services name actions as string literals; this catches a typo turning
  // into a silently dropped audit row (the model's enum would reject it, and
  // the audit service swallows its own failures).
  const used = [
    "settings.updated",
    "currency.created",
    "currency.updated",
    "currency.deactivated",
    "exchangeRate.recorded",
    "fiscalYear.created",
    "fiscalYear.closed",
    "period.generated",
    "period.closed",
    "period.reopened",
    "account.created",
    "account.updated",
    "account.deactivated",
    "account.deleted",
    "chart.seeded",
    "journalEntry.created",
    "journalEntry.updated",
    "journalEntry.deleted",
    "journalEntry.posted",
    "journalEntry.reversed",
  ];
  for (const action of used) {
    assert.ok(
      constants.AUDIT_ACTIONS.includes(action),
      `${action} is not in AUDIT_ACTIONS`
    );
  }
});

test("the permission resources are mirrored in the shared permission model", () => {
  const { RESOURCE_TYPES } = require("../../core/access/permissionModel");
  for (const resource of constants.RESOURCE_LIST) {
    assert.ok(
      RESOURCE_TYPES.includes(resource),
      `${resource} is missing from core/access/permissionModel.js, so any grant naming it is silently dropped`
    );
  }
});

// ── Route authorization, read off the router source ─────────────────────────
//
// The spec this module was built to is explicit that permissions are enforced
// on the server and that the Flutter gates are not the boundary. A route added
// later without a gate would be open to any signed-in user of any company, and
// nothing else in this suite would notice — so the router source itself is
// checked here. It is a structural test on purpose: this project has no
// HTTP-level tests anywhere (no supertest in any of its test files), and a
// test that needed a live app and a database would not run in CI as the rest
// of this suite does.

const readRouteSource = () => {
  const fs = require("node:fs");
  const path = require("node:path");
  return fs.readFileSync(
    path.join(__dirname, "accountingRoute.js"),
    "utf8"
  );
};

/** Every `router.<verb>(...)` call, with its arguments as written. */
const routeBlocks = (source) =>
  [...source.matchAll(/router\.(get|post|patch|delete)\(([\s\S]*?)\n\);/g)].map(
    (match) => ({
      verb: match[1].toUpperCase(),
      body: match[2],
      path: (match[2].match(/"([^"]*)"/) || [, "?"])[1],
    })
  );

test("every accounting route is behind a permission gate", () => {
  const source = readRouteSource();
  const blocks = routeBlocks(source);

  // A route written on one line would slip past `routeBlocks` and leave this
  // test looking green while saying nothing about it, so the count of blocks
  // is held against the count of declarations.
  const declared = [...source.matchAll(/router\.(get|post|patch|delete)\(/g)];
  assert.equal(
    blocks.length,
    declared.length,
    `${declared.length - blocks.length} route(s) were not parsed, so they were not checked`
  );
  assert.ok(blocks.length >= 30, `only found ${blocks.length} routes`);

  for (const route of blocks) {
    assert.match(
      route.body,
      /gate\(\s*RESOURCES\.[A-Za-z]+\s*,\s*"(view|create|update|delete|fullAccess)"/,
      `${route.verb} ${route.path} has no gate(resource, action)`
    );
  }
});

test("every gated resource is one the permission model knows", () => {
  const source = readRouteSource();
  const named = [
    ...new Set(
      [...source.matchAll(/gate\(\s*RESOURCES\.([A-Za-z]+)/g)].map(
        (match) => match[1]
      )
    ),
  ];

  assert.ok(named.length > 0, "no gates found at all");

  const { RESOURCE_TYPES } = require("../../core/access/permissionModel");
  for (const key of named) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(constants.RESOURCES, key),
      `RESOURCES.${key} does not exist, so the gate would check undefined`
    );
    assert.ok(
      RESOURCE_TYPES.includes(constants.RESOURCES[key]),
      `${constants.RESOURCES[key]} is not a declared resource type, so a grant naming it is dropped and the gate can never pass`
    );
  }
});

test("nothing is reachable without a verified session", () => {
  const source = readRouteSource();
  const auth = source.indexOf("router.use(verifyAuthToken)");
  const firstRoute = source.search(/router\.(get|post|patch|delete)\(/);

  assert.ok(auth !== -1, "the router does not apply verifyAuthToken");
  assert.ok(
    auth < firstRoute,
    "verifyAuthToken is applied after a route, so that route is open"
  );
});
