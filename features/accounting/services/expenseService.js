const mongoose = require("mongoose");

const Expense = require("../models/expenseModel");
const ChartOfAccount = require("../models/chartOfAccountModel");
const settingsService = require("./settingsService");
const currencyService = require("./currencyService");
const periodService = require("./periodService");
const accountsService = require("./chartOfAccountsService");
const journalService = require("./journalService");
const partyService = require("./partyService");
const sequenceService = require("./sequenceService");
const audit = require("./accountingAuditService");
const ApiError = require("../../../utils/apiError");
const { decimal, ZERO } = require("../money");
const documentMath = require("../documentMath");
const { TAX_MODES, SETTLEMENT_SOURCES } = require("../accountingConstants");

/**
 * Money the company has already spent.
 *
 * The posting, written out:
 *
 *     debit   Transportation        300
 *     debit   Recoverable Tax        45
 *       credit  Cash on Hand                345
 *
 * The credit side is the point of difference from a purchase bill, which
 * credits payables and leaves a debt behind. An expense credits the cash or
 * bank account the money actually came out of, and is finished. Recording
 * something here that will in fact be paid later would overstate what the
 * company holds and understate what it owes, so the two documents stay
 * separate and the API says which is which.
 *
 * Everything else follows the same rules as the rest of the module: the
 * figures are computed from the lines rather than accepted, a draft touches
 * nothing, posting is idempotent on the expense's own id, and a posted
 * expense is corrected by a reversal rather than an edit.
 */

const _trimmed = (value) =>
  String(value === undefined || value === null ? "" : value).trim();

const _objectId = (value) => {
  const raw = _trimmed(value);
  return mongoose.Types.ObjectId.isValid(raw) ? raw : null;
};

const _utcDay = (value, field) => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new ApiError(`${field} is not a valid date`, 400);
  }
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
  );
};

const _buildLines = async ({ companyId, rawLines, precision, taxMode }) => {
  if (!Array.isArray(rawLines) || rawLines.length === 0) {
    throw new ApiError("An expense needs at least one line", 400);
  }

  const accountIds = rawLines.map((line) => _objectId(line.accountId));
  const missing = accountIds.findIndex((id) => !id);
  if (missing >= 0) {
    throw new ApiError(
      `Line ${missing + 1} needs an account — what was the money spent on?`,
      400
    );
  }

  const accounts = await accountsService.resolvePostable(companyId, accountIds);

  const computed = documentMath.computeDocument({
    lines: rawLines,
    precision,
    taxMode,
  });

  const lines = computed.lines.map((line) => {
    const account = accounts.get(String(accountIds[line.lineNo - 1]));

    if (line.net.isNegative()) {
      throw new ApiError(
        `Line ${line.lineNo}: an expense line is never negative. A refund is money received, not a negative expense.`,
        400
      );
    }

    return {
      lineNo: line.lineNo,
      description: _trimmed(line.raw.description),
      accountId: account._id,
      accountCode: account.code,
      accountName: account.name,
      quantity: line.quantity.toDecimal128(),
      unitPrice: line.unitPrice.toDecimal128(),
      discountPercent: line.discountPercent.toDecimal128(),
      taxPercent: line.taxPercent.toDecimal128(),
      discount: line.discount.toDecimal128(),
      net: line.net.toDecimal128(),
      tax: line.tax.toDecimal128(),
      total: line.total.toDecimal128(),
      branchId: _objectId(line.raw.branchId),
      departmentId: _objectId(line.raw.departmentId),
      costCenterId: _objectId(line.raw.costCenterId),
    };
  });

  if (computed.total.isZero()) {
    throw new ApiError("An expense of nothing is refused", 400);
  }

  return { lines, computed };
};

/**
 * The account the money came out of.
 *
 * Either one the caller named — which is what a company with three bank
 * accounts does — or the company's configured cash or bank default.
 */
