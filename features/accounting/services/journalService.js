const mongoose = require("mongoose");

const JournalEntry = require("../models/journalEntryModel");
const settingsService = require("./settingsService");
const periodService = require("./periodService");
const currencyService = require("./currencyService");
const accountsService = require("./chartOfAccountsService");
const sequenceService = require("./sequenceService");
const idempotency = require("./idempotencyService");
const audit = require("./accountingAuditService");
const { withTransaction } = require("./withTransaction");
const ApiError = require("../../../utils/apiError");
const { decimal, sum, toStored, ZERO } = require("../money");
const { ENTRY_KINDS, SOURCE_TYPES, RATE_SCALE } = require("../accountingConstants");

/**
 * The double-entry engine.
 *
 * Everything that affects the books goes through `createDraft` → `post`, or
 * through `postAutomatic`, which does both in one transaction on behalf of an
 * operational document (a payroll run, an invoice, an expense).
 *
 * The rules, and where each is enforced:
 *
 *  - **Debits equal credits**, in the base currency. Computed here from the
 *    lines with exact decimal arithmetic, and re-checked by the model's
 *    `pre('validate')` so nothing can save an unbalanced entry even if it
 *    bypasses this file.
 *  - **Posting needs an open period** and a date after the lock date, through
 *    `periodService.assertPostable`.
 *  - **A posted entry is immutable.** Edits and deletes are refused for
 *    anything but a draft; correction is `reverse`.
 *  - **Automatic postings are idempotent.** `postAutomatic` claims
 *    `{operation, reference}` before it writes, so a retried payroll post
 *    returns the first entry instead of creating a second one.
 *  - **Translation is historical.** Each line stores the rate used and the
 *    base amounts it produced, so a report re-run next year reproduces this
 *    year's figure.
 *
 * Multi-document work runs in a transaction when the deployment supports one
 * (Atlas does). `_withTransaction` falls back to running the same work
 * without a session when the server has no replica set, and says so in the
 * log rather than pretending the operation was atomic.
 */

/**
 * Runs `work` in a transaction, or without one where none is available.
 *
 * The implementation moved to `withTransaction.js` when Phase 2's salary,
 * leave and loan services needed the same behaviour; this alias keeps the
 * call sites in this file reading as they did.
 */
const _withTransaction = (work) => withTransaction(work);

/**
 * Turns the lines a caller supplied into stored journal lines.
 *
 * This is where translation happens and where the entry's balance is decided.
 * Every line gets:
 *
 *  - its own-currency debit/credit, rounded to that currency's precision;
 *  - the rate in force on the entry's date;
 *  - the base-currency amounts that rate produced, rounded to the base
 *    precision.
 *
 * The balance is checked on the **base** amounts, which is the only check
 * that means anything in a multi-currency entry — two lines in different
 * currencies are equal only after translation.
 */
