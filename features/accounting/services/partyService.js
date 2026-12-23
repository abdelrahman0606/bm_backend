const mongoose = require("mongoose");

const BusinessPartner = require("../models/businessPartnerModel");
const TradeDocument = require("../models/tradeDocumentModel");
const Payment = require("../models/paymentModel");
const ChartOfAccount = require("../models/chartOfAccountModel");
const settingsService = require("./settingsService");
const currencyService = require("./currencyService");
const audit = require("./accountingAuditService");
const ApiError = require("../../../utils/apiError");
const { decimal, sum, ZERO } = require("../money");
const { PARTY_KINDS, OUTSTANDING_STATUSES } = require("../accountingConstants");

/**
 * Customers and suppliers.
 *
 * Deliberately thin: a party is a name, a way of reaching them, their terms
 * and their tax number. It holds no balance, because every figure about a
 * party is derived from their documents — see `statement` below, which reads
 * them rather than a running total somebody could have mistyped.
 *
 * The one rule with teeth is the delete: a party that anything has been
 * billed to cannot be removed, because the documents name them and a report
 * that cannot say who an invoice was for is not a report. Deactivation is
 * offered instead, which keeps the history and takes them out of the pickers.
 */

const _trimmed = (value) =>
  String(value === undefined || value === null ? "" : value).trim();

const _objectId = (value) => {
  const raw = _trimmed(value);
  return mongoose.Types.ObjectId.isValid(raw) ? raw : null;
};

const _escapeRegex = (value) =>
  String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The fields a caller may set, on create and on update alike. */
const WRITABLE = [
  "code",
  "name",
  "legalName",
  "kind",
  "taxIdentifier",
  "registrationNumber",
  "email",
  "phone",
  "contactPerson",
  "addressLine",
  "city",
  "country",
  "paymentTermsDays",
  "notes",
];

/**
 * Checks an account override before it is stored.
 *
 * Same refusal as the default-accounts map: an override that points at a
 * parent account or an inactive one would be discovered when the first
 * invoice refused to post, which is the worst moment to discover it.
 */
const _validatedAccount = async (companyId, accountId, label) => {
  const id = _objectId(accountId);
  if (!id) return null;

  const account = await ChartOfAccount.findOne({ companyId, _id: id }).select(
    "_id name code isActive isPostable"
  );
  if (!account) throw new ApiError(`The ${label} account does not exist`, 400);
  if (!account.isActive) {
    throw new ApiError(`${account.code} ${account.name} is inactive`, 400);
  }
  if (!account.isPostable) {
    throw new ApiError(
      `${account.code} ${account.name} is a parent account; choose one of its children`,
      400
    );
  }
  return String(account._id);
};

const list = async ({
  companyId,
  role = null,
  search = "",
  includeInactive = false,
  limit = 50,
  skip = 0,
}) => {
  const filter = { companyId };

  const wantedRole = _trimmed(role);
  if (wantedRole) {
    if (!["customer", "supplier"].includes(wantedRole)) {
      throw new ApiError(`${wantedRole} is not a party role`, 400);
    }
    // `both` plays every part, so it belongs in both lists.
    filter.kind = { $in: [wantedRole, "both"] };
  }

  if (!includeInactive) filter.isActive = true;

  const term = _trimmed(search);
  if (term) {
    const escaped = _escapeRegex(term);
    filter.$or = [
      { name: { $regex: escaped, $options: "i" } },
      { legalName: { $regex: escaped, $options: "i" } },
      { code: { $regex: escaped, $options: "i" } },
      { email: { $regex: escaped, $options: "i" } },
      { phone: { $regex: escaped, $options: "i" } },
      { taxIdentifier: { $regex: escaped, $options: "i" } },
    ];
  }

  const [partners, total] = await Promise.all([
    BusinessPartner.find(filter)
      .sort({ name: 1 })
      .skip(skip)
      .limit(Math.min(limit, 500)),
    BusinessPartner.countDocuments(filter),
  ]);

  return { partners, total };
};

const get = async (companyId, partnerId) => {
  const partner = await BusinessPartner.findOne({ companyId, _id: partnerId });
  if (!partner) throw new ApiError("This customer or supplier was not found", 404);
  return partner;
};

/**
 * The party a document names, checked for the part it has to play.
 *
 * Used by the invoice and bill services, so "you cannot invoice a supplier
 * who is not also a customer" is one message in one place rather than a
 * silent success that produces a receivable nobody expects.
 */
