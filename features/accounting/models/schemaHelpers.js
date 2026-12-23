const mongoose = require("mongoose");

/**
 * Shared schema plumbing for the accounting models.
 *
 * Two jobs, both of which every model in this feature needs and neither of
 * which belongs in each model's file:
 *
 *  1. the project's `_id → id` / drop `__v` transform, so the Flutter client's
 *     `idOf()` helper finds an id on an accounting document exactly as it does
 *     on every other document in the API;
 *  2. turning `Decimal128` into a plain decimal **string** on the way out.
 *
 * The second one is the important one. Mongoose serializes a `Decimal128` as
 * `{"$numberDecimal":"123.45"}`, which a client would have to know to unwrap,
 * and the obvious unwrapping — `Number(...)` — reintroduces the floating-point
 * error the whole feature is arranged to avoid. So every monetary field leaves
 * this API as a string, and the client parses strings.
 */

const isDecimal128 = (value) =>
  value !== null &&
  typeof value === "object" &&
  value._bsontype === "Decimal128";

/**
 * Replaces every `Decimal128` in `value`, however deeply nested, with its
 * decimal string. Mutates arrays and plain objects in place and returns
 * `value`, which is what a mongoose transform wants.
 */
const normalizeDecimals = (value) => {
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const item = value[index];
      if (isDecimal128(item)) {
        value[index] = item.toString();
      } else if (item && typeof item === "object") {
        normalizeDecimals(item);
      }
    }
    return value;
  }

  if (value && typeof value === "object") {
    for (const key of Object.keys(value)) {
      const item = value[key];
      if (isDecimal128(item)) {
        value[key] = item.toString();
      } else if (item && typeof item === "object" && !(item instanceof Date)) {
        normalizeDecimals(item);
      }
    }
  }

  return value;
};

const transform = (doc, ret) => {
  ret.id = ret._id;
  delete ret._id;
  delete ret.__v;
  return normalizeDecimals(ret);
};

/** The schema options every accounting model uses. */
const accountingSchemaOptions = (extra = {}) => ({
  timestamps: true,
  toJSON: { virtuals: true, transform },
  toObject: { virtuals: true, transform },
  ...extra,
});

/** A monetary field. Stored as `Decimal128`, defaulting to zero, never null. */
const amountField = (options = {}) => ({
  type: mongoose.Schema.Types.Decimal128,
  required: true,
  default: () => mongoose.Types.Decimal128.fromString("0"),
  ...options,
});

/** An optional monetary field, where absent and zero mean different things. */
const optionalAmountField = (options = {}) => ({
  type: mongoose.Schema.Types.Decimal128,
  default: null,
  ...options,
});

/** A company reference. Every accounting document is company-scoped. */
const companyField = () => ({
  type: mongoose.Schema.Types.ObjectId,
  ref: "Company",
  required: true,
  index: true,
});

module.exports = {
  accountingSchemaOptions,
  amountField,
  optionalAmountField,
  companyField,
  normalizeDecimals,
  isDecimal128,
};
