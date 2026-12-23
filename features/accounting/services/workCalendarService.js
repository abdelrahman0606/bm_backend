const { decimal } = require("../money");
const ApiError = require("../../../utils/apiError");

/**
 * What a calendar day was, for one employee.
 *
 * Pure functions over plain inputs — a schedule object, a list of holidays, a
 * date range — with no database behind them. That is deliberate: this is the
 * arithmetic the payroll engine and the leave module both depend on, it is
 * where an off-by-one costs somebody a day's pay, and it is only testable at
 * this scale if it does not need a connection.
 *
 * Three rules, each of which the brief states outright:
 *
 *  1. **A day is classified, not assumed.** Working, weekend or holiday comes
 *     from the employee's own `workDays` and the company's holiday calendar.
 *     There is no default week here and no notion of a 30-day month.
 *  2. **Every boundary is the UTC calendar day.** A date is reduced to
 *     `Date.UTC(y, m, d)` before anything is counted, so a period does not
 *     gain or lose a day because the server moved time zone.
 *  3. **Paid leave is not absence.** This file only counts days and says what
 *     kind they were; what each kind is worth is the payroll engine's, read
 *     from policy rather than guessed here.
 */

/** The UTC midnight of the calendar day `value` falls on. */
const utcDay = (value) => {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new ApiError("A valid date is required", 400);
  }
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
  );
};

/** Every UTC calendar day from `from` to `to`, both ends included. */
const daysInRange = (from, to) => {
  const start = utcDay(from);
  const end = utcDay(to);
  if (end < start) {
    throw new ApiError("The end of the period is before its start", 400);
  }

  const days = [];
  const cursor = new Date(start);
  while (cursor <= end) {
    days.push(new Date(cursor));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return days;
};

/**
 * The holiday falling on `day`, from a plain list of `{date, name, isHalfDay}`.
 *
 * Takes the list rather than a calendar document so a caller can pass a
 * mongoose document's `days`, a literal, or nothing at all.
 */
const holidayOn = (day, holidays = []) => {
  const target = utcDay(day).getTime();
  return (
    (holidays || []).find((holiday) => {
      if (!holiday || !holiday.date) return false;
      return utcDay(holiday.date).getTime() === target;
    }) || null
  );
};

/**
 * What `day` is for an employee on `workDays`.
 *
 * A holiday on a day the employee does not work is reported as a weekend: it
 * was never a day they were due in, and counting it as a holiday would let a
 * company pay a holiday premium for somebody's day off.
 */
const classifyDay = (day, { workDays = [], holidays = [] } = {}) => {
  const date = utcDay(day);
  const isScheduled = (workDays || []).includes(date.getUTCDay());

  if (!isScheduled) {
    return { date, kind: "weekend", isHalfDay: false, name: "" };
  }

  const holiday = holidayOn(date, holidays);
  if (holiday) {
    return {
      date,
      kind: "holiday",
      isHalfDay: Boolean(holiday.isHalfDay),
      name: String(holiday.name || ""),
    };
  }

  return { date, kind: "working", isHalfDay: false, name: "" };
};

/**
 * How a period breaks down for one employee.
 *
 * `scheduledDays` is the figure payroll divides by when the company prorates
 * on scheduled working days: a half-day holiday counts as half a working day,
 * because the employee was due in for half of it.
 */
const describePeriod = ({ from, to, workDays = [], holidays = [] }) => {
  const days = daysInRange(from, to);

  let working = decimal("0");
  let weekend = 0;
  let holidayCount = 0;
  let halfDays = 0;
  const classified = [];

  for (const day of days) {
    const info = classifyDay(day, { workDays, holidays });
    classified.push(info);

    if (info.kind === "working") {
      working = working.plus(decimal("1"));
    } else if (info.kind === "holiday") {
      holidayCount += 1;
      if (info.isHalfDay) {
        halfDays += 1;
        working = working.plus(decimal("0.5"));
      }
    } else {
      weekend += 1;
    }
  }

  return {
    from: utcDay(from),
    to: utcDay(to),
    calendarDays: days.length,
    scheduledDays: working.toString(),
    weekendDays: weekend,
    holidayDays: holidayCount,
    halfHolidayDays: halfDays,
    days: classified,
  };
};

/**
 * The days a leave request actually consumes.
 *
 * Governed by the leave type, not by the length of the period: a type that
 * does not count weekends turns a Thursday-to-Sunday request into two days,
 * and a type that counts everything turns it into four. `isHalfDay` is only
 * meaningful for a single-day request, which is the only shape a half day
 * has — the service refuses the combination elsewhere rather than silently
 * halving a week.
 */
const countLeaveDays = ({
  from,
  to,
  workDays = [],
  holidays = [],
  countsWeekends = false,
  countsHolidays = false,
  isHalfDay = false,
}) => {
  const days = daysInRange(from, to);

  if (isHalfDay) {
    if (days.length !== 1) {
      throw new ApiError("A half day has to be a single date", 400);
    }
    const info = classifyDay(days[0], { workDays, holidays });
    if (info.kind === "weekend" && !countsWeekends) return "0";
    if (info.kind === "holiday" && !countsHolidays) return "0";
    return "0.5";
  }

  let total = decimal("0");
  for (const day of days) {
    const info = classifyDay(day, { workDays, holidays });

    if (info.kind === "working") {
      total = total.plus(info.isHalfDay ? decimal("0.5") : decimal("1"));
    } else if (info.kind === "holiday") {
      if (countsHolidays) total = total.plus(decimal("1"));
      else if (info.isHalfDay) total = total.plus(decimal("0.5"));
    } else if (countsWeekends) {
      total = total.plus(decimal("1"));
    }
  }

  return total.toString();
};

/**
 * The divisor a daily rate is derived with, under a company's policy.
 *
 * The brief says outright that a monthly salary must not be assumed to divide
 * by 30, so all three bases the settings offer are implemented and the caller
 * passes the one the company configured. `fixedDivisor` is the company's own
 * number — often 30, sometimes 26 — and is used only when it was chosen.
 *
 * Returns a decimal string. Throws when the basis would give zero, because a
 * daily rate of "divide by nothing" has to be a refusal, not an infinity.
 */
const prorationDivisor = ({
  basis = "scheduledWorkingDays",
  fixedDivisor = 30,
  from,
  to,
  workDays = [],
  holidays = [],
}) => {
  if (basis === "fixedDivisor") {
    const divisor = Number(fixedDivisor);
    if (!Number.isFinite(divisor) || divisor <= 0) {
      throw new ApiError(
        "The company's fixed proration divisor has to be greater than zero",
        400
      );
    }
    return decimal(String(divisor)).toString();
  }

  if (basis === "calendarDays") {
    const days = daysInRange(from, to).length;
    return decimal(String(days)).toString();
  }

  const described = describePeriod({ from, to, workDays, holidays });
  if (decimal(described.scheduledDays).isZero()) {
    throw new ApiError(
      "This employee has no scheduled working days in the period, so a daily rate cannot be derived. Check the working schedule and the holiday calendar.",
      409
    );
  }
  return described.scheduledDays;
};

module.exports = {
  utcDay,
  daysInRange,
  holidayOn,
  classifyDay,
  describePeriod,
  countLeaveDays,
  prorationDivisor,
};