const requireRole = async (companyId, partnerId, role) => {
  const partner = await get(companyId, partnerId);

  if (!partner.isActive) {
    throw new ApiError(
      `${partner.name} is deactivated; reactivate them before issuing documents`,
      409
    );
  }
  if (!partner.playsRole(role)) {
    throw new ApiError(
      `${partner.name} is recorded as a ${partner.kind}, not a ${role}. Change their type to "both" if they are both.`,
      400
    );
  }

  return partner;
};

const create = async (companyId, payload, actorId) => {
  const name = _trimmed(payload.name);
  if (!name) throw new ApiError("A customer or supplier needs a name", 400);

  const kind = _trimmed(payload.kind) || "customer";
  if (!PARTY_KINDS.includes(kind)) {
    throw new ApiError(`${kind} is not a party type`, 400);
  }

  const code = _trimmed(payload.code);
  if (code) {
    const clash = await BusinessPartner.findOne({ companyId, code }).select("_id name");
    if (clash) {
      throw new ApiError(
        `The code "${code}" is already used by ${clash.name}`,
        409
      );
    }
  }

  // The currency is checked against the company's configured list rather
  // than accepted as three letters: a party whose default currency the
  // company cannot translate would produce a form that always fails.
  const currency = _trimmed(payload.currency).toUpperCase();
  if (currency) await currencyService.assertUsable(companyId, currency);

  const partner = await BusinessPartner.create({
    companyId,
    ...Object.fromEntries(
      WRITABLE.filter((field) => payload[field] !== undefined).map((field) => [
        field,
        payload[field],
      ])
    ),
    name,
    kind,
    code,
    currency,
    creditLimit:
      payload.creditLimit === undefined || payload.creditLimit === null || payload.creditLimit === ""
        ? null
        : decimal(payload.creditLimit).toDecimal128(),
    receivableAccountId: await _validatedAccount(
      companyId,
      payload.receivableAccountId,
      "receivable"
    ),
    payableAccountId: await _validatedAccount(
      companyId,
      payload.payableAccountId,
      "payable"
    ),
    createdBy: actorId ? String(actorId) : null,
  });

  await audit.record({
    companyId,
    actorId,
    action: "partner.created",
    targetType: "businessPartner",
    targetId: partner._id,
    after: { name: partner.name, kind: partner.kind, code: partner.code },
  });

  return partner;
};

const update = async (companyId, partnerId, payload, actorId) => {
  const partner = await get(companyId, partnerId);
  const before = partner.toObject();

  if (payload.kind !== undefined) {
    const kind = _trimmed(payload.kind);
    if (!PARTY_KINDS.includes(kind)) {
      throw new ApiError(`${kind} is not a party type`, 400);
    }

    // Narrowing a party's role would orphan documents that depend on it: a
    // customer with invoices cannot become supplier-only, because the next
    // report would be asked to explain a receivable from a party that is not
    // a customer.
    const narrowed =
      (partner.isCustomer && kind === "supplier") ||
      (partner.isSupplier && kind === "customer");
    if (narrowed) {
      const lostRole = kind === "supplier" ? "invoice" : "bill";
      const existing = await TradeDocument.countDocuments({
        companyId,
        partnerId: partner._id,
        kind: lostRole,
        status: { $ne: "draft" },
      });
      if (existing > 0) {
        throw new ApiError(
          `${partner.name} already has ${existing} issued ${lostRole}${existing === 1 ? "" : "s"}; their type cannot be narrowed. Use "both" instead.`,
          409
        );
      }
    }
  }

  if (payload.code !== undefined) {
    const code = _trimmed(payload.code);
    if (code && code !== partner.code) {
      const clash = await BusinessPartner.findOne({
        companyId,
        code,
        _id: { $ne: partner._id },
      }).select("_id name");
      if (clash) {
        throw new ApiError(
          `The code "${code}" is already used by ${clash.name}`,
          409
        );
      }
    }
    partner.code = code;
  }

  for (const field of WRITABLE) {
    if (field === "code") continue;
    if (payload[field] !== undefined) partner[field] = payload[field];
  }

  if (payload.currency !== undefined) {
    const currency = _trimmed(payload.currency).toUpperCase();
    if (currency) await currencyService.assertUsable(companyId, currency);
    partner.currency = currency;
  }

  if (payload.creditLimit !== undefined) {
    partner.creditLimit =
      payload.creditLimit === null || payload.creditLimit === ""
        ? null
        : decimal(payload.creditLimit).toDecimal128();
  }

  if (payload.receivableAccountId !== undefined) {
    partner.receivableAccountId = await _validatedAccount(
      companyId,
      payload.receivableAccountId,
      "receivable"
    );
  }
  if (payload.payableAccountId !== undefined) {
    partner.payableAccountId = await _validatedAccount(
      companyId,
      payload.payableAccountId,
      "payable"
    );
  }

  if (payload.isActive !== undefined) partner.isActive = Boolean(payload.isActive);

  partner.updatedBy = actorId ? String(actorId) : null;
  await partner.save();

  const changed = audit.diff(before, partner.toObject(), [
    ...WRITABLE,
    "currency",
    "creditLimit",
    "receivableAccountId",
    "payableAccountId",
    "isActive",
  ]);
  await audit.record({
    companyId,
    actorId,
    action: "partner.updated",
    targetType: "businessPartner",
    targetId: partner._id,
    before: changed.before,
    after: changed.after,
  });

  return partner;
};

