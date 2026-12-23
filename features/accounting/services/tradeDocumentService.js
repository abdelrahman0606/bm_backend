const mongoose = require("mongoose");

const TradeDocument = require("../models/tradeDocumentModel");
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
const {
  TAX_MODES,
  OUTSTANDING_STATUSES,
} = require("../accountingConstants");

/**
 * Sales invoices and purchase bills.
 *
 * The two are mirror images of one transaction, so they are one service with
 * a table of differences rather than two files that agree today and disagree
 * after the first bug fix. [KINDS] holds every asymmetry there is: which part
 * the party plays, which sequence numbers the document, which control account
 * carries the balance, which tax account the tax lands in, and which way
 * round the posting goes.
 *
 * What the posting looks like, written out once because it is the thing this
 * file exists to do. A sales invoice of 1 150 (1 000 of services at 15 % tax):
 *
 *     debit   Accounts Receivable   1 150
 *       credit  Service Revenue              1 000
 *       credit  Sales Tax Payable              150
 *
 * A purchase bill is the same entry read backwards: the expense accounts and
 * the recoverable tax are debited, and the payable is credited. Neither is
 * hardcoded to an account code — every account comes from the company's own
 * chart through its configured defaults.
 *
 * The rules:
 *
 *  - **A draft touches nothing.** It can be edited and deleted; it is not in
 *    the books and does not appear in a receivables figure.
 *  - **Posting is idempotent**, through `journalService.postAutomatic` keyed
 *    on the document's own id, so a retried request returns the first entry
 *    rather than billing the customer twice.
 *  - **A posted document is immutable.** Correction is a reversal and a new
 *    document, exactly as it is for the journal entry behind it.
 *  - **Settlement is arithmetic, not an edit.** `settle` moves `amountPaid`
 *    in a single atomic update that also recomputes `amountDue` and the
 *    status, and refuses by not matching when the move would over- or
 *    under-pay the document. That refusal is what makes concurrent payments
 *    safe.
 */

const KINDS = Object.freeze({
  invoice: Object.freeze({
    kind: "invoice",
    label: "Invoice",
    /** What a sales invoice calls the thing in messages. */
    noun: "invoice",
    role: "customer",
    sequenceKey: "invoice",
    sourceType: "invoice",
    /** The control account that carries the balance. */
    controlKey: "accountsReceivable",
    controlLabel: "accounts receivable",
    partnerAccountField: "receivableAccountId",
    taxKey: "salesTaxPayable",
    taxLabel: "sales tax payable",
    /** The side the control account and the document lines each take. */
    controlSide: "debit",
    lineSide: "credit",
    auditTarget: "salesInvoice",
    actions: Object.freeze({
      created: "invoice.created",
      updated: "invoice.updated",
      deleted: "invoice.deleted",
      posted: "invoice.posted",
      cancelled: "invoice.cancelled",
      reversed: "invoice.reversed",
    }),
  }),
  bill: Object.freeze({
    kind: "bill",
    label: "Bill",
    noun: "bill",
    role: "supplier",
    sequenceKey: "purchaseBill",
    sourceType: "purchaseBill",
    controlKey: "accountsPayable",
    controlLabel: "accounts payable",
    partnerAccountField: "payableAccountId",
    taxKey: "purchaseTaxReceivable",
    taxLabel: "recoverable purchase tax",
    controlSide: "credit",
    lineSide: "debit",
    auditTarget: "purchaseBill",
    actions: Object.freeze({
      created: "bill.created",
      updated: "bill.updated",
      deleted: "bill.deleted",
      posted: "bill.posted",
      cancelled: "bill.cancelled",
      reversed: "bill.reversed",
    }),
  }),
});

/** The descriptor for a kind, or a 500 — an unknown kind is a bug here. */
const _kind = (kind) => {
  const descriptor = KINDS[kind];
  if (!descriptor) {
    throw new ApiError(`Unknown trade document kind: ${kind}`, 500);
  }
  return descriptor;
};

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

/**
 * The lines, computed and resolved.
 *
 * Every figure on a line is worked out here from quantity, price, discount
 * and tax rate — nothing a client sends as a total is kept. The account on
 * each line is checked for postability in one query, and its code and name
 * are denormalized onto the line so a listing need not join the chart.
 */