const resolveFundingAccount = async (
  companyId,
  settings,
  { paidFrom, accountId }
) => {
  const explicit = _objectId(accountId);
  if (explicit) {
    const account = await ChartOfAccount.findOne({ companyId, _id: explicit });
    if (!account) throw new ApiError("That account does not exist", 400);
    if (!account.isActive) {
      throw new ApiError(`${account.code} ${account.name} is inactive`, 400);
    }
    if (!account.isPostable) {
      throw new ApiError(
        `${account.code} ${account.name} is a parent account; choose one of its children`,
        400
      );
    }
    return account;
  }

  const source = _trimmed(paidFrom) || "cash";
  if (!SETTLEMENT_SOURCES.includes(source)) {
    throw new ApiError("Money is paid out of cash or a bank account", 400);
  }

  const configured = _objectId((settings.defaultAccounts || {})[source]);
  if (!configured) {
    throw new ApiError(
      `No account is configured for ${source}. Set it in Accounting settings, or name the account to pay from.`,
      409
    );
  }

  const account = await ChartOfAccount.findOne({ companyId, _id: configured });
  if (!account) {
    throw new ApiError(
      `The configured ${source} account no longer exists. Check Accounting settings.`,
      409
    );
  }
  return account;
};

/** The recoverable-tax account, needed only when the expense carries tax. */
const _taxAccount = async (companyId, settings, taxTotal) => {
  if (decimal(taxTotal).isZero()) return null;

  const accountId = _objectId(
    (settings.defaultAccounts || {}).purchaseTaxReceivable
  );
  if (!accountId) {
    throw new ApiError(
      "This expense carries tax but no account is configured for recoverable purchase tax. Set it in Accounting settings.",
      409
    );
  }

  const account = await ChartOfAccount.findOne({ companyId, _id: accountId });
  if (!account) {
    throw new ApiError(
      "The recoverable purchase tax account no longer exists. Check Accounting settings.",
      409
    );
  }
  return account;
};

// ── Reading ─────────────────────────────────────────────────────────────────

const list = async ({
  companyId,
  status = null,
  partnerId = null,
  accountId = null,
  spentBy = null,
  from = null,
  to = null,
  search = "",
  limit = 50,
  skip = 0,
}) => {
  const filter = { companyId };

  if (status) filter.status = status;

  const party = _objectId(partnerId);
  if (party) filter.partnerId = party;

  const account = _objectId(accountId);
  if (account) filter["lines.accountId"] = account;

  const spender = _objectId(spentBy);
  if (spender) filter.spentBy = spender;

  if (from || to) {
    filter.date = {};
    if (from) filter.date.$gte = periodService.startOfDay(from);
    if (to) filter.date.$lte = periodService.endOfDay(to);
  }

  const term = _trimmed(search);
  if (term) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    filter.$or = [
      { number: { $regex: escaped, $options: "i" } },
      { partnerName: { $regex: escaped, $options: "i" } },
      { reference: { $regex: escaped, $options: "i" } },
      { "lines.description": { $regex: escaped, $options: "i" } },
    ];
  }

  const [expenses, total] = await Promise.all([
    Expense.find(filter)
      .sort({ date: -1, number: -1 })
      .skip(skip)
      .limit(Math.min(limit, 200)),
    Expense.countDocuments(filter),
  ]);

  return { expenses, total };
};

const get = async (companyId, expenseId) => {
  const expense = await Expense.findOne({ companyId, _id: expenseId });
  if (!expense) throw new ApiError("Expense not found", 404);
  return expense;
};

const getWithEntries = async (companyId, expenseId) => {
  const expense = await get(companyId, expenseId);
  const entries = await journalService.forSource(
    companyId,
    "expense",
    expense._id
  );
  return { expense, entries };
};

// ── Writing ─────────────────────────────────────────────────────────────────