/**
 * Removes a party, or refuses and says why.
 *
 * A party nothing has been issued to is deleted outright — it was a typo or a
 * lead that went nowhere, and keeping it clutters every picker. One with
 * documents is deactivated, which is the only honest answer: the documents
 * stay, and so must the name on them.
 */
const deactivate = async (companyId, partnerId, actorId) => {
  const partner = await get(companyId, partnerId);

  const [documents, payments] = await Promise.all([
    TradeDocument.countDocuments({ companyId, partnerId: partner._id }),
    Payment.countDocuments({ companyId, partnerId: partner._id }),
  ]);

  if (documents === 0 && payments === 0) {
    await partner.deleteOne();
    await audit.record({
      companyId,
      actorId,
      action: "partner.deactivated",
      targetType: "businessPartner",
      targetId: partner._id,
      before: { name: partner.name, kind: partner.kind },
      note: "Deleted; nothing had been issued to them",
    });
    return { id: String(partner._id), deleted: true, name: partner.name };
  }

  partner.isActive = false;
  partner.updatedBy = actorId ? String(actorId) : null;
  await partner.save();

  await audit.record({
    companyId,
    actorId,
    action: "partner.deactivated",
    targetType: "businessPartner",
    targetId: partner._id,
    before: { isActive: true },
    after: { isActive: false },
    note: `Kept: ${documents} document(s) and ${payments} payment(s) reference them`,
  });

  return { id: String(partner._id), deleted: false, name: partner.name, partner };
};

/**
 * One party's account: what they have been billed, what they have paid, and
 * what is still open.
 *
 * Read from the documents every time. The alternative — a stored balance —
 * is the single most common way a subsidiary ledger ends up disagreeing with
 * the control account it is supposed to reconcile with, and the disagreement
 * is always discovered at the worst possible moment.
 */
const statement = async ({ companyId, partnerId, from, to }) => {
  const settings = await settingsService.require(companyId);
  const precision = settings.currencyPrecision;
  const partner = await get(companyId, partnerId);

  const window = {};
  if (from) window.$gte = new Date(from);
  if (to) window.$lte = new Date(to);
  const dated = Object.keys(window).length > 0 ? { date: window } : {};

  const [documents, payments] = await Promise.all([
    TradeDocument.find({
      companyId,
      partnerId: partner._id,
      status: { $ne: "draft" },
      ...dated,
    }).sort({ date: 1, number: 1 }),
    Payment.find({
      companyId,
      partnerId: partner._id,
      ...dated,
    }).sort({ date: 1, number: 1 }),
  ]);

  const live = documents.filter((document) => document.status !== "reversed");

  const summarise = (kind) => {
    const mine = live.filter((document) => document.kind === kind);
    return {
      count: mine.length,
      billed: sum(mine.map((document) => document.total)).round(precision).toString(),
      settled: sum(mine.map((document) => document.amountPaid)).round(precision).toString(),
      outstanding: sum(
        mine
          .filter((document) => OUTSTANDING_STATUSES.includes(document.status))
          .map((document) => document.amountDue)
      )
        .round(precision)
        .toString(),
      overdue: sum(
        mine
          .filter(
            (document) =>
              OUTSTANDING_STATUSES.includes(document.status) &&
              document.dueDate &&
              document.dueDate < new Date()
          )
          .map((document) => document.amountDue)
      )
        .round(precision)
        .toString(),
    };
  };

  const onAccount = payments
    .filter((payment) => payment.status === "posted")
    .reduce((total, payment) => total.plus(decimal(payment.unallocated)), ZERO);

  return {
    partner,
    baseCurrency: settings.baseCurrency,
    currencyPrecision: precision,
    asCustomer: summarise("invoice"),
    asSupplier: summarise("bill"),
    onAccount: onAccount.round(precision).toString(),
    documents,
    payments,
  };
};

module.exports = {
  list,
  get,
  requireRole,
  create,
  update,
  deactivate,
  statement,
  WRITABLE,
};
