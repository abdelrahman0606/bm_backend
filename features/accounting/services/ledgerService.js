const mongoose = require("mongoose");

const JournalEntry = require("../models/journalEntryModel");
const ChartOfAccount = require("../models/chartOfAccountModel");
const settingsService = require("./settingsService");
const periodService = require("./periodService");
const ApiError = require("../../../utils/apiError");
const { decimal, sum, ZERO } = require("../money");
const { groupOf, statementOf } = require("../accountingConstants");

/**
 * Everything that reads the books.
 *
 * One rule governs this whole file: **only posted entries exist**. Every
 * aggregation below filters `status: {$in: ["posted", "reversed"]}` and
 * nothing else. A reversed entry stays in because its reversal is also in —
 * the pair nets to zero, which is the correct answer, and dropping the
 * original would make the reversal look like an unexplained one-sided
 * movement. A draft is never counted, by anything, ever.
 *
 * The base-currency amounts (`baseDebit`/`baseCredit`) are what is summed,
 * because they are the translation that was in force when the entry posted.
 * Re-translating today would make last March's report change every morning.
 */

const POSTED = { $in: ["posted", "reversed"] };

const _objectId = (value) =>
  value && mongoose.Types.ObjectId.isValid(String(value))
    ? new mongoose.Types.ObjectId(String(value))
    : null;

/**
 * The `$match` for a ledger query's dimensions.
 *
 * Built against the *unwound line*, so a branch filter selects the lines of
 * that branch rather than every line of any entry that touched it — the
 * difference between "this branch's expenses" and "entries that mention this
 * branch".
 */
const _lineMatch = ({ accountId, accountIds, branchId, departmentId, costCenterId, employeeId }) => {
  const match = {};
  if (accountId) match["lines.accountId"] = _objectId(accountId);
  if (accountIds && accountIds.length > 0) {
    match["lines.accountId"] = { $in: accountIds.map(_objectId).filter(Boolean) };
  }
  if (branchId) match["lines.branchId"] = _objectId(branchId);
  if (departmentId) match["lines.departmentId"] = _objectId(departmentId);
  if (costCenterId) match["lines.costCenterId"] = _objectId(costCenterId);
  if (employeeId) match["lines.employeeId"] = _objectId(employeeId);
  return match;
};

/**
 * Debit and credit totals per account over a window.
 *
 * The primitive behind the trial balance, the statements and every opening
 * balance: one aggregation, one pass, no per-account query.
 */
const totalsByAccount = async ({
  companyId,
  from,
  to,
  accountIds,
  branchId,
  departmentId,
  costCenterId,
  employeeId,
}) => {
  const entryMatch = { companyId: _objectId(companyId), status: POSTED };
  if (from || to) {
    entryMatch.date = {};
    if (from) entryMatch.date.$gte = periodService.startOfDay(from);
    if (to) entryMatch.date.$lte = periodService.endOfDay(to);
  }

  const rows = await JournalEntry.aggregate([
    { $match: entryMatch },
    { $unwind: "$lines" },
    {
      $match: _lineMatch({
        accountIds,
        branchId,
        departmentId,
        costCenterId,
        employeeId,
      }),
    },
    {
      $group: {
        _id: "$lines.accountId",
        debit: { $sum: "$lines.baseDebit" },
        credit: { $sum: "$lines.baseCredit" },
        lines: { $sum: 1 },
      },
    },
  ]);

  // `$sum` over Decimal128 stays Decimal128, so no precision is lost in the
  // database. It becomes an exact Decimal here, never a Number.
  const totals = new Map();
  for (const row of rows) {
    totals.set(String(row._id), {
      debit: decimal(row.debit),
      credit: decimal(row.credit),
      lines: row.lines,
    });
  }
  return totals;
};

/**
 * The signed balance of an account, given its normal balance.
 *
 * A debit-normal account's balance is debits minus credits; a credit-normal
 * account's is the other way round. This is the one place that sign decision
 * is made, so no report can get it backwards on its own.
 */
