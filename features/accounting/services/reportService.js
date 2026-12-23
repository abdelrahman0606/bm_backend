const mongoose = require("mongoose");

const JournalEntry = require("../models/journalEntryModel");
const ChartOfAccount = require("../models/chartOfAccountModel");
const TradeDocument = require("../models/tradeDocumentModel");
const settingsService = require("./settingsService");
const periodService = require("./periodService");
const ledgerService = require("./ledgerService");
const ApiError = require("../../../utils/apiError");
const { decimal, sum, ZERO } = require("../money");
const documentMath = require("../documentMath");
const {
  groupOf,
  statementOf,
  OUTSTANDING_STATUSES,
  DEFAULT_AGING_BUCKETS,
} = require("../accountingConstants");

/**
 * The reports: what the company earned, what it owns and owes, who still owes
 * it money, and who it still owes.
 *
 * Every figure here is read from posted journal entries, through
 * `ledgerService`, and never from counting documents. That is the rule that
 * makes the reports agree with each other: the profit and loss, the trial
 * balance and the dashboard all sum the same lines, so a revenue figure
 * cannot be right in one screen and wrong in another.
 *
 * The two ageing reports are the exception, and deliberately so. "Who owes us
 * 12 400 and since when?" cannot be answered from the ledger: the receivable
 * account knows the total but not which invoice it came from or when it fell
 * due. So those read the documents — and reconcile against the control
 * account, reporting the difference rather than hiding it. A difference means
 * something posted to receivables outside the invoice flow (a manual journal
 * entry, usually), which is a thing a finance officer needs to be told about
 * rather than a thing to round away.
 */

const _objectId = (value) =>
  value && mongoose.Types.ObjectId.isValid(String(value))
    ? new mongoose.Types.ObjectId(String(value))
    : null;

const _endOfDay = (value) =>
  value ? periodService.endOfDay(value) : periodService.endOfDay(new Date());

/**
 * The profit and loss.
 *
 * Laid out the way it is read: revenue, less cost of sales, gives gross
 * profit; less operating expenses gives operating profit; plus other income
 * and less other expense gives the net result. Each section carries its own
 * accounts so a number can be opened rather than merely believed.
 */