const _buildLines = async ({
  companyId,
  settings,
  date,
  entryCurrency,
  rawLines,
}) => {
  if (!Array.isArray(rawLines) || rawLines.length < 2) {
    throw new ApiError("A journal entry needs at least two lines", 400);
  }

  const accountIds = rawLines.map((line) => line.accountId).filter(Boolean);
  if (accountIds.length !== rawLines.length) {
    throw new ApiError("Every journal line needs an account", 400);
  }

  const accounts = await accountsService.resolvePostable(companyId, accountIds);

  const base = settings.baseCurrency;
  const basePrecision = settings.currencyPrecision;

  // One rate lookup per distinct currency, not per line: a fifty-line payroll
  // entry in one currency should not make fifty identical queries.
  const currencies = new Set();
  for (const line of rawLines) {
    currencies.add(
      String(line.currency || entryCurrency || base).toUpperCase()
    );
  }

  const rates = new Map();
  const precisions = new Map();
  for (const code of currencies) {
    const currency = await currencyService.assertUsable(companyId, code);
    precisions.set(code, currency.precision);
    rates.set(code, await currencyService.rateOn(companyId, code, base, date));
  }

  const lines = [];
  let lineNo = 0;

  for (const raw of rawLines) {
    lineNo += 1;

    const code = String(raw.currency || entryCurrency || base).toUpperCase();
    const precision = precisions.get(code);
    const rate = rates.get(code);

    const debit = decimal(raw.debit).round(precision);
    const credit = decimal(raw.credit).round(precision);

    if (debit.isNegative() || credit.isNegative()) {
      throw new ApiError(
        `Line ${lineNo}: amounts are never negative — put the amount on the other side instead`,
        400
      );
    }
    if (!debit.isZero() && !credit.isZero()) {
      throw new ApiError(
        `Line ${lineNo}: a line is either a debit or a credit, not both`,
        400
      );
    }
    if (debit.isZero() && credit.isZero()) {
      throw new ApiError(`Line ${lineNo}: has no amount`, 400);
    }

    const account = accounts.get(String(raw.accountId));

    // An account pinned to a currency only takes lines in that currency;
    // otherwise its balance would be a sum of two different things.
    if (account.currency && account.currency !== code) {
      throw new ApiError(
        `Line ${lineNo}: ${account.code} ${account.name} is held in ${account.currency}, not ${code}`,
        400
      );
    }
    if (
      account.branchId &&
      raw.branchId &&
      String(account.branchId) !== String(raw.branchId)
    ) {
      throw new ApiError(
        `Line ${lineNo}: ${account.code} ${account.name} belongs to another branch`,
        400
      );
    }

    lines.push({
      lineNo,
      accountId: account._id,
      accountCode: account.code,
      accountName: account.name,
      debit: debit.toDecimal128(),
      credit: credit.toDecimal128(),
      currency: code,
      fxRate: toStored(rate, RATE_SCALE),
      baseDebit: toStored(debit.times(rate), basePrecision),
      baseCredit: toStored(credit.times(rate), basePrecision),
      branchId: raw.branchId || null,
      departmentId: raw.departmentId || null,
      costCenterId: raw.costCenterId || null,
      employeeId: raw.employeeId || null,
      memo: raw.memo || "",
    });
  }

  const totalDebit = sum(lines.map((line) => line.baseDebit));
  const totalCredit = sum(lines.map((line) => line.baseCredit));

  if (!totalDebit.equals(totalCredit)) {
    const difference = totalDebit.minus(totalCredit);
    throw new ApiError(
      `The entry does not balance: debits total ${totalDebit.toString()} ${base} and credits ${totalCredit.toString()} ${base}, a difference of ${difference.toString()}.`,
      400
    );
  }

  if (totalDebit.isZero()) {
    throw new ApiError("An entry of zero changes nothing and is refused", 400);
  }

  return { lines, totalDebit, totalCredit };
};

// ── Creating and editing drafts ─────────────────────────────────────────────

/**
 * Creates a draft entry.
 *
 * A draft is validated as strictly as a posting — it balances, its accounts
 * are postable, its currencies have rates — because a draft that could never
 * be posted is a trap rather than a work in progress. The one thing a draft
 * does not need is an open period at *creation* time; that is checked when it
 * is posted, and again here only so an operator is not allowed to start work
 * that is already impossible.
 */
const createDraft = async (companyId, payload, actorId, { session } = {}) => {
  const settings = await settingsService.require(companyId);
  const date = payload.date ? new Date(payload.date) : new Date();

  if (Number.isNaN(date.getTime())) {
    throw new ApiError("A journal entry needs a valid date", 400);
  }

  const { period, fiscalYear } = await periodService.assertPostable(
    companyId,
    date,
    { settings }
  );

  const kind = payload.kind && ENTRY_KINDS.includes(payload.kind)
    ? payload.kind
    : "manual";
  const entryCurrency = String(
    payload.currency || settings.baseCurrency
  ).toUpperCase();
  await currencyService.assertUsable(companyId, entryCurrency);

  const sourceType =
    payload.source && SOURCE_TYPES.includes(payload.source.type)
      ? payload.source.type
      : "manual";

  const { lines, totalDebit, totalCredit } = await _buildLines({
    companyId,
    settings,
    date,
    entryCurrency,
    rawLines: payload.lines,
  });

  const number = await sequenceService.next(
    companyId,
    "journalEntry",
    date,
    { session }
  );

  const [entry] = await JournalEntry.create(
    [
      {
        companyId,
        number,
        date,
        periodId: period._id,
        fiscalYearId: fiscalYear._id,
        status: "draft",
        kind,
        currency: entryCurrency,
        baseCurrency: settings.baseCurrency,
        description: payload.description || "",
        reference: payload.reference || "",
        lines,
        totalDebit: totalDebit.toDecimal128(),
        totalCredit: totalCredit.toDecimal128(),
        source: {
          type: sourceType,
          id: (payload.source && payload.source.id) || null,
          reference: (payload.source && payload.source.reference) || "",
        },
        idempotencyKey: payload.idempotencyKey || null,
        attachments: Array.isArray(payload.attachments) ? payload.attachments : [],
        createdBy: actorId ? String(actorId) : null,
      },
    ],
    session ? { session } : {}
  );

  await audit.record({
    companyId,
    actorId,
    action: "journalEntry.created",
    targetType: "journalEntry",
    targetId: entry._id,
    after: {
      number: entry.number,
      date: date.toISOString(),
      totalDebit: totalDebit.toString(),
      lines: lines.length,
    },
  });

  return entry;
};