const balanceOf = (normalBalance, debit, credit) =>
  normalBalance === "credit"
    ? decimal(credit).minus(debit)
    : decimal(debit).minus(credit);

/**
 * The general ledger for one account.
 *
 * Opening balance, every movement in the window with a running balance, and
 * the closing balance — each line carrying the entry it came from and the
 * source document behind that, which is what makes a figure traceable.
 */
const generalLedger = async ({
  companyId,
  accountId,
  from,
  to,
  branchId,
  departmentId,
  costCenterId,
  limit = 500,
  skip = 0,
}) => {
  const settings = await settingsService.require(companyId);

  const account = await ChartOfAccount.findOne({ companyId, _id: accountId });
  if (!account) throw new ApiError("Account not found", 404);

  // Everything before the window, as one figure.
  const openingTotals = from
    ? await totalsByAccount({
        companyId,
        to: new Date(periodService.startOfDay(from).getTime() - 1),
        accountIds: [accountId],
        branchId,
        departmentId,
        costCenterId,
      })
    : new Map();

  const opening = openingTotals.get(String(accountId)) || {
    debit: ZERO,
    credit: ZERO,
  };
  const openingBalance = balanceOf(
    account.normalBalance,
    opening.debit,
    opening.credit
  );

  const entryMatch = { companyId: _objectId(companyId), status: POSTED };
  if (from || to) {
    entryMatch.date = {};
    if (from) entryMatch.date.$gte = periodService.startOfDay(from);
    if (to) entryMatch.date.$lte = periodService.endOfDay(to);
  }

  const lineMatch = _lineMatch({
    accountId,
    branchId,
    departmentId,
    costCenterId,
  });

  const pipeline = [
    { $match: entryMatch },
    { $unwind: "$lines" },
    { $match: lineMatch },
    { $sort: { date: 1, number: 1, "lines.lineNo": 1 } },
  ];

  const [rows, countRows] = await Promise.all([
    JournalEntry.aggregate([
      ...pipeline,
      { $skip: skip },
      { $limit: Math.min(limit, 2000) },
      {
        $project: {
          _id: 0,
          entryId: "$_id",
          number: 1,
          date: 1,
          status: 1,
          kind: 1,
          description: 1,
          reference: 1,
          source: 1,
          reversalOf: 1,
          reversedBy: 1,
          lineNo: "$lines.lineNo",
          memo: "$lines.memo",
          currency: "$lines.currency",
          debit: "$lines.debit",
          credit: "$lines.credit",
          fxRate: "$lines.fxRate",
          baseDebit: "$lines.baseDebit",
          baseCredit: "$lines.baseCredit",
          branchId: "$lines.branchId",
          departmentId: "$lines.departmentId",
          costCenterId: "$lines.costCenterId",
          employeeId: "$lines.employeeId",
        },
      },
    ]),
    JournalEntry.aggregate([...pipeline, { $count: "total" }]),
  ]);

  const precision = settings.currencyPrecision;
  let running = openingBalance;
  const transactions = [];

  for (const row of rows) {
    const movement = balanceOf(
      account.normalBalance,
      row.baseDebit,
      row.baseCredit
    );
    running = running.plus(movement);

    transactions.push({
      entryId: String(row.entryId),
      number: row.number,
      date: row.date,
      status: row.status,
      kind: row.kind,
      description: row.description,
      reference: row.reference,
      source: row.source
        ? {
            type: row.source.type,
            id: row.source.id ? String(row.source.id) : null,
            reference: row.source.reference || "",
          }
        : null,
      lineNo: row.lineNo,
      memo: row.memo,
      currency: row.currency,
      debit: decimal(row.debit).round(precision).toString(),
      credit: decimal(row.credit).round(precision).toString(),
      fxRate: decimal(row.fxRate).toString(),
      baseDebit: decimal(row.baseDebit).round(precision).toString(),
      baseCredit: decimal(row.baseCredit).round(precision).toString(),
      runningBalance: running.round(precision).toString(),
      branchId: row.branchId ? String(row.branchId) : null,
      departmentId: row.departmentId ? String(row.departmentId) : null,
      costCenterId: row.costCenterId ? String(row.costCenterId) : null,
      employeeId: row.employeeId ? String(row.employeeId) : null,
    });
  }

  const windowTotals = await totalsByAccount({
    companyId,
    from,
    to,
    accountIds: [accountId],
    branchId,
    departmentId,
    costCenterId,
  });
  const window = windowTotals.get(String(accountId)) || { debit: ZERO, credit: ZERO };
  const closingBalance = openingBalance.plus(
    balanceOf(account.normalBalance, window.debit, window.credit)
  );

  return {
    account: {
      id: String(account._id),
      code: account.code,
      name: account.name,
      type: account.type,
      normalBalance: account.normalBalance,
      currency: account.currency || settings.baseCurrency,
    },
    baseCurrency: settings.baseCurrency,
    currencyPrecision: precision,
    openingBalance: openingBalance.round(precision).toString(),
    periodDebit: decimal(window.debit).round(precision).toString(),
    periodCredit: decimal(window.credit).round(precision).toString(),
    closingBalance: closingBalance.round(precision).toString(),
    transactions,
    total: countRows.length > 0 ? countRows[0].total : 0,
  };
};

