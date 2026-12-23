const mongoose = require("mongoose");

const {
  accountingSchemaOptions,
  amountField,
  companyField,
} = require("./schemaHelpers");

/**
 * One exchange rate, as of one date.
 *
 * Rates are **historical records, not settings**: an entry posted in March is
 * translated at March's rate for ever, and re-running a report next year must
 * give the same answer it gave this year. So a rate is never updated in
 * place — a new rate is recorded with a later `asOf`, and the translation
 * looks up the latest rate on or before the entry's date.
 *
 * Stored as `Decimal128` at a higher scale than money: a rate of
 * `0.0000312` is ordinary, and rounding it to two places would be a rounding
 * error of several thousand percent.
 */
const exchangeRateSchema = new mongoose.Schema(
  {
    companyId: companyField(),

    fromCurrency: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      minlength: 3,
      maxlength: 3,
    },
    toCurrency: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      minlength: 3,
      maxlength: 3,
    },

    /** How many units of `toCurrency` one unit of `fromCurrency` buys. */
    rate: amountField(),

    asOf: { type: Date, required: true },

    /** Where the number came from, so a figure can be defended later. */
    source: { type: String, default: "manual", trim: true },
    note: { type: String, default: "", trim: true },

    createdBy: { type: String, default: null },
  },
  accountingSchemaOptions()
);

// The lookup the translator performs: this pair, latest date not after X.
exchangeRateSchema.index({
  companyId: 1,
  fromCurrency: 1,
  toCurrency: 1,
  asOf: -1,
});

// One rate per pair per day. A second rate for the same day replaces it
// through the service, which is an update of today's quote rather than a
// second history row.
exchangeRateSchema.index(
  { companyId: 1, fromCurrency: 1, toCurrency: 1, asOf: 1 },
  { unique: true }
);

module.exports = mongoose.model("AccountingExchangeRate", exchangeRateSchema);
