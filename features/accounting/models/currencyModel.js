const mongoose = require("mongoose");

const { accountingSchemaOptions, companyField } = require("./schemaHelpers");
const { MAX_CURRENCY_PRECISION } = require("../accountingConstants");

/**
 * A currency this company is configured to transact in.
 *
 * A currency exists here or it cannot be used. There is no list of world
 * currencies in the code and no symbol table: a company that wants to invoice
 * in another currency configures it, with the symbol and precision it wants
 * shown, and a rate (see `exchangeRateModel`) before anything can be posted
 * in it. That is the only way a multi-currency ledger can be audited — a
 * hardcoded symbol or an assumed rate is an amount nobody can reproduce.
 */
const currencySchema = new mongoose.Schema(
  {
    companyId: companyField(),

    code: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      minlength: 3,
      maxlength: 3,
    },
    name: { type: String, required: true, trim: true },

    /** Shown beside amounts. Whatever the company wants; never inferred. */
    symbol: { type: String, default: "", trim: true },

    /** Where the symbol goes, which differs by currency and by locale. */
    symbolPosition: {
      type: String,
      enum: ["before", "after"],
      default: "before",
    },

    precision: {
      type: Number,
      required: true,
      default: 2,
      min: 0,
      max: MAX_CURRENCY_PRECISION,
    },

    isActive: { type: Boolean, default: true },

    createdBy: { type: String, default: null },
  },
  accountingSchemaOptions()
);

currencySchema.index({ companyId: 1, code: 1 }, { unique: true });

module.exports = mongoose.model("AccountingCurrency", currencySchema);
