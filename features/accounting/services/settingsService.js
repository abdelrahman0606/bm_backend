const AccountingSettings = require("../models/accountingSettingsModel");
const Currency = require("../models/currencyModel");
const ChartOfAccount = require("../models/chartOfAccountModel");
const audit = require("./accountingAuditService");
const ApiError = require("../../../utils/apiError");
const {
  DEFAULT_ACCOUNT_KEYS,
  MAX_CURRENCY_PRECISION,
} = require("../accountingConstants");

/**
 * A company's accounting configuration.
 *
 * The module refuses to post anything before this exists, and that refusal is
 * the feature: the alternative is a ledger whose base currency was guessed,
 * whose fiscal year started in January because that is what the code said,
 * and whose figures therefore mean something different from what the company
 * thinks they mean.
 */

/** The settings for a company, or null when accounting is not set up yet. */
const find = (companyId) => AccountingSettings.findOne({ companyId });

/**
 * The settings, or a 409 telling the caller to set accounting up.
 *
 * Used by everything that posts. A 409 rather than a 404 because the company
 * exists and the request was well formed — what is missing is a decision
 * somebody has to make.
 */
const require_ = async (companyId) => {
  const settings = await find(companyId);
  if (!settings) {
    throw new ApiError(
      "Accounting is not configured for this company yet. Set the base currency and fiscal year first.",
      409
    );
  }
  return settings;
};

/**
 * Creates the configuration.
 *
 * `baseCurrency` has no default and is not inferred from a locale, a country
 * or the first currency record that happens to exist. The currency record is
 * created alongside it, because a base currency that is not a configured
 * currency would be unusable the moment anything tried to translate into it.
 */
const create = async (companyId, payload, actorId) => {
  const existing = await find(companyId);
  if (existing) {
    throw new ApiError("Accounting is already configured for this company", 409);
  }

  const baseCurrency = String(payload.baseCurrency || "").trim().toUpperCase();
  if (baseCurrency.length !== 3) {
    throw new ApiError("A three-letter base currency code is required", 400);
  }

  const precision = payload.currencyPrecision === undefined
    ? 2
    : Number(payload.currencyPrecision);
  if (!Number.isInteger(precision) || precision < 0 || precision > MAX_CURRENCY_PRECISION) {
    throw new ApiError(
      `Currency precision must be a whole number between 0 and ${MAX_CURRENCY_PRECISION}`,
      400
    );
  }

  const settings = await AccountingSettings.create({
    companyId,
    legalName: payload.legalName || "",
    taxIdentifier: payload.taxIdentifier || "",
    registrationNumber: payload.registrationNumber || "",
    addressLine: payload.addressLine || "",
    country: payload.country || "",
    baseCurrency,
    currencyPrecision: precision,
    fiscalYearStartMonth: payload.fiscalYearStartMonth || 1,
    fiscalYearStartDay: payload.fiscalYearStartDay || 1,
    periodLength: payload.periodLength || "monthly",
    payrollPolicy: payload.payrollPolicy || {},
    paymentMethods: Array.isArray(payload.paymentMethods)
      ? payload.paymentMethods
      : [],
    requireJournalApproval: Boolean(payload.requireJournalApproval),
    updatedBy: actorId ? String(actorId) : null,
  });

  // The base currency has to be a usable currency record, or the first
  // foreign-currency invoice has nothing to translate into.
  await Currency.updateOne(
    { companyId, code: baseCurrency },
    {
      $setOnInsert: {
        companyId,
        code: baseCurrency,
        name: payload.baseCurrencyName || baseCurrency,
        symbol: payload.baseCurrencySymbol || "",
        precision,
        isActive: true,
        createdBy: actorId ? String(actorId) : null,
      },
    },
    { upsert: true }
  );

  await audit.record({
    companyId,
    actorId,
    action: "settings.updated",
    targetType: "accountingSettings",
    targetId: settings._id,
    after: { baseCurrency, currencyPrecision: precision },
    note: "Accounting configured",
  });

  return settings;
};

