/**
 * Schema plumbing for the HR models.
 *
 * Deliberately a re-export of the accounting helpers rather than a copy. Two
 * of the three jobs they do are project-wide facts, not accounting ones:
 *
 *  - the `_id → id` / drop `__v` transform, which the Flutter client's
 *    `idOf()` helper relies on for every document in this API;
 *  - turning `Decimal128` into a decimal **string** on the way out, so a
 *    client never has to unwrap `{"$numberDecimal":"…"}` and never reaches
 *    for `Number(...)` on a monetary value.
 *
 * HR carries money too — a contract quotes a wage — so the second one matters
 * here as much as it does in the ledger. A second implementation of it would
 * be a second chance to get it wrong.
 *
 * The one import this feature makes into accounting is therefore this file,
 * and it imports plumbing, not business rules.
 */

const {
  accountingSchemaOptions,
  amountField,
  optionalAmountField,
  companyField,
  normalizeDecimals,
  isDecimal128,
} = require("../../accounting/models/schemaHelpers");

module.exports = {
  hrSchemaOptions: accountingSchemaOptions,
  amountField,
  optionalAmountField,
  companyField,
  normalizeDecimals,
  isDecimal128,
};