/**
 * The trial balance: every account with a movement or a balance, and the two
 * column totals that must agree.
 *
 * `balanced` is reported rather than assumed. If it is ever false, something
 * has written to the collection outside this module and the figure is the
 * first thing an operator needs to see — not something to hide behind a
 * rounded display.
 */
const trialBalance = async ({ companyId, from, to, branchId, departmentId, costCenterId }) => {
  const settings = await settingsService.require(companyId);
  const precision = settings.currencyPrecision;

  const totals = await totalsByAccount({
    companyId,
    from,
    to,
    branchId,
    departmentId,
    costCenterId,
  });

  const accounts = await ChartOfAccount.find({
    companyId,
    _id: { $in: [...totals.keys()] },
  })
    .sort({ code: 1 })
    .lean();

  const rows = accounts.map((account) => {
    const row = totals.get(String(account._id));

    // The trial balance's two columns are the *raw* net, not the
    // normal-balance-signed one: an account whose debits exceed its credits
    // sits in the debit column whatever its type is, which is what makes the
    // two column totals comparable at all.
    const net = row.debit.minus(row.credit);

    return {
      accountId: String(account._id),
      code: account.code,
      name: account.name,
      type: account.type,
      group: groupOf(account.type),
      statement: statementOf(account.type),
      normalBalance: account.normalBalance,
      debit: row.debit.round(precision).toString(),
      credit: row.credit.round(precision).toString(),
      // Signed the way the account reads: positive means "more of what this
      // account normally holds".
      balance: balanceOf(account.normalBalance, row.debit, row.credit)
        .round(precision)
        .toString(),
      debitBalance: net.isPositive() ? net.round(precision).toString() : "0",
      creditBalance: net.isNegative()
        ? net.negate().round(precision).toString()
        : "0",
      lines: row.lines,
    };
  });

  const totalDebit = sum(rows.map((row) => row.debit));
  const totalCredit = sum(rows.map((row) => row.credit));

  return {
    baseCurrency: settings.baseCurrency,
    currencyPrecision: precision,
    from: from ? periodService.startOfDay(from) : null,
    to: to ? periodService.endOfDay(to) : null,
    rows,
    totalDebit: totalDebit.round(precision).toString(),
    totalCredit: totalCredit.round(precision).toString(),
    balanced: totalDebit.equals(totalCredit),
    difference: totalDebit.minus(totalCredit).round(precision).toString(),
  };
};

/**
 * The accounting dashboard's figures.
 *
 * Derived from posted entries by account group, not from counting operational
 * documents: "revenue this period" has to be the same number the profit and
 * loss shows, and the only way to guarantee that is for both to read the
 * ledger.
 */