const create = async (companyId, payload, actorId) => {
  const settings = await settingsService.require(companyId);
  const precision = settings.currencyPrecision;

  const date = _utcDay(payload.date || new Date(), "The expense date");

  const currency = (_trimmed(payload.currency) || settings.baseCurrency).toUpperCase();
  await currencyService.assertUsable(companyId, currency);

  const taxMode = _trimmed(payload.taxMode) || "exclusive";
  if (!TAX_MODES.includes(taxMode)) {
    throw new ApiError(`${taxMode} is not a way of stating tax`, 400);
  }

  const paidFrom = _trimmed(payload.paidFrom) || "cash";
  if (!SETTLEMENT_SOURCES.includes(paidFrom)) {
    throw new ApiError("Money is paid out of cash or a bank account", 400);
  }

  let partner = null;
  if (_objectId(payload.partnerId)) {
    partner = await partyService.requireRole(
      companyId,
      payload.partnerId,
      "supplier"
    );
  }

  const { lines, computed } = await _buildLines({
    companyId,
    rawLines: payload.lines,
    precision,
    taxMode,
  });

  const number = await sequenceService.next(companyId, "expense", date);

  const expense = await Expense.create({
    companyId,
    number,
    status: "draft",
    date,
    partnerId: partner ? partner._id : null,
    partnerName: partner ? partner.name : _trimmed(payload.partnerName),
    spentBy: _objectId(payload.spentBy),
    currency,
    baseCurrency: settings.baseCurrency,
    taxMode,
    paidFrom,
    paidFromAccountId: _objectId(payload.paidFromAccountId),
    lines,
    subtotal: computed.subtotal.toDecimal128(),
    discountTotal: computed.discountTotal.toDecimal128(),
    taxTotal: computed.taxTotal.toDecimal128(),
    total: computed.total.toDecimal128(),
    reference: _trimmed(payload.reference),
    notes: _trimmed(payload.notes),
    attachments: Array.isArray(payload.attachments) ? payload.attachments : [],
    createdBy: actorId ? String(actorId) : null,
  });

  await audit.record({
    companyId,
    actorId,
    action: "expense.created",
    targetType: "expense",
    targetId: expense._id,
    after: {
      number: expense.number,
      total: computed.total.toString(),
      currency,
      paidFrom,
    },
  });

  if (payload.post === true || payload.post === "true") {
    return post(companyId, expense._id, {}, actorId);
  }

  return expense;
};

const update = async (companyId, expenseId, payload, actorId) => {
  const expense = await get(companyId, expenseId);

  if (expense.status !== "draft") {
    throw new ApiError(
      `Expense ${expense.number} has been posted and cannot be edited. Reverse it and record a corrected one.`,
      409
    );
  }

  const settings = await settingsService.require(companyId);
  const precision = settings.currencyPrecision;

  const before = {
    date: expense.date,
    total: String(expense.total),
    paidFrom: expense.paidFrom,
    lines: expense.lines.length,
  };

  if (payload.date !== undefined) {
    expense.date = _utcDay(payload.date, "The expense date");
  }

  if (payload.currency !== undefined) {
    const currency = _trimmed(payload.currency).toUpperCase();
    await currencyService.assertUsable(companyId, currency);
    expense.currency = currency;
  }

  if (payload.taxMode !== undefined) {
    const taxMode = _trimmed(payload.taxMode);
    if (!TAX_MODES.includes(taxMode)) {
      throw new ApiError(`${taxMode} is not a way of stating tax`, 400);
    }
    expense.taxMode = taxMode;
  }

  if (payload.paidFrom !== undefined) {
    const paidFrom = _trimmed(payload.paidFrom);
    if (!SETTLEMENT_SOURCES.includes(paidFrom)) {
      throw new ApiError("Money is paid out of cash or a bank account", 400);
    }
    expense.paidFrom = paidFrom;
  }

  if (payload.paidFromAccountId !== undefined) {
    expense.paidFromAccountId = _objectId(payload.paidFromAccountId);
  }

  if (payload.partnerId !== undefined) {
    const partnerId = _objectId(payload.partnerId);
    if (partnerId) {
      const partner = await partyService.requireRole(
        companyId,
        partnerId,
        "supplier"
      );
      expense.partnerId = partner._id;
      expense.partnerName = partner.name;
    } else {
      expense.partnerId = null;
      expense.partnerName = "";
    }
  }

  if (payload.spentBy !== undefined) expense.spentBy = _objectId(payload.spentBy);

  if (payload.lines !== undefined) {
    const { lines, computed } = await _buildLines({
      companyId,
      rawLines: payload.lines,
      precision,
      taxMode: expense.taxMode,
    });
    expense.lines = lines;
    expense.subtotal = computed.subtotal.toDecimal128();
    expense.discountTotal = computed.discountTotal.toDecimal128();
    expense.taxTotal = computed.taxTotal.toDecimal128();
    expense.total = computed.total.toDecimal128();
  }

  if (payload.reference !== undefined) expense.reference = _trimmed(payload.reference);
  if (payload.notes !== undefined) expense.notes = _trimmed(payload.notes);
  if (Array.isArray(payload.attachments)) expense.attachments = payload.attachments;

  expense.updatedBy = actorId ? String(actorId) : null;
  await expense.save();

  await audit.record({
    companyId,
    actorId,
    action: "expense.updated",
    targetType: "expense",
    targetId: expense._id,
    before,
    after: {
      date: expense.date,
      total: String(expense.total),
      paidFrom: expense.paidFrom,
      lines: expense.lines.length,
    },
  });

  return expense;
};