const _buildLines = async ({ companyId, rawLines, precision, taxMode }) => {
  if (!Array.isArray(rawLines) || rawLines.length === 0) {
    throw new ApiError("A document needs at least one line", 400);
  }

  const accountIds = rawLines.map((line) => _objectId(line.accountId));
  const missing = accountIds.findIndex((id) => !id);
  if (missing >= 0) {
    throw new ApiError(`Line ${missing + 1} needs an account`, 400);
  }

  const accounts = await accountsService.resolvePostable(companyId, accountIds);

  const computed = documentMath.computeDocument({
    lines: rawLines,
    precision,
    taxMode,
  });

  const lines = computed.lines.map((line) => {
    // `computeDocument` keeps the caller's order, so line N's account is the
    // Nth of the ids that were resolved — read from the normalized list
    // rather than from the raw payload, which may be whitespace or a string
    // the map was not keyed by.
    const account = accounts.get(String(accountIds[line.lineNo - 1]));

    if (line.net.isNegative()) {
      throw new ApiError(
        `Line ${line.lineNo}: a negative line is a credit note, not a line of this document`,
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
    throw new ApiError(
      "A document for nothing is refused; give the lines an amount",
      400
    );
  }

  return { lines, computed };
};

/**
 * Where this document's balance is held: the party's own account if they have
 * one, otherwise the company's configured default.
 */
const _controlAccount = async (companyId, descriptor, partner, settings) => {
  const override = _objectId(partner[descriptor.partnerAccountField]);
  const configured = _objectId((settings.defaultAccounts || {})[descriptor.controlKey]);
  const accountId = override || configured;

  if (!accountId) {
    throw new ApiError(
      `No account is configured for ${descriptor.controlLabel}. Set it in Accounting settings before posting ${descriptor.noun}s.`,
      409
    );
  }

  const account = await ChartOfAccount.findOne({ companyId, _id: accountId });
  if (!account) {
    throw new ApiError(
      `The ${descriptor.controlLabel} account no longer exists. Check Accounting settings.`,
      409
    );
  }
  return account;
};

/** The tax account, required only when the document actually carries tax. */
const _taxAccount = async (companyId, descriptor, settings, taxTotal) => {
  if (decimal(taxTotal).isZero()) return null;

  const accountId = _objectId((settings.defaultAccounts || {})[descriptor.taxKey]);
  if (!accountId) {
    throw new ApiError(
      `This ${descriptor.noun} carries tax but no account is configured for ${descriptor.taxLabel}. Set it in Accounting settings.`,
      409
    );
  }

  const account = await ChartOfAccount.findOne({ companyId, _id: accountId });
  if (!account) {
    throw new ApiError(
      `The ${descriptor.taxLabel} account no longer exists. Check Accounting settings.`,
      409
    );
  }
  return account;
};

// ── Reading ─────────────────────────────────────────────────────────────────

const list = async ({
  companyId,
  kind,
  status = null,
  partnerId = null,
  from = null,
  to = null,
  search = "",
  outstandingOnly = false,
  overdueOnly = false,
  limit = 50,
  skip = 0,
}) => {
  const descriptor = _kind(kind);
  const filter = { companyId, kind: descriptor.kind };

  if (status) filter.status = status;
  if (outstandingOnly || overdueOnly) {
    filter.status = { $in: [...OUTSTANDING_STATUSES] };
  }
  if (overdueOnly) filter.dueDate = { $lt: new Date() };

  const party = _objectId(partnerId);
  if (party) filter.partnerId = party;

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
    ];
  }

  const [documents, total] = await Promise.all([
    TradeDocument.find(filter)
      .sort({ date: -1, number: -1 })
      .skip(skip)
      .limit(Math.min(limit, 200)),
    TradeDocument.countDocuments(filter),
  ]);

  return { documents, total };
};

const get = async (companyId, kind, documentId) => {
  const descriptor = _kind(kind);
  const document = await TradeDocument.findOne({
    companyId,
    kind: descriptor.kind,
    _id: documentId,
  });
  if (!document) {
    throw new ApiError(`${descriptor.label} not found`, 404);
  }
  return document;
};

/** A document with the journal entries it produced, for its accounting tab. */
const getWithEntries = async (companyId, kind, documentId) => {
  const descriptor = _kind(kind);
  const document = await get(companyId, kind, documentId);
  const entries = await journalService.forSource(
    companyId,
    descriptor.sourceType,
    document._id
  );
  return { document, entries };
};

// ── Writing ─────────────────────────────────────────────────────────────────

const create = async (companyId, kind, payload, actorId) => {
  const descriptor = _kind(kind);
  const settings = await settingsService.require(companyId);
  const precision = settings.currencyPrecision;

  const partner = await partyService.requireRole(
    companyId,
    payload.partnerId,
    descriptor.role
  );

  const date = _utcDay(payload.date || new Date(), "The document date");

  // The due date is proposed from the party's terms rather than copied from
  // the document date: "due on receipt" and "no terms agreed" look the same
  // in a report and are different conversations with the customer.
  const dueDate = payload.dueDate
    ? _utcDay(payload.dueDate, "The due date")
    : new Date(date.getTime() + (partner.paymentTermsDays || 0) * 86400000);

  if (dueDate < date) {
    throw new ApiError("A document cannot fall due before it is issued", 400);
  }

  const currency = (
    _trimmed(payload.currency) ||
    partner.currency ||
    settings.baseCurrency
  ).toUpperCase();
  await currencyService.assertUsable(companyId, currency);

  const taxMode = _trimmed(payload.taxMode) || "exclusive";
  if (!TAX_MODES.includes(taxMode)) {
    throw new ApiError(`${taxMode} is not a way of stating tax`, 400);
  }

  const { lines, computed } = await _buildLines({
    companyId,
    rawLines: payload.lines,
    precision,
    taxMode,
  });

  const number = await sequenceService.next(
    companyId,
    descriptor.sequenceKey,
    date
  );

  const document = await TradeDocument.create({
    companyId,
    kind: descriptor.kind,
    number,
    status: "draft",
    partnerId: partner._id,
    partnerName: partner.name,
    date,
    dueDate,
    currency,
    baseCurrency: settings.baseCurrency,
    taxMode,
    lines,
    subtotal: computed.subtotal.toDecimal128(),
    discountTotal: computed.discountTotal.toDecimal128(),
    taxTotal: computed.taxTotal.toDecimal128(),
    total: computed.total.toDecimal128(),
    amountPaid: ZERO.toDecimal128(),
    amountDue: computed.total.toDecimal128(),
    reference: _trimmed(payload.reference),
    notes: _trimmed(payload.notes),
    attachments: Array.isArray(payload.attachments) ? payload.attachments : [],
    createdBy: actorId ? String(actorId) : null,
  });

  await audit.record({
    companyId,
    actorId,
    action: descriptor.actions.created,
    targetType: descriptor.auditTarget,
    targetId: document._id,
    after: {
      number: document.number,
      partner: partner.name,
      total: computed.total.toString(),
      currency,
    },
  });

  // `post: true` is the ordinary case from a form that has an "issue" button
  // on it; the two steps stay separate underneath so a document can also be
  // prepared, reviewed and posted later.
  if (payload.post === true || payload.post === "true") {
    return post(companyId, kind, document._id, actorId);
  }

  return document;
};

const update = async (companyId, kind, documentId, payload, actorId) => {
  const descriptor = _kind(kind);
  const document = await get(companyId, kind, documentId);

  if (document.status !== "draft") {
    throw new ApiError(
      `${descriptor.label} ${document.number} has been issued and cannot be edited. Reverse it and issue a corrected one.`,
      409
    );
  }

  const settings = await settingsService.require(companyId);
  const precision = settings.currencyPrecision;

  const before = {
    partner: document.partnerName,
    date: document.date,
    dueDate: document.dueDate,
    total: String(document.total),
    lines: document.lines.length,
  };

  let partner = null;
  if (payload.partnerId !== undefined) {
    partner = await partyService.requireRole(
      companyId,
      payload.partnerId,
      descriptor.role
    );
    document.partnerId = partner._id;
    document.partnerName = partner.name;
  }

  if (payload.date !== undefined) {
    document.date = _utcDay(payload.date, "The document date");
  }
  if (payload.dueDate !== undefined) {
    document.dueDate = _utcDay(payload.dueDate, "The due date");
  }
  if (document.dueDate < document.date) {
    throw new ApiError("A document cannot fall due before it is issued", 400);
  }

  if (payload.currency !== undefined) {
    const currency = _trimmed(payload.currency).toUpperCase();
    await currencyService.assertUsable(companyId, currency);
    document.currency = currency;
  }

  if (payload.taxMode !== undefined) {
    const taxMode = _trimmed(payload.taxMode);
    if (!TAX_MODES.includes(taxMode)) {
      throw new ApiError(`${taxMode} is not a way of stating tax`, 400);
    }
    document.taxMode = taxMode;
  }

  if (payload.lines !== undefined) {
    const { lines, computed } = await _buildLines({
      companyId,
      rawLines: payload.lines,
      precision,
      taxMode: document.taxMode,
    });
    document.lines = lines;
    document.subtotal = computed.subtotal.toDecimal128();
    document.discountTotal = computed.discountTotal.toDecimal128();
    document.taxTotal = computed.taxTotal.toDecimal128();
    document.total = computed.total.toDecimal128();
    document.amountDue = computed.total.toDecimal128();
  }

  if (payload.reference !== undefined) document.reference = _trimmed(payload.reference);
  if (payload.notes !== undefined) document.notes = _trimmed(payload.notes);
  if (Array.isArray(payload.attachments)) document.attachments = payload.attachments;

  document.updatedBy = actorId ? String(actorId) : null;
  await document.save();

  await audit.record({
    companyId,
    actorId,
    action: descriptor.actions.updated,
    targetType: descriptor.auditTarget,
    targetId: document._id,
    before,
    after: {
      partner: document.partnerName,
      date: document.date,
      dueDate: document.dueDate,
      total: String(document.total),
      lines: document.lines.length,
    },
  });

  return document;
};

/** Deletes a draft. An issued document is reversed, never deleted. */
const remove = async (companyId, kind, documentId, actorId) => {
  const descriptor = _kind(kind);
  const document = await get(companyId, kind, documentId);

  if (document.status !== "draft") {
    throw new ApiError(
      `${descriptor.label} ${document.number} has been issued and cannot be deleted. Reverse it instead.`,
      409
    );
  }

  await document.deleteOne();

  await audit.record({
    companyId,
    actorId,
    action: descriptor.actions.deleted,
    targetType: descriptor.auditTarget,
    targetId: document._id,
    before: {
      number: document.number,
      partner: document.partnerName,
      total: String(document.total),
    },
  });

  return { id: String(document._id), number: document.number };
};

/** Abandons a draft without deleting it, so its number stays accounted for. */
const cancel = async (companyId, kind, documentId, { reason = "" } = {}, actorId) => {
  const descriptor = _kind(kind);
  const document = await get(companyId, kind, documentId);

  if (document.status === "cancelled") return document;
  if (document.status !== "draft") {
    throw new ApiError(
      `${descriptor.label} ${document.number} has been issued; reverse it rather than cancelling it.`,
      409
    );
  }

  document.status = "cancelled";
  document.notes = _trimmed(reason) || document.notes;
  document.updatedBy = actorId ? String(actorId) : null;
  await document.save();

  await audit.record({
    companyId,
    actorId,
    action: descriptor.actions.cancelled,
    targetType: descriptor.auditTarget,
    targetId: document._id,
    before: { status: "draft" },
    after: { status: "cancelled" },
    note: _trimmed(reason),
  });

  return document;
};

/**
 * Posts the document: the moment the debt exists in the books.
 *
 * The journal entry goes first and the document is updated after, which is
 * the right way round under failure. The entry is idempotent on the
 * document's id, so a retry after a lost response returns the same entry and
 * then finishes the document update that did not complete — whereas marking
 * the document first and failing to post would leave a receivable in the
 * report that no ledger account knows about.
 */
const post = async (companyId, kind, documentId, actorId) => {
  const descriptor = _kind(kind);
  const document = await get(companyId, kind, documentId);

  if (document.status !== "draft") {
    if (document.status === "cancelled") {
      throw new ApiError(
        `${descriptor.label} ${document.number} was cancelled and cannot be posted`,
        409
      );
    }
    if (document.status === "reversed") {
      throw new ApiError(
        `${descriptor.label} ${document.number} has been reversed; issue a new one`,
        409
      );
    }
    // Already posted. A retry is a success, not a conflict.
    return document;
  }

  const settings = await settingsService.require(companyId);
  settingsService.assertNotLocked(settings, document.date);
  await periodService.assertPostable(companyId, document.date, { settings });

  const partner = await partyService.get(companyId, document.partnerId);
  const control = await _controlAccount(companyId, descriptor, partner, settings);
  const taxAccount = await _taxAccount(
    companyId,
    descriptor,
    settings,
    document.taxTotal
  );

  // One journal line per account rather than per document line: a fifty-line
  // invoice against one revenue account is one credit in the ledger, which is
  // what makes the ledger readable. The document keeps the detail.
  //
  // Grouped by account *and* its analytical dimensions, not by account alone:
  // two lines charging the same account to two branches must stay two ledger
  // lines, or the branch's own profit and loss loses the difference.
  const byAccount = new Map();
  for (const line of document.lines) {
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

  const lines = [
    {
      accountId: String(control._id),
      [descriptor.controlSide]: decimal(document.total).toString(),
      currency: document.currency,
      memo: `${partner.name} — ${descriptor.label} ${document.number}`,
    },
  ];

  for (const row of byAccount.values()) {
    if (row.net.isZero()) continue;
    lines.push({
      accountId: String(row.account.accountId),
      [descriptor.lineSide]: row.net.toString(),
      currency: document.currency,
      branchId: row.account.branchId || null,
      departmentId: row.account.departmentId || null,
      costCenterId: row.account.costCenterId || null,
      memo: row.account.description || row.account.accountName,
    });
  }

  if (taxAccount) {
    lines.push({
      accountId: String(taxAccount._id),
      [descriptor.lineSide]: decimal(document.taxTotal).toString(),
      currency: document.currency,
      memo: "Tax",
    });
  }

  const { entry } = await journalService.postAutomatic(
    companyId,
    {
      operation: `${descriptor.kind}.post`,
      reference: String(document._id),
      payload: {
        date: document.date,
        currency: document.currency,
        description: `${descriptor.label} ${document.number} — ${partner.name}`,
        reference: document.reference || document.number,
        kind: "automatic",
        source: {
          type: descriptor.sourceType,
          id: String(document._id),
          reference: document.number,
        },
        lines,
      },
    },
    actorId
  );

  // The same rate the entry translated at, kept on the document so a
  // receivables report drawn in the base currency agrees with the ledger.
  const rate = await currencyService.rateOn(
    companyId,
    document.currency,
    settings.baseCurrency,
    document.date
  );
  const baseTotal = decimal(document.total)
    .times(rate)
    .round(settings.currencyPrecision);

  // The claim is the status filter: a second poster matches nothing and reads
  // the document back instead.
  const posted = await TradeDocument.findOneAndUpdate(
    { companyId, _id: document._id, status: "draft" },
    {
      $set: {
        status: "open",
        journalEntryId: entry._id,
        controlAccountId: control._id,
        amountDue: document.total,
        exchangeRate: decimal(rate).toDecimal128(),
        baseTotal: baseTotal.toDecimal128(),
        postedBy: actorId ? String(actorId) : null,
        postedAt: new Date(),
      },
    },
    { new: true }
  );

  if (!posted) return get(companyId, kind, documentId);

  await audit.record({
    companyId,
    actorId,
    action: descriptor.actions.posted,
    targetType: descriptor.auditTarget,
    targetId: posted._id,
    before: { status: "draft" },
    after: {
      status: "open",
      entry: entry.number,
      total: String(posted.total),
      currency: posted.currency,
    },
  });

  return posted;
};

/**
 * Reverses a posted document.
 *
 * Refused while any payment is still allocated to it: unwinding the debt
 * while the money against it stands would leave the control account holding a
 * balance for a document that no longer claims it. The payments come off
 * first, which is a decision somebody has to make rather than one this code
 * can make for them.
 */
const reverse = async (
  companyId,
  kind,
  documentId,
  { date, reason = "" } = {},
  actorId
) => {
  const descriptor = _kind(kind);
  const document = await get(companyId, kind, documentId);

  if (document.status === "reversed") return document;
  if (document.status === "draft" || document.status === "cancelled") {
    throw new ApiError(
      `${descriptor.label} ${document.number} has not been posted; delete or cancel it instead`,
      409
    );
  }

  if (!decimal(document.amountPaid).isZero()) {
    throw new ApiError(
      `${descriptor.label} ${document.number} has ${decimal(document.amountPaid).toString()} ${document.currency} settled against it. Reverse those payments first.`,
      409
    );
  }

  if (!document.journalEntryId) {
    throw new ApiError(
      `${descriptor.label} ${document.number} has no journal entry to reverse; this is a data problem, not a user one`,
      500
    );
  }

  const reversal = await journalService.reverse(
    companyId,
    document.journalEntryId,
    { date, reason: _trimmed(reason) || `Reversal of ${descriptor.noun} ${document.number}` },
    actorId
  );

  const reversed = await TradeDocument.findOneAndUpdate(
    { companyId, _id: document._id, status: { $in: ["open", "partiallyPaid", "paid"] } },
    {
      $set: {
        status: "reversed",
        reversalEntryId: reversal._id,
        reversalReason: _trimmed(reason),
        amountDue: ZERO.toDecimal128(),
        updatedBy: actorId ? String(actorId) : null,
      },
    },
    { new: true }
  );

  await audit.record({
    companyId,
    actorId,
    action: descriptor.actions.reversed,
    targetType: descriptor.auditTarget,
    targetId: document._id,
    before: { status: document.status },
    after: { status: "reversed", reversalEntry: reversal.number },
    note: _trimmed(reason),
  });

  return reversed || get(companyId, kind, documentId);
};

// ── Settlement ──────────────────────────────────────────────────────────────

/**
 * Moves what has been paid against a document, atomically.
 *
 * One update, expressed as an aggregation pipeline so that `amountPaid`,
 * `amountDue` and `status` all move together and are all computed by the
 * database from the document's own figures. Two payments arriving at once
 * cannot both read "nothing paid yet" and both allocate the full amount: the
 * `$expr` in the filter is evaluated against the document as it is at the
 * moment of the write, so the second one simply does not match.
 *
 * `delta` is positive when a payment is allocated and negative when one is
 * reversed. Returns the updated document, or null when the move was refused —
 * the caller turns that into the message, because only it knows which
 * payment and which document were involved.
 */
const settle = async (companyId, documentId, delta, { session } = {}) => {
  const amount = decimal(delta);
  if (amount.isZero()) return TradeDocument.findOne({ companyId, _id: documentId });

  const change = mongoose.Types.Decimal128.fromString(amount.toString());
  const zero = mongoose.Types.Decimal128.fromString("0");

  const bounds = amount.isPositive()
    ? { $lte: [{ $add: ["$amountPaid", change] }, "$total"] }
    : { $gte: [{ $add: ["$amountPaid", change] }, zero] };

  return TradeDocument.findOneAndUpdate(
    {
      companyId,
      _id: documentId,
      status: { $in: ["open", "partiallyPaid", "paid"] },
      $expr: bounds,
    },
    [
      {
        $set: {
          amountPaid: { $add: ["$amountPaid", change] },
        },
      },
      {
        $set: {
          amountDue: { $subtract: ["$total", "$amountPaid"] },
          status: {
            $switch: {
              branches: [
                { case: { $lte: ["$amountPaid", zero] }, then: "open" },
                {
                  case: { $gte: ["$amountPaid", "$total"] },
                  then: "paid",
                },
              ],
              default: "partiallyPaid",
            },
          },
        },
      },
    ],
    { new: true, ...(session ? { session } : {}) }
  );
};

module.exports = {
  KINDS,
  list,
  get,
  getWithEntries,
  create,
  update,
  remove,
  cancel,
  post,
  reverse,
  settle,
  // Exported for the tests, which exercise the line arithmetic against
  // stubbed account lookups.
  _buildLines,
};
