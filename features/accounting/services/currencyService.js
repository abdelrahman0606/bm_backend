const Currency = require("../models/currencyModel");
const ExchangeRate = require("../models/exchangeRateModel");
const audit = require("./accountingAuditService");
const settingsService = require("./settingsService");
const ApiError = require("../../../utils/apiError");
const { decimal, toStored } = require("../money");
const { RATE_SCALE, MAX_CURRENCY_PRECISION } = require("../accountingConstants");

/**
 * Currencies and the rates between them.
 *
 * The rule that shapes this file: **translation is historical**. An amount
 * posted on 3 March is translated at the rate in force on 3 March, and that
 * translation is stored on the journal line. Re-running March's profit and
 * loss in December must give December's reader the same figure March's reader
 * saw, which is impossible if the report translates at today's rate.
 *
 * So `rateOn` looks up the latest rate *on or before* a date, and never
 * interpolates, never falls back to the newest rate available, and never
 * invents 1.0 for a pair it has never been told about. A missing rate is an
 * error the operator has to fix, because the alternative is a number nobody
 * can reproduce.
 */

const list = ({ companyId, includeInactive = false }) => {
  const filter = { companyId };
  if (!includeInactive) filter.isActive = true;
  return Currency.find(filter).sort({ code: 1 });
};

const create = async (companyId, payload, actorId) => {
  const code = String(payload.code || "").trim().toUpperCase();
  if (code.length !== 3) {
    throw new ApiError("A three-letter currency code is required", 400);
  }

  const precision = payload.precision === undefined ? 2 : Number(payload.precision);
  if (!Number.isInteger(precision) || precision < 0 || precision > MAX_CURRENCY_PRECISION) {
    throw new ApiError(
      `Currency precision must be a whole number between 0 and ${MAX_CURRENCY_PRECISION}`,
      400
    );
  }

  const existing = await Currency.findOne({ companyId, code });
  if (existing) {
    throw new ApiError(`${code} is already configured for this company`, 409);
  }

  const currency = await Currency.create({
    companyId,
    code,
    name: payload.name || code,
    symbol: payload.symbol || "",
    symbolPosition: payload.symbolPosition || "before",
    precision,
    isActive: payload.isActive === undefined ? true : Boolean(payload.isActive),
    createdBy: actorId ? String(actorId) : null,
  });

  await audit.record({
    companyId,
    actorId,
    action: "currency.created",
    targetType: "currency",
    targetId: currency._id,
    after: { code, name: currency.name, precision },
  });

  return currency;
};

const update = async (companyId, currencyId, payload, actorId) => {
  const currency = await Currency.findOne({ companyId, _id: currencyId });
  if (!currency) throw new ApiError("Currency not found", 404);

  const before = currency.toObject();

  // The code is identity here: journal lines reference a currency by code, so
  // renaming one would silently reassign every amount posted in it.
  if (payload.code && String(payload.code).toUpperCase() !== currency.code) {
    throw new ApiError(
      "A currency's code cannot be changed; deactivate it and configure the new one instead",
      409
    );
  }

  for (const field of ["name", "symbol", "symbolPosition", "precision", "isActive"]) {
    if (payload[field] !== undefined) currency[field] = payload[field];
  }
  await currency.save();

  const changed = audit.diff(before, currency.toObject(), [
    "name",
    "symbol",
    "symbolPosition",
    "precision",
    "isActive",
  ]);
  await audit.record({
    companyId,
    actorId,
    action: currency.isActive ? "currency.updated" : "currency.deactivated",
    targetType: "currency",
    targetId: currency._id,
    before: changed.before,
    after: changed.after,
  });

  return currency;
};

/**
 * Deactivates a currency.
 *
 * Never deleted: amounts posted in it reference it by code, and a report that
 * cannot name the currency an amount was in is a report with a hole in it.
 * The base currency cannot be deactivated at all.
 */
const deactivate = async (companyId, currencyId, actorId) => {
  const settings = await settingsService.require(companyId);
  const currency = await Currency.findOne({ companyId, _id: currencyId });
  if (!currency) throw new ApiError("Currency not found", 404);

  if (currency.code === settings.baseCurrency) {
    throw new ApiError("The base currency cannot be deactivated", 409);
  }

  currency.isActive = false;
  await currency.save();

  await audit.record({
    companyId,
    actorId,
    action: "currency.deactivated",
    targetType: "currency",
    targetId: currency._id,
    after: { isActive: false },
  });

  return currency;
};