const remove = async (companyId, expenseId, actorId) => {
  const expense = await get(companyId, expenseId);

  if (expense.status !== "draft") {
    throw new ApiError(
      `Expense ${expense.number} has been posted and cannot be deleted. Reverse it instead.`,
      409
    );
  }

  await expense.deleteOne();

  await audit.record({
    companyId,
    actorId,
    action: "expense.deleted",
    targetType: "expense",
    targetId: expense._id,
    before: { number: expense.number, total: String(expense.total) },
  });

  return { id: String(expense._id), number: expense.number };
};

const cancel = async (companyId, expenseId, { reason = "" } = {}, actorId) => {
  const expense = await get(companyId, expenseId);

  if (expense.status === "cancelled") return expense;
  if (expense.status !== "draft") {
    throw new ApiError(
      `Expense ${expense.number} has been posted; reverse it rather than cancelling it.`,
      409
    );
  }

  expense.status = "cancelled";
  expense.notes = _trimmed(reason) || expense.notes;
  expense.updatedBy = actorId ? String(actorId) : null;
  await expense.save();

  await audit.record({
    companyId,
    actorId,
    action: "expense.cancelled",
    targetType: "expense",
    targetId: expense._id,
    before: { status: "draft" },
    after: { status: "cancelled" },
    note: _trimmed(reason),
  });

  return expense;
};

/**
 * Posts the expense: the cost goes to the accounts it was charged to and the
 * money leaves cash or the bank.
 *
 * As everywhere in this module the entry is created first and the document
 * updated after, so a failure between the two leaves a posted entry and an
 * expense that a retry finishes, rather than an expense the books have never
 * heard of.
 */
