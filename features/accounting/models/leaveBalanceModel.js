const mongoose = require("mongoose");

const {
  accountingSchemaOptions,
  companyField,
  amountField,
} = require("./schemaHelpers");

/**
 * One employee's standing in one leave type for one year.
 *
 * Deliberately a record of four separate quantities rather than a single
 * "remaining" number: granted, carried over, taken and pending each come
 * from a different place, and a single figure cannot be audited or repaired.
 * `remaining` is computed, never stored.
 *
 * `pendingDays` is what unapproved requests are holding. Without it, an
 * employee with two days left could have four days of requests waiting and
 * both would be approved by someone looking at the same balance.
 */
const adjustmentSchema = new mongoose.Schema(
  {
    on: { type: Date, required: true },
    /** Signed: negative takes days away. */
    days: {
      type: mongoose.Schema.Types.Decimal128,
      required: true,
    },
    reason: { type: String, required: true, trim: true },
    by: { type: String, default: null },
  },
  { _id: false }
);

const leaveBalanceSchema = new mongoose.Schema(
  {
    companyId: companyField(),

    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    leaveTypeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingLeaveType",
      required: true,
    },

    year: { type: Number, required: true, min: 1970, max: 9999 },

    /** Granted for the year, or accrued so far when the type accrues monthly. */
    entitledDays: amountField(),
    carriedOverDays: amountField(),
    takenDays: amountField(),
    pendingDays: amountField(),

    adjustments: { type: [adjustmentSchema], default: [] },

    updatedBy: { type: String, default: null },
  },
  accountingSchemaOptions()
);

leaveBalanceSchema.index(
  { companyId: 1, userId: 1, leaveTypeId: 1, year: 1 },
  { unique: true }
);

/** Entitled + carried + adjustments − taken − pending, as a decimal string. */
leaveBalanceSchema.methods.remainingDays = function remainingDays() {
  const money = require("../money");
  const adjusted = (this.adjustments || []).reduce(
    (total, adjustment) => total.plus(money.decimal(adjustment.days)),
    money.decimal("0")
  );
  return money
    .decimal(this.entitledDays)
    .plus(money.decimal(this.carriedOverDays))
    .plus(adjusted)
    .minus(money.decimal(this.takenDays))
    .minus(money.decimal(this.pendingDays))
    .toString();
};

module.exports = mongoose.model("AccountingLeaveBalance", leaveBalanceSchema);
