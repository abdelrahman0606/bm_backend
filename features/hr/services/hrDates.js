const ApiError = require("../../../utils/apiError");

/**
 * Dates, as HR means them.
 *
 * Every date in this feature is a **calendar day**, not an instant: a contract
 * that ends on the 31st ends on the 31st wherever the reader is, and a
 * passport does not expire three hours earlier in Cairo than in London. So
 * every date that comes in is pinned to UTC midnight, and every comparison is
 * between pinned days.
 *
 * This is the same normalization `employeeFinanceService` already applies to
 * hire dates, kept in its own file because contracts, documents, postings and
 * applications all need it and none of them should import another feature's
 * service to get it.
 */

/** Midnight UTC on the calendar day of `value`, or null when absent. */
const asDay = (value, field = "date") => {
  if (value === undefined || value === null || value === "") return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new ApiError(`${field} is not a valid date`, 400);
  }
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
  );
};

/** Midnight UTC today. The reference point for every derived status. */
const today = () => asDay(new Date());

/** `days` calendar days after `day`. Negative counts backwards. */
const addDays = (day, days) => {
  const moved = new Date(day.getTime());
  moved.setUTCDate(moved.getUTCDate() + Number(days || 0));
  return moved;
};

/**
 * Whole calendar days from `from` to `to`; negative when `to` is earlier.
 *
 * Computed on pinned days, so it is never off by one because of a daylight
 * saving change between the two dates.
 */
const daysBetween = (from, to) =>
  Math.round((to.getTime() - from.getTime()) / 86400000);

module.exports = { asDay, today, addDays, daysBetween };