const post = async (companyId, expenseId, payload = {}, actorId) => {
  const expense = await get(companyId, expenseId);

  if (expense.status !== "draft") {
    if (expense.status === "cancelled") {
      throw new ApiError(
        `Expense ${expense.number} was cancelled and cannot be posted`,
        409
      );
    }
    if (expense.status === "reversed") {
      throw new ApiError(
        `Expense ${expense.number} has been reversed; record a new one`,
        409
      );
    }
    return expense;
  }

  const settings = await settingsService.require(companyId);
  settingsService.assertNotLocked(settings, expense.date);
  await periodService.assertPostable(companyId, expense.date, { settings });

  const funding = await resolveFundingAccount(companyId, settings, {
    paidFrom: _trimmed(payload.paidFrom) || expense.paidFrom,
    accountId: payload.paidFromAccountId || expense.paidFromAccountId,
  });
  const taxAccount = await _taxAccount(companyId, settings, expense.taxTotal);

  const byAccount = new Map();
  for (const line of expense.lines) {
    const key = [
      String(line.accountId),
      String(line.branchId || ""),
      String(line.departmentId || ""),
      String(line.costCenterId || ""),
    ].join("|");
    const current = byAccount.get(key) || { account: line, net: ZERO };
    current.net = current.net.plus(decimal(line.net));
    byAccount.set(key, current);
  }

  const lines = [];
  for (const row of byAccount.values()) {
    if (row.net.isZero()) continue;
    lines.push({
      accountId: String(row.account.accountId),
      debit: row.net.toString(),
      currency: expense.currency,
      branchId: row.account.branchId || null,
      departmentId: row.account.departmentId || null,
      costCenterId: row.account.costCenterId || null,
      memo: row.account.description || row.account.accountName,
    });
  }

  if (taxAccount) {
    lines.push({
      accountId: String(taxAccount._id),
      debit: decimal(expense.taxTotal).toString(),
      currency: expense.currency,
      memo: "Recoverable tax",
    });
  }

  lines.push({
    accountId: String(funding._id),
    credit: decimal(expense.total).toString(),
    currency: expense.currency,
    memo: `Expense ${expense.number}`,
  });

  const { entry } = await journalService.postAutomatic(
    companyId,
    {
      operation: "expense.post",
      reference: String(expense._id),
      payload: {
        date: expense.date,
        currency: expense.currency,
        description: `Expense ${expense.number}${
          expense.partnerName ? ` — ${expense.partnerName}` : ""
        }`,
        reference: expense.reference || expense.number,
        kind: "automatic",
        source: {
          type: "expense",
          id: String(expense._id),
          reference: expense.number,
        },
        lines,
      },
    },
    actorId
  );

  const posted = await Expense.findOneAndUpdate(
    { companyId, _id: expense._id, status: "draft" },
    {
      $set: {
        status: "posted",
        journalEntryId: entry._id,
        paidFromAccountId: funding._id,
        paidFrom: _trimmed(payload.paidFrom) || expense.paidFrom,
        postedBy: actorId ? String(actorId) : null,
        postedAt: new Date(),
      },
    },
    { new: true }
  );

  if (!posted) return get(companyId, expenseId);

  await audit.record({
    companyId,
    actorId,
    action: "expense.posted",
    targetType: "expense",
    targetId: posted._id,
    before: { status: "draft" },
    after: {
      status: "posted",
      entry: entry.number,
      total: String(posted.total),
      paidFrom: `${funding.code} ${funding.name}`,
    },
  });

  return posted;
};

const reverse = async (
  companyId,
  expenseId,
  { date, reason = "" } = {},
  actorId
) => {
  const expense = await get(companyId, expenseId);

  if (expense.status === "reversed") return expense;
  if (expense.status !== "posted") {
    throw new ApiError(
      `Expense ${expense.number} has not been posted; delete or cancel it instead`,
      409
    );
  }
  if (!expense.journalEntryId) {
    throw new ApiError(
      `Expense ${expense.number} has no journal entry to reverse`,
      500
    );
  }

  const reversal = await journalService.reverse(
    companyId,
    expense.journalEntryId,
    { date, reason: _trimmed(reason) || `Reversal of expense ${expense.number}` },
    actorId
  );

  const reversed = await Expense.findOneAndUpdate(
    { companyId, _id: expense._id, status: "posted" },
    {
      $set: {
        status: "reversed",
        reversalEntryId: reversal._id,
        reversalReason: _trimmed(reason),
        updatedBy: actorId ? String(actorId) : null,
      },
    },
    { new: true }
  );

  await audit.record({
    companyId,
    actorId,
    action: "expense.reversed",
    targetType: "expense",
    targetId: expense._id,
    before: { status: "posted" },
    after: { status: "reversed", reversalEntry: reversal.number },
    note: _trimmed(reason),
  });

  return reversed || get(companyId, expenseId);
};

module.exports = {
  list,
  get,
  getWithEntries,
  create,
  update,
  remove,
  cancel,
  post,
  reverse,
  resolveFundingAccount,
};
