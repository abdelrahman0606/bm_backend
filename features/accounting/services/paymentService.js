const mongoose = require("mongoose");

const Payment = require("../models/paymentModel");
const TradeDocument = require("../models/tradeDocumentModel");
const ChartOfAccount = require("../models/chartOfAccountModel");
const settingsService = require("./settingsService");
const currencyService = require("./currencyService");
const periodService = require("./periodService");
const journalService = require("./journalService");
const tradeDocuments = require("./tradeDocumentService");
const expenseService = require("./expenseService");
const partyService = require("./partyService");
const sequenceService = require("./sequenceService");
const audit = require("./accountingAuditService");
const ApiError = require("../../../utils/apiError");
const { decimal, ZERO } = require("../money");
const { OUTSTANDING_STATUSES } = require("../accountingConstants");

/**
 * Receipts and payment vouchers: the money actually moving.
 *
 * The posting, for a 500 received from a customer:
 *
 *     debit   Bank Accounts          500
 *       credit  Accounts Receivable          500
 *
 * and the same entry the other way round when the company pays a supplier.
 * What makes it useful rather than merely correct is the allocation: the 500
 * is split across the customer's open invoices, each of which has its balance
 * reduced and may become `paid`. That is how "who still owes us, and for
 * what?" stays answerable — the control account says how much in total, and
 * the documents say which.
 *
 * **The order of operations here is a decision, not an accident.** The
 * allocations are applied to the documents *before* the journal entry is
 * posted, and both are undone if the posting is refused. The alternative —
 * post first, allocate after — can leave an entry in the ledger that no
 * document claims, and a ledger entry cannot be deleted. A payment record,
 * which has not yet been accepted, can be. Everything that could refuse the
 * posting (a closed period, a lock date, an unusable currency, a missing
 * account) is checked up front, so the undo path is the rare case rather
 * than the usual one.
 *
 * Settling a document in a currency other than its own is refused outright.
 * Doing it properly means recognising an exchange gain or loss on the
 * difference, and a system that silently applied today's rate instead would
 * leave the control account holding a balance that never clears.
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

/** What each direction means in the books and on the documents. */
const DIRECTIONS = Object.freeze({
  received: Object.freeze({
    direction: "received",
    label: "Receipt",
    role: "customer",
    documentKind: "invoice",
    controlKey: "accountsReceivable",
    controlLabel: "accounts receivable",
    partnerAccountField: "receivableAccountId",
    sourceType: "invoicePayment",
    /** Money in: the cash or bank account is debited. */
    settlementSide: "debit",
    controlSide: "credit",
  }),
  paid: Object.freeze({
    direction: "paid",
    label: "Payment",
    role: "supplier",
    documentKind: "bill",
    controlKey: "accountsPayable",
    controlLabel: "accounts payable",
    partnerAccountField: "payableAccountId",
    sourceType: "billPayment",
    settlementSide: "credit",
    controlSide: "debit",
  }),
});

const _direction = (direction) => {
  const descriptor = DIRECTIONS[_trimmed(direction)];
  if (!descriptor) {
    throw new ApiError(
      "A payment is either received from a customer or paid to a supplier",
      400
    );
  }
  return descriptor;
};