/** Replaces a draft's content. Refused for anything that is not a draft. */
const updateDraft = async (companyId, entryId, payload, actorId) => {
  const entry = await getById(companyId, entryId);

  if (entry.status !== "draft") {
    throw new ApiError(
      `Entry ${entry.number} is ${entry.status} and cannot be edited. Post a reversing or adjusting entry instead.`,
      409
    );
  }

  const settings = await settingsService.require(companyId);
  const date = payload.date ? new Date(payload.date) : entry.date;
  const { period, fiscalYear } = await periodService.assertPostable(
    companyId,
    date,
    { settings }
  );

  const before = {
    date: entry.date,
    description: entry.description,
    reference: entry.reference,
    totalDebit: String(entry.totalDebit),
    lines: entry.lines.length,
  };

  const entryCurrency = String(
    payload.currency || entry.currency
  ).toUpperCase();
  await currencyService.assertUsable(companyId, entryCurrency);

  if (payload.lines) {
    const { lines, totalDebit, totalCredit } = await _buildLines({
      companyId,
      settings,
      date,
      entryCurrency,
      rawLines: payload.lines,
    });
    entry.lines = lines;
    entry.totalDebit = totalDebit.toDecimal128();
    entry.totalCredit = totalCredit.toDecimal128();
  }

  entry.date = date;
  entry.periodId = period._id;
  entry.fiscalYearId = fiscalYear._id;
  entry.currency = entryCurrency;
  if (payload.description !== undefined) entry.description = payload.description;
  if (payload.reference !== undefined) entry.reference = payload.reference;
  if (payload.kind && ENTRY_KINDS.includes(payload.kind)) entry.kind = payload.kind;
  if (Array.isArray(payload.attachments)) entry.attachments = payload.attachments;
  entry.updatedBy = actorId ? String(actorId) : null;

  await entry.save();

  await audit.record({
    companyId,
    actorId,
    action: "journalEntry.updated",
    targetType: "journalEntry",
    targetId: entry._id,
    before,
    after: {
      date: entry.date,
      description: entry.description,
      reference: entry.reference,
      totalDebit: String(entry.totalDebit),
      lines: entry.lines.length,
    },
  });

  return entry;
};

/** Deletes a draft. A posted entry is reversed, never deleted. */
const deleteDraft = async (companyId, entryId, actorId) => {
  const entry = await getById(companyId, entryId);

  if (entry.status !== "draft") {
    throw new ApiError(
      `Entry ${entry.number} is ${entry.status} and cannot be deleted. Reverse it instead.`,
      409
    );
  }

  const settings = await settingsService.require(companyId);
  settingsService.assertNotLocked(settings, entry.date);

  await entry.deleteOne();

  await audit.record({
    companyId,
    actorId,
    action: "journalEntry.deleted",
    targetType: "journalEntry",
    targetId: entry._id,
    before: {
      number: entry.number,
      date: entry.date,
      totalDebit: String(entry.totalDebit),
    },
  });

  return { id: String(entry._id), number: entry.number };
};

// ── Posting ─────────────────────────────────────────────────────────────────

/**
 * Posts a draft.
 *
 * The transition that makes the entry part of the books, and the point after
 * which it cannot change. Idempotent on the entry id: posting twice returns
 * the posted entry rather than failing or double-counting, because a client
 * that retries after a dropped response has done nothing wrong.
 */
const post = async (companyId, entryId, actorId, { note = "" } = {}) => {
  const entry = await getById(companyId, entryId);

  if (entry.status === "posted") return entry;
  if (entry.status === "reversed") {
    throw new ApiError(
      `Entry ${entry.number} has already been reversed`,
      409
    );
  }

  const settings = await settingsService.require(companyId);
  await periodService.assertPostable(companyId, entry.date, { settings });

  if (!entry.isBalanced()) {
    const totals = entry.computeTotals();
    throw new ApiError(
      `Entry ${entry.number} does not balance (${totals.debit.toString()} against ${totals.credit.toString()}) and cannot be posted`,
      400
    );
  }

  return _withTransaction(async (session) => {
    // Re-read inside the transaction so two simultaneous posts cannot both
    // see a draft. The status filter is the lock: the second one matches
    // nothing.
    const claimed = await JournalEntry.findOneAndUpdate(
      { companyId, _id: entry._id, status: "draft" },
      {
        $set: {
          status: "posted",
          postedBy: actorId ? String(actorId) : null,
          postedAt: new Date(),
        },
      },
      { new: true, ...(session ? { session } : {}) }
    );

    if (!claimed) {
      // Somebody else posted it between the check and here. That is a
      // success, not a conflict.
      return JournalEntry.findOne({ companyId, _id: entry._id });
    }

    await accountsService.markPosted(
      companyId,
      claimed.lines.map((line) => line.accountId),
      { session }
    );

    await audit.record({
      companyId,
      actorId,
      action: "journalEntry.posted",
      targetType: "journalEntry",
      targetId: claimed._id,
      before: { status: "draft" },
      after: {
        status: "posted",
        number: claimed.number,
        totalDebit: String(claimed.totalDebit),
      },
      note,
    });

    return claimed;
  });
};