const dashboard = async ({ companyId, from, to, branchId, departmentId }) => {
  const settings = await settingsService.require(companyId);
  const precision = settings.currencyPrecision;

  const [totals, accounts, entryCounts] = await Promise.all([
    totalsByAccount({ companyId, from, to, branchId, departmentId }),
    ChartOfAccount.find({ companyId }).select("_id type normalBalance").lean(),
    JournalEntry.aggregate([
      {
        $match: {
          companyId: _objectId(companyId),
          ...(from || to
            ? {
                date: {
                  ...(from ? { $gte: periodService.startOfDay(from) } : {}),
                  ...(to ? { $lte: periodService.endOfDay(to) } : {}),
                },
              }
            : {}),
        },
      },
      { $group: { _id: "$status", count: { $sum: 1 } } },
    ]),
  ]);

  const byId = new Map(accounts.map((account) => [String(account._id), account]));

  const groups = {
    asset: ZERO,
    liability: ZERO,
    equity: ZERO,
    revenue: ZERO,
    expense: ZERO,
  };

  for (const [accountId, row] of totals.entries()) {
    const account = byId.get(accountId);
    if (!account) continue;
    const group = groupOf(account.type);
    if (!group || !(group in groups)) continue;
    groups[group] = groups[group].plus(
      balanceOf(account.normalBalance, row.debit, row.credit)
    );
  }

  const netProfit = groups.revenue.minus(groups.expense);

  const counts = { draft: 0, posted: 0, reversed: 0 };
  for (const row of entryCounts) {
    if (row._id in counts) counts[row._id] = row.count;
  }

  const [openPeriods, lastEntry] = await Promise.all([
    periodService.listPeriods({ companyId, status: "open" }),
    JournalEntry.findOne({ companyId, status: POSTED })
      .sort({ postedAt: -1 })
      .select("number date postedAt totalDebit"),
  ]);

  return {
    baseCurrency: settings.baseCurrency,
    currencyPrecision: precision,
    from: from ? periodService.startOfDay(from) : null,
    to: to ? periodService.endOfDay(to) : null,
    totals: {
      assets: groups.asset.round(precision).toString(),
      liabilities: groups.liability.round(precision).toString(),
      equity: groups.equity.round(precision).toString(),
      revenue: groups.revenue.round(precision).toString(),
      expenses: groups.expense.round(precision).toString(),
      netProfit: netProfit.round(precision).toString(),
    },
    entries: counts,
    openPeriods: openPeriods
      .filter((period) => period.kind !== "year")
      .map((period) => ({
        id: String(period._id),
        code: period.code,
        startDate: period.startDate,
        endDate: period.endDate,
      })),
    lastPostedEntry: lastEntry
      ? {
          id: String(lastEntry._id),
          number: lastEntry.number,
          date: lastEntry.date,
          postedAt: lastEntry.postedAt,
          amount: decimal(lastEntry.totalDebit).round(precision).toString(),
        }
      : null,
    configured: true,
    chartSeeded: Boolean(settings.chartSeededAt),
  };
};

/**
 * One account's balance as at a date. The primitive the statements and the
 * cash/bank screens read, so no screen computes a balance of its own.
 */
const balanceAsAt = async ({ companyId, accountId, asAt, branchId }) => {
  const account = await ChartOfAccount.findOne({ companyId, _id: accountId });
  if (!account) throw new ApiError("Account not found", 404);

  // A parent account's balance is the whole subtree's, which is the only
  // reading of it that agrees with the tree the chart shows.
  const subtree = await ChartOfAccount.find({
    companyId,
    $or: [{ _id: account._id }, { path: account._id }],
  }).select("_id normalBalance");

  const totals = await totalsByAccount({
    companyId,
    to: asAt,
    accountIds: subtree.map((item) => String(item._id)),
    branchId,
  });

  let balance = ZERO;
  for (const item of subtree) {
    const row = totals.get(String(item._id));
    if (!row) continue;
    balance = balance.plus(balanceOf(item.normalBalance, row.debit, row.credit));
  }

  return balance;
};

module.exports = {
  POSTED,
  totalsByAccount,
  balanceOf,
  generalLedger,
  trialBalance,
  dashboard,
  balanceAsAt,
};
