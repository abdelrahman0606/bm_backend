const mongoose = require("mongoose");

const { accountingSchemaOptions, companyField } = require("./schemaHelpers");

/**
 * The company's non-working days for one year.
 *
 * Payroll cannot tell an unpaid absence from a public holiday without this,
 * and the brief is explicit that it must not guess: a scheduled day with no
 * check-in and no approved leave is an absence, but a holiday was never a
 * scheduled day in the first place.
 *
 * A calendar belongs to a year and, optionally, to one branch — a company
 * with branches in two countries keeps two calendars for the same year, and
 * `branchId: null` means "every branch".
 */
const holidaySchema = new mongoose.Schema(
  {
    /** Stored as the UTC midnight of the calendar day, like every other date here. */
    date: { type: Date, required: true },
    name: { type: String, required: true, trim: true },

    /**
     * Half a working day. Payroll counts it as 0.5 of a scheduled day rather
     * than rounding it away in either direction.
     */
    isHalfDay: { type: Boolean, default: false },
  },
  { _id: false }
);

const holidayCalendarSchema = new mongoose.Schema(
  {
    companyId: companyField(),

    /** The calendar year the days belong to, so a lookup needs one query. */
    year: { type: Number, required: true, min: 1970, max: 9999 },

    name: { type: String, required: true, trim: true },

    /** `null` means the calendar applies to every branch. */
    branchId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingBranch",
      default: null,
    },

    days: { type: [holidaySchema], default: [] },

    isActive: { type: Boolean, default: true },

    createdBy: { type: String, default: null },
    updatedBy: { type: String, default: null },
  },
  accountingSchemaOptions()
);

holidayCalendarSchema.index(
  { companyId: 1, year: 1, branchId: 1 },
  { unique: true }
);

/**
 * The holiday falling on `date`, or null.
 *
 * Compared on the UTC calendar day, never on the instant: a holiday must not
 * move because the server is in another time zone.
 */
holidayCalendarSchema.methods.holidayOn = function holidayOn(date) {
  const target = Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate()
  );
  return (
    (this.days || []).find((day) => {
      const stored = new Date(day.date);
      return (
        Date.UTC(
          stored.getUTCFullYear(),
          stored.getUTCMonth(),
          stored.getUTCDate()
        ) === target
      );
    }) || null
  );
};

module.exports = mongoose.model("AccountingHolidayCalendar", holidayCalendarSchema);