/**
 * Creates and posts an entry on behalf of an operational document.
 *
 * This is the only way the rest of the module posts: payroll, invoices,
 * expenses and bank transfers all call it with their own `source` and an
 * idempotency reference, so a retry of any of them is harmless.
 *
 * Returns `{entry, replayed}`. `replayed: true` means the operation had
 * already been performed and the entry returned is the original — the caller
 * should treat that as success and must not adjust any balance a second time.
 */
const postAutomatic = async (
  companyId,
  { operation, reference, payload },
  actorId
) => {
  if (!operation || !reference) {
    throw new ApiError(
      "An automatic posting needs an operation and a reference so it can be made idempotent",
      500
    );
  }

  const outcome = await idempotency.run(
    { companyId, operation, reference, actorId },
    async () =>
      _withTransaction(async (session) => {
        const draft = await createDraft(
          companyId,
          { ...payload, kind: payload.kind || "automatic" },
          actorId,
          { session }
        );

        const posted = await JournalEntry.findOneAndUpdate(
          { companyId, _id: draft._id, status: "draft" },
          {
            $set: {
              status: "posted",
              postedBy: actorId ? String(actorId) : null,
              postedAt: new Date(),
            },
          },
          { new: true, ...(session ? { session } : {}) }
        );

        await accountsService.markPosted(
          companyId,
          posted.lines.map((line) => line.accountId),
          { session }
        );

        await audit.record({
          companyId,
          actorId,
          actorKind: actorId ? "user" : "system",
          action: "journalEntry.posted",
          targetType: "journalEntry",
          targetId: posted._id,
          after: {
            status: "posted",
            number: posted.number,
            source: payload.source,
            totalDebit: String(posted.totalDebit),
          },
          note: `Automatic posting: ${operation}`,
        });

        return {
          resultType: "journalEntry",
          resultId: posted._id,
          value: posted,
        };
      })
  );

  if (outcome.replayed) {
    const existing = await JournalEntry.findOne({
      companyId,
      _id: outcome.resultId,
    });
    return { entry: existing, replayed: true };
  }

  return { entry: outcome.value, replayed: false };
};

/**
 * Reverses a posted entry.
 *
 * The correction mechanism, and the reason nothing here ever edits history: a
 * reversal is a new entry with every debit and credit swapped, posted on a
 * date the caller chooses (today by default, or the original date when the
 * period is still open and the company wants the correction in the same
 * period). Both entries stay, both are readable, and the net effect on every
 * account is zero.
 *
 * Idempotent: an entry that has already been reversed returns its reversal
 * rather than producing a second one.
 */