const profitAndLoss = async ({
  companyId,
  from,
  to,
  branchId,
  departmentId,
  costCenterId,
}) => {
  const settings = await settingsService.require(companyId);
  const precision = settings.currencyPrecision;

  const totals = await ledgerService.totalsByAccount({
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

  /** One section of the statement: the accounts in it and what they add to. */
  const sections = {
    revenue: [],
    otherRevenue: [],
    costOfSales: [],
    operatingExpense: [],
    otherExpense: [],
  };

  for (const account of accounts) {
    if (statementOf(account.type) !== "profitAndLoss") continue;

    const row = totals.get(String(account._id));
    const balance = ledgerService.balanceOf(
      account.normalBalance,
      row.debit,
      row.credit
    );
    if (balance.isZero()) continue;

    const bucket = sections[account.type] ? account.type : null;
    if (!bucket) continue;

    sections[bucket].push({
      accountId: String(account._id),
      code: account.code,
      name: account.name,
      type: account.type,
      amount: balance.round(precision).toString(),
      _amount: balance,
    });
  }

  const totalOf = (bucket) => sum(sections[bucket].map((row) => row._amount));

  const revenue = totalOf("revenue");
  const otherRevenue = totalOf("otherRevenue");
  const costOfSales = totalOf("costOfSales");
  const operatingExpense = totalOf("operatingExpense");
  const otherExpense = totalOf("otherExpense");

  const grossProfit = revenue.minus(costOfSales);
  const operatingProfit = grossProfit.minus(operatingExpense);
  const netProfit = operatingProfit.plus(otherRevenue).minus(otherExpense);

  // The margins are the one place a Number is acceptable: they are a
  // presentation of a ratio, never a stored amount, and the string form is
  // given alongside so nothing has to re-derive it.
  const marginOf = (value) =>
    revenue.isZero()
      ? null
      : value.times(100).dividedBy(revenue, 2).toString();

  const strip = (rows) => rows.map(({ _amount, ...rest }) => rest);

  return {
    baseCurrency: settings.baseCurrency,
    currencyPrecision: precision,
    from: from ? periodService.startOfDay(from) : null,
    to: to ? periodService.endOfDay(to) : null,
    revenue: {
      accounts: strip(sections.revenue),
      total: revenue.round(precision).toString(),
    },
    costOfSales: {
      accounts: strip(sections.costOfSales),
      total: costOfSales.round(precision).toString(),
    },
    grossProfit: grossProfit.round(precision).toString(),
    grossMargin: marginOf(grossProfit),
    operatingExpenses: {
      accounts: strip(sections.operatingExpense),
      total: operatingExpense.round(precision).toString(),
    },
    operatingProfit: operatingProfit.round(precision).toString(),
    otherRevenue: {
      accounts: strip(sections.otherRevenue),
      total: otherRevenue.round(precision).toString(),
    },
    otherExpenses: {
      accounts: strip(sections.otherExpense),
      total: otherExpense.round(precision).toString(),
    },
    netProfit: netProfit.round(precision).toString(),
    netMargin: marginOf(netProfit),
    totalExpenses: costOfSales
      .plus(operatingExpense)
      .plus(otherExpense)
      .round(precision)
      .toString(),
  };
};

/**
 * The balance sheet as at a date.
 *
 * `currentEarnings` is the part that catches people out: the profit of the
 * current year has not been moved into retained earnings yet — that is what
 * closing the year does — so equity as stored does not balance the sheet on
 * its own. It is reported as its own line rather than quietly folded into
 * equity, because an operator comparing this against their accountant's
 * version needs to see where the figure came from.
 *
 * `balanced` is reported, not assumed, for the same reason the trial
 * balance's is.
 */
const balanceSheet = async ({ companyId, asAt, branchId }) => {
  const settings = await settingsService.require(companyId);
  const precision = settings.currencyPrecision;
  const at = _endOfDay(asAt);

  const totals = await ledgerService.totalsByAccount({
    companyId,
    to: at,
    branchId,
  });

  const accounts = await ChartOfAccount.find({
    companyId,
    _id: { $in: [...totals.keys()] },
  })
    .sort({ code: 1 })
    .lean();

  const sections = { asset: [], liability: [], equity: [] };
  let revenue = ZERO;
  let expense = ZERO;

  for (const account of accounts) {
    const row = totals.get(String(account._id));
    const balance = ledgerService.balanceOf(
      account.normalBalance,
      row.debit,
      row.credit
    );
    const group = groupOf(account.type);

    if (group === "revenue") {
      revenue = revenue.plus(balance);
      continue;
    }
    if (group === "expense") {
      expense = expense.plus(balance);
      continue;
    }
    if (!sections[group]) continue;
    if (balance.isZero()) continue;

    sections[group].push({
      accountId: String(account._id),
      code: account.code,
      name: account.name,
      type: account.type,
      amount: balance.round(precision).toString(),
      _amount: balance,
    });
  }

  const totalOf = (group) => sum(sections[group].map((row) => row._amount));
  const assets = totalOf("asset");
  const liabilities = totalOf("liability");
  const equity = totalOf("equity");
  const currentEarnings = revenue.minus(expense);

  const claims = liabilities.plus(equity).plus(currentEarnings);
  const strip = (rows) => rows.map(({ _amount, ...rest }) => rest);

  return {
    baseCurrency: settings.baseCurrency,
    currencyPrecision: precision,
    asAt: at,
    assets: { accounts: strip(sections.asset), total: assets.round(precision).toString() },
    liabilities: {
      accounts: strip(sections.liability),
      total: liabilities.round(precision).toString(),
    },
    equity: {
      accounts: strip(sections.equity),
      total: equity.round(precision).toString(),
    },
    currentEarnings: currentEarnings.round(precision).toString(),
    totalLiabilitiesAndEquity: claims.round(precision).toString(),
    balanced: assets.equals(claims),
    difference: assets.minus(claims).round(precision).toString(),
  };
};

/**
 * Who owes what, and for how long.
 *
 * `kind` is `invoice` for receivables and `bill` for payables. Amounts are
 * given both in the document's own currency and translated at the rate the
 * document posted at — the same rate the ledger used, so the report's total
 * is comparable with the control account's balance.
 */
const aging = async ({
  companyId,
  kind,
  asAt,
  buckets = DEFAULT_AGING_BUCKETS,
  partnerId,
}) => {
  if (!["invoice", "bill"].includes(kind)) {
    throw new ApiError(`${kind} is not something that can be aged`, 500);
  }

  const settings = await settingsService.require(companyId);
  const precision = settings.currencyPrecision;
  const at = _endOfDay(asAt);

  const edges = [...buckets]
    .map((edge) => Number(edge))
    .filter((edge) => Number.isInteger(edge) && edge > 0)
    .sort((a, b) => a - b);
  const names = documentMath.agingBucketNames(edges);

  const filter = {
    companyId,
    kind,
    status: { $in: [...OUTSTANDING_STATUSES] },
    date: { $lte: at },
  };
  const party = _objectId(partnerId);
  if (party) filter.partnerId = party;

  const documents = await TradeDocument.find(filter).sort({ dueDate: 1, number: 1 });

  const byPartner = new Map();
  const bucketTotals = new Map(names.map((name) => [name, ZERO]));
  let grandTotal = ZERO;
  let overdueTotal = ZERO;

  for (const document of documents) {
    const due = decimal(document.amountDue);
    if (due.isZero()) continue;

    const rate = decimal(document.exchangeRate);
    const baseDue = due.times(rate.isZero() ? 1 : rate).round(precision);

    const daysOverdue = document.dueDate
      ? documentMath.daysBetween(document.dueDate, at)
      : 0;
    const bucket = documentMath.agingBucketOf(daysOverdue, edges);

    bucketTotals.set(bucket, bucketTotals.get(bucket).plus(baseDue));
    grandTotal = grandTotal.plus(baseDue);
    if (daysOverdue > 0) overdueTotal = overdueTotal.plus(baseDue);

    const key = String(document.partnerId);
    const row = byPartner.get(key) || {
      partnerId: key,
      partnerName: document.partnerName,
      total: ZERO,
      buckets: new Map(names.map((name) => [name, ZERO])),
      documents: [],
    };

    row.total = row.total.plus(baseDue);
    row.buckets.set(bucket, row.buckets.get(bucket).plus(baseDue));
    row.documents.push({
      id: String(document._id),
      number: document.number,
      date: document.date,
      dueDate: document.dueDate,
      currency: document.currency,
      total: decimal(document.total).round(precision).toString(),
      amountPaid: decimal(document.amountPaid).round(precision).toString(),
      amountDue: due.round(precision).toString(),
      baseAmountDue: baseDue.toString(),
      daysOverdue,
      bucket,
      status: document.status,
    });

    byPartner.set(key, row);
  }

  // The reconciliation: what the control account says against what the
  // documents say. A difference is reported, never hidden.
  const controlKey = kind === "invoice" ? "accountsReceivable" : "accountsPayable";
  const controlAccountId = (settings.defaultAccounts || {})[controlKey];
  let controlBalance = null;
  if (controlAccountId) {
    controlBalance = await ledgerService
      .balanceAsAt({ companyId, accountId: controlAccountId, asAt: at })
      .catch(() => null);
  }

  const partners = [...byPartner.values()]
    .sort((a, b) => b.total.compare(a.total))
    .map((row) => ({
      partnerId: row.partnerId,
      partnerName: row.partnerName,
      total: row.total.round(precision).toString(),
      buckets: Object.fromEntries(
        [...row.buckets.entries()].map(([name, value]) => [
          name,
          value.round(precision).toString(),
        ])
      ),
      documents: row.documents,
    }));

  return {
    kind,
    baseCurrency: settings.baseCurrency,
    currencyPrecision: precision,
    asAt: at,
    bucketNames: names,
    buckets: Object.fromEntries(
      [...bucketTotals.entries()].map(([name, value]) => [
        name,
        value.round(precision).toString(),
      ])
    ),
    total: grandTotal.round(precision).toString(),
    overdue: overdueTotal.round(precision).toString(),
    documentCount: documents.length,
    partners,
    controlAccountBalance:
      controlBalance === null ? null : controlBalance.round(precision).toString(),
    reconciled:
      controlBalance === null ? null : controlBalance.equals(grandTotal),
    reconciliationDifference:
      controlBalance === null
        ? null
        : controlBalance.minus(grandTotal).round(precision).toString(),
  };
};

/**
 * Revenue and expense, month by month, for the chart on the overview.
 *
 * One aggregation over the entries and one over the chart, folded together
 * here: the alternative, a `$lookup` per line, is the same answer at many
 * times the cost on a collection that only grows.
 */
const monthlyTrend = async ({ companyId, from, to, branchId }) => {
  const settings = await settingsService.require(companyId);
  const precision = settings.currencyPrecision;

  const match = { companyId: _objectId(companyId), status: ledgerService.POSTED };
  if (from || to) {
    match.date = {};
    if (from) match.date.$gte = periodService.startOfDay(from);
    if (to) match.date.$lte = periodService.endOfDay(to);
  }

  const [rows, accounts] = await Promise.all([
    JournalEntry.aggregate([
      { $match: match },
      { $unwind: "$lines" },
      ...(branchId
        ? [{ $match: { "lines.branchId": _objectId(branchId) } }]
        : []),
      {
        $group: {
          _id: {
            year: { $year: "$date" },
            month: { $month: "$date" },
            accountId: "$lines.accountId",
          },
          debit: { $sum: "$lines.baseDebit" },
          credit: { $sum: "$lines.baseCredit" },
        },
      },
    ]),
    ChartOfAccount.find({ companyId }).select("_id type normalBalance").lean(),
  ]);

  const byId = new Map(accounts.map((account) => [String(account._id), account]));
  const months = new Map();

  for (const row of rows) {
    const account = byId.get(String(row._id.accountId));
    if (!account) continue;

    const group = groupOf(account.type);
    if (group !== "revenue" && group !== "expense") continue;

    const key = `${row._id.year}-${String(row._id.month).padStart(2, "0")}`;
    const month = months.get(key) || { revenue: ZERO, expense: ZERO };
    const balance = ledgerService.balanceOf(
      account.normalBalance,
      row.debit,
      row.credit
    );

    if (group === "revenue") month.revenue = month.revenue.plus(balance);
    else month.expense = month.expense.plus(balance);

    months.set(key, month);
  }

  return [...months.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([month, figures]) => ({
      month,
      revenue: figures.revenue.round(precision).toString(),
      expenses: figures.expense.round(precision).toString(),
      netProfit: figures.revenue.minus(figures.expense).round(precision).toString(),
    }));
};

/** The parties the most was billed to or by in a window, in base currency. */
const topPartners = async ({ companyId, kind, from, to, limit = 5 }) => {
  const settings = await settingsService.require(companyId);
  const precision = settings.currencyPrecision;

  const match = {
    companyId: _objectId(companyId),
    kind,
    status: { $in: ["open", "partiallyPaid", "paid"] },
  };
  if (from || to) {
    match.date = {};
    if (from) match.date.$gte = periodService.startOfDay(from);
    if (to) match.date.$lte = periodService.endOfDay(to);
  }

  const rows = await TradeDocument.aggregate([
    { $match: match },
    {
      $group: {
        _id: "$partnerId",
        partnerName: { $first: "$partnerName" },
        total: { $sum: "$baseTotal" },
        outstanding: {
          $sum: { $multiply: ["$amountDue", "$exchangeRate"] },
        },
        documents: { $sum: 1 },
      },
    },
    { $sort: { total: -1 } },
    { $limit: Math.min(Number(limit) || 5, 50) },
  ]);

  return rows.map((row) => ({
    partnerId: String(row._id),
    partnerName: row.partnerName,
    total: decimal(row.total).round(precision).toString(),
    outstanding: decimal(row.outstanding).round(precision).toString(),
    documents: row.documents,
  }));
};

/**
 * The overview: one call behind the analytics screen.
 *
 * Deliberately a single endpoint rather than six. The figures on that screen
 * are read together and have to be consistent with each other — a cash
 * balance from one moment beside a receivables figure from another is how a
 * dashboard starts lying — and one round trip is also what makes the screen
 * feel like it knows the answer.
 */
const overview = async ({ companyId, from, to, branchId }) => {
  const settings = await settingsService.require(companyId);
  const precision = settings.currencyPrecision;
  const at = _endOfDay(to);

  const defaults = settings.defaultAccounts || {};

  const [
    statement,
    receivables,
    payables,
    trend,
    topCustomers,
    topSuppliers,
    cash,
    bank,
  ] = await Promise.all([
    profitAndLoss({ companyId, from, to, branchId }),
    aging({ companyId, kind: "invoice", asAt: at }),
    aging({ companyId, kind: "bill", asAt: at }),
    monthlyTrend({ companyId, from, to, branchId }),
    topPartners({ companyId, kind: "invoice", from, to }),
    topPartners({ companyId, kind: "bill", from, to }),
    defaults.cash
      ? ledgerService
          .balanceAsAt({ companyId, accountId: defaults.cash, asAt: at })
          .catch(() => null)
      : null,
    defaults.bank
      ? ledgerService
          .balanceAsAt({ companyId, accountId: defaults.bank, asAt: at })
          .catch(() => null)
      : null,
  ]);

  const cashOnHand = cash || ZERO;
  const inBank = bank || ZERO;

  // What the company would have left if everybody paid and it paid everybody.
  const liquid = cashOnHand
    .plus(inBank)
    .plus(decimal(receivables.total))
    .minus(decimal(payables.total));

  const [openInvoices, overdueInvoices, openBills, overdueBills] =
    await Promise.all([
      TradeDocument.countDocuments({
        companyId,
        kind: "invoice",
        status: { $in: [...OUTSTANDING_STATUSES] },
      }),
      TradeDocument.countDocuments({
        companyId,
        kind: "invoice",
        status: { $in: [...OUTSTANDING_STATUSES] },
        dueDate: { $lt: new Date() },
      }),
      TradeDocument.countDocuments({
        companyId,
        kind: "bill",
        status: { $in: [...OUTSTANDING_STATUSES] },
      }),
      TradeDocument.countDocuments({
        companyId,
        kind: "bill",
        status: { $in: [...OUTSTANDING_STATUSES] },
        dueDate: { $lt: new Date() },
      }),
    ]);

  return {
    baseCurrency: settings.baseCurrency,
    currencyPrecision: precision,
    from: from ? periodService.startOfDay(from) : null,
    to: at,
    performance: {
      revenue: statement.revenue.total,
      expenses: statement.totalExpenses,
      grossProfit: statement.grossProfit,
      netProfit: statement.netProfit,
      netMargin: statement.netMargin,
    },
    money: {
      cash: cashOnHand.round(precision).toString(),
      bank: inBank.round(precision).toString(),
      onHand: cashOnHand.plus(inBank).round(precision).toString(),
      receivables: receivables.total,
      receivablesOverdue: receivables.overdue,
      payables: payables.total,
      payablesOverdue: payables.overdue,
      workingPosition: liquid.round(precision).toString(),
    },
    counts: {
      openInvoices,
      overdueInvoices,
      openBills,
      overdueBills,
    },
    trend,
    topCustomers,
    topSuppliers,
    receivablesBuckets: receivables.buckets,
    payablesBuckets: payables.buckets,
    bucketNames: receivables.bucketNames,
  };
};

module.exports = {
  profitAndLoss,
  balanceSheet,
  aging,
  monthlyTrend,
  topPartners,
  overview,
};