/**
 * The fields an update may change.
 *
 * `baseCurrency` is **not** among them. Changing a company's base currency
 * after anything has posted silently reinterprets every stored base amount,
 * which would make every historical statement wrong without changing a single
 * number. If a company really has to redenominate, that is a migration with
 * conversion entries, not a settings edit.
 */
const UPDATABLE = [
  "legalName",
  "taxIdentifier",
  "registrationNumber",
  "addressLine",
  "country",
  "currencyPrecision",
  "fiscalYearStartMonth",
  "fiscalYearStartDay",
  "periodLength",
  "lockDate",
  "payrollPolicy",
  "paymentMethods",
  "requireJournalApproval",
];

const update = async (companyId, payload, actorId) => {
  const settings = await require_(companyId);
  const before = settings.toObject();

  if (payload.baseCurrency) {
    const asked = String(payload.baseCurrency).trim().toUpperCase();
    if (asked !== settings.baseCurrency) {
      throw new ApiError(
        "The base currency cannot be changed once accounting is configured; it would reinterpret every amount already posted.",
        409
      );
    }
  }

  for (const field of UPDATABLE) {
    if (payload[field] !== undefined) settings[field] = payload[field];
  }

  if (payload.defaultAccounts !== undefined) {
    settings.defaultAccounts = await _validatedDefaultAccounts(
      companyId,
      payload.defaultAccounts
    );
  }

  settings.updatedBy = actorId ? String(actorId) : null;
  await settings.save();

  const changed = audit.diff(before, settings.toObject(), [
    ...UPDATABLE,
    "defaultAccounts",
  ]);
  await audit.record({
    companyId,
    actorId,
    action: "settings.updated",
    targetType: "accountingSettings",
    targetId: settings._id,
    before: changed.before,
    after: changed.after,
  });

  return settings;
};

/**
 * Checks a `defaultAccounts` map before it is stored.
 *
 * An unknown key is refused rather than ignored: silently dropping it would
 * leave an operator believing they had configured where payroll posts, and
 * they would find out otherwise when payroll refused to post — or worse, when
 * it posted somewhere else.
 */
const _validatedDefaultAccounts = async (companyId, raw) => {
  if (!raw || typeof raw !== "object") return {};

  const keys = Object.keys(raw);
  const unknown = keys.filter((key) => !DEFAULT_ACCOUNT_KEYS.includes(key));
  if (unknown.length > 0) {
    throw new ApiError(`Unknown default account keys: ${unknown.join(", ")}`, 400);
  }

  const ids = keys.map((key) => raw[key]).filter(Boolean).map(String);
  const accounts = ids.length
    ? await ChartOfAccount.find({ companyId, _id: { $in: ids } }).select(
        "_id isPostable isActive name"
      )
    : [];
  const byId = new Map(accounts.map((account) => [String(account._id), account]));

  const resolved = {};
  for (const key of keys) {
    const value = raw[key];
    if (!value) continue;

    const account = byId.get(String(value));
    if (!account) {
      throw new ApiError(`Default account for "${key}" does not exist`, 400);
    }
    if (!account.isActive) {
      throw new ApiError(
        `Default account for "${key}" (${account.name}) is inactive`,
        400
      );
    }
    if (!account.isPostable) {
      throw new ApiError(
        `Default account for "${key}" (${account.name}) is a parent account and cannot be posted to`,
        400
      );
    }
    resolved[key] = String(value);
  }

  return resolved;
};

/**
 * The guard every write goes through: refuse anything dated on or before the
 * configured lock date.
 *
 * Separate from period closing on purpose — see `accountingSettingsModel`.
 */
const assertNotLocked = (settings, date) => {
  if (settings.isLocked(date)) {
    throw new ApiError(
      `Accounting is locked up to ${new Date(settings.lockDate)
        .toISOString()
        .slice(0, 10)}; nothing dated on or before that can be changed.`,
      409
    );
  }
};

module.exports = {
  find,
  require: require_,
  create,
  update,
  assertNotLocked,
  UPDATABLE,
};