const reverse = async (companyId, entryId, { date, reason = "" } = {}, actorId) => {
  const entry = await getById(companyId, entryId);

  if (entry.status === "draft") {
    throw new ApiError(
      `Entry ${entry.number} is a draft; delete it rather than reversing it`,
      409
    );
  }
  if (entry.status === "reversed" && entry.reversedBy) {
    return JournalEntry.findOne({ companyId, _id: entry.reversedBy });
  }

  const settings = await settingsService.require(companyId);
  const reversalDate = date ? new Date(date) : new Date();

  // Both ends matter: the original's period must be open to be marked
  // reversed, and the reversal's own period must be open to be posted into.
  await periodService.assertPostable(companyId, entry.date, { settings });
  const { period, fiscalYear } = await periodService.assertPostable(
    companyId,
    reversalDate,
    { settings }
  );

  return _withTransaction(async (session) => {
    const number = await sequenceService.next(
      companyId,
      "journalEntry",
      reversalDate,
      { session }
    );

    const swapped = entry.lines.map((line) => ({
      lineNo: line.lineNo,
      accountId: line.accountId,
      accountCode: line.accountCode,
      accountName: line.accountName,
      // The swap. Amounts and rates are copied exactly rather than
      // re-translated: a reversal must undo precisely what was done, and
      // today's rate would leave a residue in the base currency.
      debit: line.credit,
      credit: line.debit,
      currency: line.currency,
      fxRate: line.fxRate,
      baseDebit: line.baseCredit,
      baseCredit: line.baseDebit,
      branchId: line.branchId,
      departmentId: line.departmentId,
      costCenterId: line.costCenterId,
      employeeId: line.employeeId,
      memo: line.memo,
    }));

    const [reversal] = await JournalEntry.create(
      [
        {
          companyId,
          number,
          date: reversalDate,
          periodId: period._id,
          fiscalYearId: fiscalYear._id,
          status: "posted",
          kind: "reversing",
          currency: entry.currency,
          baseCurrency: entry.baseCurrency,
          description: `Reversal of ${entry.number}${entry.description ? `: ${entry.description}` : ""}`,
          reference: entry.reference,
          lines: swapped,
          totalDebit: entry.totalCredit,
          totalCredit: entry.totalDebit,
          source: {
            type: entry.source ? entry.source.type : "manual",
            id: entry.source ? entry.source.id : null,
            reference: entry.source ? entry.source.reference : "",
          },
          reversalOf: entry._id,
          reversalReason: reason,
          createdBy: actorId ? String(actorId) : null,
          postedBy: actorId ? String(actorId) : null,
          postedAt: new Date(),
        },
      ],
      session ? { session } : {}
    );

    // The original is marked, not changed: `status` and `reversedBy` are the
    // only fields the model lets a posted entry move.
    await JournalEntry.updateOne(
      { companyId, _id: entry._id, status: "posted" },
      {
        $set: {
          status: "reversed",
          reversedBy: reversal._id,
          reversalReason: reason,
          updatedBy: actorId ? String(actorId) : null,
        },
      },
      session ? { session } : {}
    );

    await audit.record({
      companyId,
      actorId,
      action: "journalEntry.reversed",
      targetType: "journalEntry",
      targetId: entry._id,
      before: { status: "posted" },
      after: { status: "reversed", reversedBy: String(reversal._id), reversalNumber: reversal.number },
      note: reason,
    });

    return reversal;
  });
};

// ── Reading ─────────────────────────────────────────────────────────────────

const getById = async (companyId, entryId) => {
  const entry = await JournalEntry.findOne({ companyId, _id: entryId });
  if (!entry) throw new ApiError("Journal entry not found", 404);
  return entry;
};

const list = async ({
  companyId,
  status,
  kind,
  from,
  to,
  accountId,
  branchId,
  departmentId,
  sourceType,
  sourceId,
  search,
  limit = 50,
  skip = 0,
}) => {
  const filter = { companyId };
  if (status) filter.status = status;
  if (kind) filter.kind = kind;
  if (from || to) {
    filter.date = {};
    if (from) filter.date.$gte = periodService.startOfDay(from);
    if (to) filter.date.$lte = periodService.endOfDay(to);
  }
  if (accountId) filter["lines.accountId"] = accountId;
  if (branchId) filter["lines.branchId"] = branchId;
  if (departmentId) filter["lines.departmentId"] = departmentId;
  if (sourceType) filter["source.type"] = sourceType;
  if (sourceId) filter["source.id"] = sourceId;
  if (search && String(search).trim()) {
    const escaped = String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    filter.$or = [
      { number: { $regex: escaped, $options: "i" } },
      { description: { $regex: escaped, $options: "i" } },
      { reference: { $regex: escaped, $options: "i" } },
    ];
  }

  const [entries, total] = await Promise.all([
    JournalEntry.find(filter)
      .sort({ date: -1, number: -1 })
      .skip(skip)
      .limit(Math.min(limit, 200)),
    JournalEntry.countDocuments(filter),
  ]);

  return { entries, total };
};

/**
 * The entries a document produced, for the "accounting" tab of an invoice or
 * a payroll run — the link the brief requires between every operational
 * document and its accounting records.
 */
const forSource = (companyId, sourceType, sourceId) =>
  JournalEntry.find({
    companyId,
    "source.type": sourceType,
    "source.id": sourceId,
  }).sort({ date: 1, number: 1 });

module.exports = {
  createDraft,
  updateDraft,
  deleteDraft,
  post,
  postAutomatic,
  reverse,
  getById,
  list,
  forSource,
  // Exported for the tests, which exercise the balance and translation rules
  // without a database behind them.
  _buildLines,
  _withTransaction,
  ZERO,
};