/** Refuses anything that is not an active configured currency. */
const assertUsable = async (companyId, code) => {
  const normalized = String(code || "").trim().toUpperCase();
  const currency = await Currency.findOne({
    companyId,
    code: normalized,
    isActive: true,
  });
  if (!currency) {
    throw new ApiError(
      `${normalized || "(none)"} is not an active currency for this company. Configure it first.`,
      400
    );
  }
  return currency;
};

const listRates = ({ companyId, fromCurrency, toCurrency, from, to, limit = 100, skip = 0 }) => {
  const filter = { companyId };
  if (fromCurrency) filter.fromCurrency = String(fromCurrency).toUpperCase();
  if (toCurrency) filter.toCurrency = String(toCurrency).toUpperCase();
  if (from || to) {
    filter.asOf = {};
    if (from) filter.asOf.$gte = new Date(from);
    if (to) filter.asOf.$lte = new Date(to);
  }
  return Promise.all([
    ExchangeRate.find(filter).sort({ asOf: -1 }).skip(skip).limit(Math.min(limit, 500)),
    ExchangeRate.countDocuments(filter),
  ]).then(([rates, total]) => ({ rates, total }));
};

/**
 * Records a rate for a date.
 *
 * Recording the same pair for the same day replaces that day's quote, which
 * is a correction to today's number rather than a second history row. Earlier
 * days are untouched, so nothing already translated moves.
 */
const recordRate = async (companyId, payload, actorId) => {
  const fromCurrency = String(payload.fromCurrency || "").trim().toUpperCase();
  const toCurrency = String(payload.toCurrency || "").trim().toUpperCase();

  if (fromCurrency === toCurrency) {
    throw new ApiError("A currency's rate against itself is always 1", 400);
  }

  await assertUsable(companyId, fromCurrency);
  await assertUsable(companyId, toCurrency);

  const rate = decimal(payload.rate);
  if (!rate.isPositive()) {
    throw new ApiError("An exchange rate must be greater than zero", 400);
  }

  const asOf = _atMidnightUtc(payload.asOf || new Date());

  const stored = await ExchangeRate.findOneAndUpdate(
    { companyId, fromCurrency, toCurrency, asOf },
    {
      $set: {
        rate: toStored(rate, RATE_SCALE),
        source: payload.source || "manual",
        note: payload.note || "",
        createdBy: actorId ? String(actorId) : null,
      },
      $setOnInsert: { companyId, fromCurrency, toCurrency, asOf },
    },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  );

  await audit.record({
    companyId,
    actorId,
    action: "exchangeRate.recorded",
    targetType: "exchangeRate",
    targetId: stored._id,
    after: {
      fromCurrency,
      toCurrency,
      rate: rate.toString(),
      asOf: asOf.toISOString(),
    },
    note: payload.note || "",
  });

  return stored;
};

/**
 * The rate from `fromCurrency` to `toCurrency` in force on `date`.
 *
 * Returns a [Decimal]. Identity is 1. A direct quote wins; failing that, the
 * inverse of the reverse quote is used, because `USD→EUR` and `EUR→USD` are
 * the same fact and making an operator enter both is how one of them ends up
 * stale. Nothing else is attempted — no triangulation through the base
 * currency, because the result would depend on which path the code happened
 * to take.
 */
const rateOn = async (companyId, fromCurrency, toCurrency, date) => {
  const from = String(fromCurrency || "").trim().toUpperCase();
  const to = String(toCurrency || "").trim().toUpperCase();
  if (from === to) return decimal(1);

  const asOf = new Date(date);

  const direct = await ExchangeRate.findOne({
    companyId,
    fromCurrency: from,
    toCurrency: to,
    asOf: { $lte: asOf },
  }).sort({ asOf: -1 });

  if (direct) return decimal(direct.rate);

  const reverse = await ExchangeRate.findOne({
    companyId,
    fromCurrency: to,
    toCurrency: from,
    asOf: { $lte: asOf },
  }).sort({ asOf: -1 });

  if (reverse) {
    const value = decimal(reverse.rate);
    if (value.isZero()) {
      throw new ApiError(
        `The stored ${to}→${from} rate is zero and cannot be inverted`,
        409
      );
    }
    return decimal(1).dividedBy(value, RATE_SCALE);
  }

  throw new ApiError(
    `No exchange rate for ${from}→${to} on or before ${asOf.toISOString().slice(0, 10)}. Record one before posting in this currency.`,
    409
  );
};

const _atMidnightUtc = (value) => {
  const at = new Date(value);
  return new Date(
    Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate())
  );
};

module.exports = {
  list,
  create,
  update,
  deactivate,
  assertUsable,
  listRates,
  recordRate,
  rateOn,
};