const _controlAccount = async (companyId, descriptor, partner, settings) => {
  const override = _objectId(partner[descriptor.partnerAccountField]);
  const configured = _objectId(
    (settings.defaultAccounts || {})[descriptor.controlKey]
  );
  const accountId = override || configured;

  if (!accountId) {
    throw new ApiError(
      `No account is configured for ${descriptor.controlLabel}. Set it in Accounting settings first.`,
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

/**
 * The allocations, checked against the documents as they stand.
 *
 * Every refusal here names the figure it refused and why, because "invalid
 * allocation" tells a finance officer nothing about which of the six invoices
 * on the screen is the problem.
 */
const _resolveAllocations = async ({
  companyId,
  descriptor,
  partner,
  currency,
  amount,
  raw,
}) => {
  const asked = Array.isArray(raw) ? raw : [];
  if (asked.length === 0) return { allocations: [], allocated: ZERO };

  const ids = asked.map((item) => _objectId(item.documentId));
  const missing = ids.findIndex((id) => !id);
  if (missing >= 0) {
    throw new ApiError(`Allocation ${missing + 1} does not name a document`, 400);
  }

  const duplicate = ids.find((id, index) => ids.indexOf(id) !== index);
  if (duplicate) {
    throw new ApiError(
      "The same document is allocated twice in one payment; combine the two amounts",
      400
    );
  }

  const documents = await TradeDocument.find({
    companyId,
    kind: descriptor.documentKind,
    _id: { $in: ids },
  });
  const byId = new Map(documents.map((document) => [String(document._id), document]));

  const allocations = [];
  let allocated = ZERO;

  for (let index = 0; index < asked.length; index += 1) {
    const item = asked[index];
    const document = byId.get(String(ids[index]));

    if (!document) {
      throw new ApiError(
        `Allocation ${index + 1}: that ${descriptor.documentKind} does not exist`,
        400
      );
    }
    if (String(document.partnerId) !== String(partner._id)) {
      throw new ApiError(
        `${document.number} belongs to somebody else and cannot be settled by this payment`,
        400
      );
    }
    if (!OUTSTANDING_STATUSES.includes(document.status)) {
      throw new ApiError(
        `${document.number} is ${document.status} and has nothing outstanding to settle`,
        409
      );
    }
    if (document.currency !== currency) {
      throw new ApiError(
        `${document.number} is in ${document.currency} and this payment is in ${currency}. Settle a document in its own currency.`,
        400
      );
    }

    const wanted = decimal(item.amount);
    if (wanted.isNegative() || wanted.isZero()) {
      throw new ApiError(
        `Allocation ${index + 1}: an allocation of nothing changes nothing`,
        400
      );
    }

    const due = decimal(document.amountDue);
    if (wanted.greaterThan(due)) {
      throw new ApiError(
        `${wanted.toString()} ${currency} was allocated to ${document.number}, which only has ${due.toString()} ${currency} left to pay`,
        400
      );
    }

    allocated = allocated.plus(wanted);
    allocations.push({
      documentId: document._id,
      documentNumber: document.number,
      documentDate: document.date,
      documentTotal: document.total,
      amount: wanted.toDecimal128(),
      _amount: wanted,
    });
  }

  if (allocated.greaterThan(amount)) {
    throw new ApiError(
      `The allocations add up to ${allocated.toString()} ${currency}, more than the ${amount.toString()} ${currency} of this payment`,
      400
    );
  }

  return { allocations, allocated };
};

// ── Reading ─────────────────────────────────────────────────────────────────

const list = async ({
  companyId,
  direction = null,
  status = null,
  partnerId = null,
  documentId = null,
  from = null,
  to = null,
  search = "",
  limit = 50,
  skip = 0,
}) => {
  const filter = { companyId };

  if (direction) filter.direction = _direction(direction).direction;
  if (status) filter.status = status;

  const party = _objectId(partnerId);
  if (party) filter.partnerId = party;

  const document = _objectId(documentId);
  if (document) filter["allocations.documentId"] = document;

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

  const [payments, total] = await Promise.all([
    Payment.find(filter)
      .sort({ date: -1, number: -1 })
      .skip(skip)
      .limit(Math.min(limit, 200)),
    Payment.countDocuments(filter),
  ]);

  return { payments, total };
};

const get = async (companyId, paymentId) => {
  const payment = await Payment.findOne({ companyId, _id: paymentId });
  if (!payment) throw new ApiError("Payment not found", 404);
  return payment;
};

const getWithEntries = async (companyId, paymentId) => {
  const payment = await get(companyId, paymentId);
  const entries = await journalService.forSource(
    companyId,
    payment.direction === "received" ? "invoicePayment" : "billPayment",
    payment._id
  );
  return { payment, entries };
};

/**
 * What is still open for a party, so the allocation form can offer it.
 *
 * Oldest first, which is the order most companies settle in and the order
 * the ageing report reads.
 */
const openDocumentsFor = async ({ companyId, partnerId, direction }) => {
  const descriptor = _direction(direction);
  return TradeDocument.find({
    companyId,
    partnerId,
    kind: descriptor.documentKind,
    status: { $in: [...OUTSTANDING_STATUSES] },
  }).sort({ dueDate: 1, date: 1 });
};

// ── Recording ───────────────────────────────────────────────────────────────

/**
 * Records a payment and settles what it was for.
 *
 * See the ordering note at the top of this file: documents first, ledger
 * second, with both undone if the ledger refuses.
 */
const record = async (companyId, payload, actorId) => {
  const descriptor = _direction(payload.direction);
  const settings = await settingsService.require(companyId);
  const precision = settings.currencyPrecision;

  const date = _utcDay(payload.date || new Date(), "The payment date");
  settingsService.assertNotLocked(settings, date);
  await periodService.assertPostable(companyId, date, { settings });

  const partner = await partyService.requireRole(
    companyId,
    payload.partnerId,
    descriptor.role
  );

  const currency = (
    _trimmed(payload.currency) ||
    partner.currency ||
    settings.baseCurrency
  ).toUpperCase();
  await currencyService.assertUsable(companyId, currency);

  const amount = decimal(payload.amount).round(precision);
  if (amount.isZero() || amount.isNegative()) {
    throw new ApiError("A payment needs an amount greater than zero", 400);
  }

  const control = await _controlAccount(companyId, descriptor, partner, settings);
  // The cash or bank side is resolved by the same helper the expenses use, so
  // "which account did the money move through?" has one answer in the module.
  const settlement = await expenseService.resolveFundingAccount(
    companyId,
    settings,
    {
      paidFrom: payload.settledVia,
      accountId: payload.settlementAccountId,
    }
  );

  const { allocations, allocated } = await _resolveAllocations({
    companyId,
    descriptor,
    partner,
    currency,
    amount,
    raw: payload.allocations,
  });

  const number = await sequenceService.next(companyId, "payment", date);

  const payment = await Payment.create({
    companyId,
    number,
    direction: descriptor.direction,
    status: "posted",
    date,
    partnerId: partner._id,
    partnerName: partner.name,
    amount: amount.toDecimal128(),
    unallocated: amount.minus(allocated).toDecimal128(),
    currency,
    baseCurrency: settings.baseCurrency,
    settledVia: _trimmed(payload.settledVia) || "cash",
    settlementAccountId: settlement._id,
    controlAccountId: control._id,
    allocations: allocations.map(({ _amount, ...rest }) => rest),
    reference: _trimmed(payload.reference),
    notes: _trimmed(payload.notes),
    attachments: Array.isArray(payload.attachments) ? payload.attachments : [],
    createdBy: actorId ? String(actorId) : null,
  });

  /** Undoes everything this call did, in the reverse order it did it. */
  const undo = async (applied) => {
    for (const allocation of applied.reverse()) {
      await tradeDocuments
        .settle(companyId, allocation.documentId, allocation._amount.negate())
        .catch(() => null);
    }
    // A query-level delete, which the model's document-level guard does not
    // cover — deliberately, because this is the one path that may remove a
    // payment: one that was never accepted.
    await Payment.deleteOne({ companyId, _id: payment._id }).catch(() => null);
  };

  const applied = [];
  for (const allocation of allocations) {
    const settled = await tradeDocuments
      .settle(companyId, allocation.documentId, allocation._amount)
      .catch(async (error) => {
        await undo(applied);
        throw error;
      });

    if (!settled) {
      await undo(applied);
      throw new ApiError(
        `${allocation.documentNumber} was settled by somebody else while this payment was being recorded. Check what is still owed and try again.`,
        409
      );
    }
    applied.push(allocation);
  }

  const lines = [
    {
      accountId: String(settlement._id),
      [descriptor.settlementSide]: amount.toString(),
      currency,
      memo: `${descriptor.label} ${number}`,
    },
    {
      accountId: String(control._id),
      [descriptor.controlSide]: amount.toString(),
      currency,
      memo: `${partner.name}${
        allocations.length > 0
          ? ` — ${allocations.map((item) => item.documentNumber).join(", ")}`
          : " — on account"
      }`,
    },
  ];

  let entry;
  try {
    ({ entry } = await journalService.postAutomatic(
      companyId,
      {
        operation: `payment.${descriptor.direction}`,
        reference: String(payment._id),
        payload: {
          date,
          currency,
          description: `${descriptor.label} ${number} — ${partner.name}`,
          reference: _trimmed(payload.reference) || number,
          kind: "automatic",
          source: {
            type: descriptor.sourceType,
            id: String(payment._id),
            reference: number,
          },
          lines,
        },
      },
      actorId
    ));
  } catch (error) {
    await undo(applied);
    throw error;
  }

  const recorded = await Payment.findOneAndUpdate(
    { companyId, _id: payment._id },
    { $set: { journalEntryId: entry._id } },
    { new: true }
  );

  await audit.record({
    companyId,
    actorId,
    action: "payment.recorded",
    targetType: "payment",
    targetId: payment._id,
    after: {
      number,
      direction: descriptor.direction,
      partner: partner.name,
      amount: amount.toString(),
      currency,
      allocated: allocated.toString(),
      entry: entry.number,
    },
  });

  return recorded || payment;
};

/**
 * Reverses a payment: the money goes back and so do the allocations.
 *
 * The documents it settled return to what they owed, which is the whole
 * reason allocations are stored on the payment rather than only as a figure
 * on the document.
 */
const reverse = async (
  companyId,
  paymentId,
  { date, reason = "" } = {},
  actorId
) => {
  const payment = await get(companyId, paymentId);

  if (payment.status === "reversed") return payment;
  if (!payment.journalEntryId) {
    throw new ApiError(
      `Payment ${payment.number} has no journal entry to reverse`,
      500
    );
  }

  const reversal = await journalService.reverse(
    companyId,
    payment.journalEntryId,
    { date, reason: _trimmed(reason) || `Reversal of payment ${payment.number}` },
    actorId
  );

  const released = [];
  for (const allocation of payment.allocations) {
    const settled = await tradeDocuments.settle(
      companyId,
      allocation.documentId,
      decimal(allocation.amount).negate()
    );
    released.push({
      document: allocation.documentNumber,
      released: Boolean(settled),
    });
  }

  const reversed = await Payment.findOneAndUpdate(
    { companyId, _id: payment._id, status: "posted" },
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
    action: "payment.reversed",
    targetType: "payment",
    targetId: payment._id,
    before: { status: "posted" },
    after: {
      status: "reversed",
      reversalEntry: reversal.number,
      // Recorded per document: a release that did not take is the one thing
      // somebody has to look at afterwards, and it must not be silent.
      released,
    },
    note: _trimmed(reason),
  });

  return reversed || get(companyId, paymentId);
};

module.exports = {
  DIRECTIONS,
  list,
  get,
  getWithEntries,
  openDocumentsFor,
  record,
  reverse,
};
