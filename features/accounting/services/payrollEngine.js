const { decimal, ROUND_HALF_UP, ROUND_HALF_EVEN, ROUND_DOWN } = require("../money");
const ApiError = require("../../../utils/apiError");
const workCalendar = require("./workCalendarService");

/**
 * The payroll calculation, and nothing else.
 *
 * This module touches no database, no settings lookup and no clock. It is
 * given one employee's facts as plain data and returns the payslip those
 * facts imply. Everything it would otherwise be tempted to assume — the
 * proration basis, the divisor, whether absence is deducted, the tax rule,
 * the rounding mode, the overtime multipliers — arrives as an argument,
 * because every one of those is a company's policy and not this code's.
 *
 * Keeping it pure is not tidiness. A payroll engine is the one piece of a
 * finance system that must be exercised across dozens of awkward
 * combinations — a mid-month joiner with unpaid leave and a loan, a leaver
 * with approved weekend overtime, a part-timer on a four-day week — and an
 * engine that needs a Mongo instance to answer a question is an engine that
 * gets tested once.
 *
 * ## What it refuses to guess
 *
 * - **Absence.** BM's attendance is a single check-in timestamp with no
 *   check-out, so hours worked cannot be derived from it. `absentDays` is
 *   supplied by the operator or it is zero. The engine never infers an
 *   absence from a missing check-in, because a missing check-in is just as
 *   likely to be a forgotten tap.
 * - **Overtime.** Only approved records, priced by the rule that approved
 *   them. Nothing is inferred from a long day.
 * - **Tax.** `none` unless the company configured a rule.
 * - **A component it cannot settle.** `formulaFree` with no amount supplied
 *   produces a warning and a zero line, never a guess.
 */

const ZERO = decimal("0");

const ROUNDING = Object.freeze({
  HALF_UP: ROUND_HALF_UP,
  HALF_EVEN: ROUND_HALF_EVEN,
  ROUND_DOWN: ROUND_DOWN,
});

/** The scale intermediate rates are carried at before the final rounding. */
const RATE_SCALE = 10;

const _mode = (name) => ROUNDING[name] || ROUND_HALF_UP;

const _d = (value) => decimal(value);

/** Rounds to the company's precision, with the company's mode. */
/**
 * A day count as a string, without the working scale's trailing zeros.
 *
 * Days are decimals because a half day is real and a 75%-paid day is 0.25 of
 * an unpaid one, but `3.0000000000` is noise on a payslip. Trailing zeros go;
 * a genuine fraction stays.
 */
const _days = (value) => {
  const text = value.toString();
  if (!text.includes(".")) return text;
  const trimmed = text.replace(/0+$/, "").replace(/.$/, "");
  return trimmed === "" || trimmed === "-" ? "0" : trimmed;
};

const _money = (value, precision, mode) =>
  _d(value).round(precision, _mode(mode));

const _utc = (value) => workCalendar.utcDay(value);

const _isBefore = (a, b) => a.getTime() < b.getTime();
const _isAfter = (a, b) => a.getTime() > b.getTime();

/**
 * The part of `[from, to]` an employee was actually employed for.
 *
 * A mid-month joiner is not owed the first half of the month and a leaver is
 * not owed the second half. Returns null when the two do not overlap at all,
 * which is how the caller knows to exclude rather than to pay zero.
 */
const employmentWindow = ({ from, to, hireDate, terminationDate }) => {
  const periodFrom = _utc(from);
  const periodTo = _utc(to);
  let start = periodFrom;
  let end = periodTo;

  if (hireDate) {
    const hired = _utc(hireDate);
    if (_isAfter(hired, periodTo)) return null;
    if (_isAfter(hired, start)) start = hired;
  }

  if (terminationDate) {
    const left = _utc(terminationDate);
    if (_isBefore(left, periodFrom)) return null;
    if (_isBefore(left, end)) end = left;
  }

  if (_isAfter(start, end)) return null;
  return { from: start, to: end };
};

/**
 * How many days of leave fall inside the window, and how many of those are
 * unpaid in effect.
 *
 * A request's pay rule is frozen on the request itself, so this reads what
 * was decided rather than what the type says today. Partly-paid leave at 75 %
 * costs a quarter of a day's pay per day, which is why the unpaid figure is
 * a decimal and not a count.
 */
const classifyLeave = ({ window, requests = [] }) => {
  let paidDays = ZERO;
  let unpaidEquivalent = ZERO;
  const taken = [];

  for (const request of requests) {
    const overlapFrom = _isAfter(_utc(request.fromDate), window.from)
      ? _utc(request.fromDate)
      : window.from;
    const overlapTo = _isBefore(_utc(request.toDate), window.to)
      ? _utc(request.toDate)
      : window.to;
    if (_isAfter(overlapFrom, overlapTo)) continue;

    // `daysInPeriod` is the caller's: it counted them with the leave type's
    // own weekend and holiday rules, which this module does not hold.
    const days = _d(request.daysInPeriod ?? "0");
    if (days.isZero()) continue;

    let unpaid = ZERO;
    if (request.payKind === "unpaid") {
      unpaid = days;
    } else if (request.payKind === "partiallyPaid") {
      const percent = _d(request.paidPercent ?? "0");
      // The unpaid share is what the company does not pay: 100 − percent.
      unpaid = days
        .times(_d("100").minus(percent))
        .dividedBy(100, RATE_SCALE);
    }

    paidDays = paidDays.plus(days.minus(unpaid));
    unpaidEquivalent = unpaidEquivalent.plus(unpaid);

    taken.push({
      requestId: request.requestId,
      leaveTypeCode: request.leaveTypeCode || "",
      leaveTypeName: request.leaveTypeName || "",
      payKind: request.payKind || "paid",
      paidPercent: request.paidPercent ?? null,
      days: days.toString(),
      unpaidDays: unpaid.toString(),
    });
  }

  return {
    paidLeaveDays: paidDays,
    unpaidLeaveDays: unpaidEquivalent,
    taken,
  };
};

/**
 * The attendance picture for one employee over one period.
 *
 * `payableDays` is what the employee is due before any component is looked
 * at: the days they were employed for, less the days they were absent. Paid
 * leave is **not** subtracted — the brief is explicit that paid leave must
 * never be treated as an absence, and this is the line of code that honours
 * it.
 *
 * Unpaid leave is not subtracted here either, though it does reduce pay. It
 * becomes a deduction line of its own instead, so the payslip says "three
 * days of unpaid leave, at this daily rate" rather than quietly handing the
 * employee a smaller basic with no explanation. The net is the same; what
 * the employee can check is not.
 */
const describeAttendance = ({
  from,
  to,
  window,
  workDays = [],
  holidays = [],
  policy,
  absentDays = "0",
  leave,
}) => {
  const whole = workCalendar.describePeriod({ from, to, workDays, holidays });
  const worked = workCalendar.describePeriod({
    from: window.from,
    to: window.to,
    workDays,
    holidays,
  });

  const divisor = _d(
    workCalendar.prorationDivisor({
      basis: policy.prorationBasis,
      fixedDivisor: policy.fixedDivisor,
      from,
      to,
      workDays,
      holidays,
    })
  );

  const employedDays =
    policy.prorationBasis === "calendarDays"
      ? _d(String(worked.calendarDays))
      : _d(worked.scheduledDays);

  const absent = policy.deductAbsence ? _d(absentDays) : ZERO;
  const unpaidLeave = policy.deductUnpaidLeave ? leave.unpaidLeaveDays : ZERO;

  let payable = employedDays.minus(absent);
  if (payable.isNegative()) payable = ZERO;

  const isFullPeriod =
    window.from.getTime() === _utc(from).getTime() &&
    window.to.getTime() === _utc(to).getTime() &&
    absent.isZero();

  return {
    calendarDays: whole.calendarDays,
    scheduledDays: whole.scheduledDays,
    weekendDays: whole.weekendDays,
    holidayDays: String(whole.holidayDays),
    employedDays: employedDays.toString(),
    paidLeaveDays: _days(leave.paidLeaveDays),
    unpaidLeaveDays: _days(leave.unpaidLeaveDays),
    absentDays: absent.toString(),
    payableDays: payable.toString(),
    prorationBasis: policy.prorationBasis,
    prorationDivisor: divisor.toString(),
    isFullPeriod,
    _divisor: divisor,
    _payable: payable,
    _employed: employedDays,
    _absent: absent,
    _unpaidLeave: unpaidLeave,
  };
};

/**
 * The full-period value of every revision line, before any proration.
 *
 * Two passes, because a percentage of gross cannot be computed until the
 * fixed and basic-derived parts are known. A percentage of gross that
 * referred to a gross including itself would be circular, so `percentOfGross`
 * is taken against the gross of everything that is not itself a percentage
 * of gross — and the line says so, because an employee is entitled to know
 * what their 10 % was 10 % of.
 */
const valueComponents = ({ lines = [], dailyRateBase, hourlyRateBase, counts }) => {
  const resolved = [];
  const warnings = [];

  let basic = ZERO;
  for (const line of lines) {
    if (line.kind !== "earning") continue;
    if (line.isBasic || String(line.code).toUpperCase() === "BASIC") {
      basic = basic.plus(_d(line.value ?? "0"));
    }
  }

  // Pass one: everything that does not depend on the gross.
  for (const line of lines) {
    const value = _d(line.value ?? "0");
    let amount = null;
    let basis = null;
    let rate = null;
    let quantity = null;

    switch (line.calculation) {
      case "fixed":
        amount = value;
        break;
      case "percentOfBasic":
        basis = basic;
        rate = value;
        amount = basic.times(value).dividedBy(100, RATE_SCALE);
        break;
      case "perDay":
        rate = value;
        quantity = _d(counts.days ?? "0");
        amount = value.times(quantity);
        break;
      case "perHour":
        rate = value;
        quantity = _d(counts.hours ?? "0");
        amount = value.times(quantity);
        break;
      case "percentOfGross":
        // Deferred to pass two.
        break;
      case "formulaFree": {
        const supplied = line.suppliedAmount;
        if (supplied === undefined || supplied === null || supplied === "") {
          warnings.push(
            `${line.code || line.name}: this component has no formula and no ` +
              "amount was supplied for this run, so it was left at zero rather " +
              "than guessed"
          );
          amount = ZERO;
        } else {
          amount = _d(supplied);
        }
        break;
      }
      default:
        amount = value;
        break;
    }

    resolved.push({ line, amount, basis, rate, quantity });
  }

  // The base a percentage of gross is taken against: every earning that is
  // not itself a percentage of gross.
  let grossBase = ZERO;
  for (const entry of resolved) {
    if (entry.amount === null) continue;
    if (entry.line.kind !== "earning") continue;
    grossBase = grossBase.plus(entry.amount);
  }

  // Pass two.
  for (const entry of resolved) {
    if (entry.amount !== null) continue;
    const value = _d(entry.line.value ?? "0");
    entry.basis = grossBase;
    entry.rate = value;
    entry.amount = grossBase.times(value).dividedBy(100, RATE_SCALE);
  }

  return { resolved, basic, warnings, dailyRateBase, hourlyRateBase };
};

/**
 * Payroll tax for one period's taxable amount.
 *
 * Returns zero and says why when there is no rule, which is the default. An
 * employee marked exempt pays none; a profile with its own rate uses that
 * rate instead of the company's, which is what "overrides company policy"
 * on the profile means.
 */
const computeTax = ({
  taxable,
  gross,
  rule = {},
  isTaxExempt = false,
  rateOverride = null,
  precision = 2,
  roundingMode = "HALF_UP",
}) => {
  const base = rule.basis === "gross" ? _d(gross) : _d(taxable);

  if (isTaxExempt) {
    return { amount: ZERO, note: "exempt", base };
  }

  if (rateOverride !== null && rateOverride !== undefined) {
    const percent = _d(rateOverride);
    return {
      amount: _money(base.times(percent).dividedBy(100, RATE_SCALE), precision, roundingMode),
      note: "profile rate",
      base,
      rate: percent,
    };
  }

  const mode = rule.mode || "none";

  if (mode === "none") {
    return { amount: ZERO, note: "no payroll tax configured", base };
  }

  if (mode === "flatPercent") {
    const percent = _d(rule.flatPercent ?? "0");
    return {
      amount: _money(base.times(percent).dividedBy(100, RATE_SCALE), precision, roundingMode),
      note: "flat rate",
      base,
      rate: percent,
    };
  }

  // Progressive bands.
  const brackets = Array.isArray(rule.brackets) ? rule.brackets : [];
  if (brackets.length === 0) {
    return {
      amount: ZERO,
      note: "brackets selected but none defined",
      base,
    };
  }

  const annual = rule.bracketPeriod !== "perRun";
  const periods = Number(rule.periodsPerYear) || 12;
  if (annual && periods <= 0) {
    throw new ApiError(
      "Payroll tax brackets are stated per year, so periods per year has to be greater than zero",
      400
    );
  }

  // Annual bands need an annual amount. Scaling up, taxing, and scaling back
  // is what makes a progressive band mean the same thing in every month.
  const assessable = annual ? base.times(_d(String(periods))) : base;

  let tax = ZERO;
  let floor = ZERO;
  for (const bracket of brackets) {
    const ceiling =
      bracket.upTo === null || bracket.upTo === undefined
        ? null
        : _d(bracket.upTo);
    const percent = _d(bracket.percent ?? "0");

    const top = ceiling === null ? assessable : ceiling;
    if (assessable.compare(floor) <= 0) break;

    const slice = (assessable.compare(top) < 0 ? assessable : top).minus(floor);
    if (slice.isPositive()) {
      tax = tax.plus(slice.times(percent).dividedBy(100, RATE_SCALE));
    }

    if (ceiling === null) break;
    floor = ceiling;
  }

  const perPeriod = annual ? tax.dividedBy(_d(String(periods)), RATE_SCALE) : tax;

  return {
    amount: _money(perPeriod, precision, roundingMode),
    note: annual ? "annual brackets, apportioned" : "brackets per run",
    base,
  };
};

/**
 * What this run recovers against one employee's loans and advances.
 *
 * Never more than is still owed, and never more than the pay available —
 * recovering an employee into a negative net would be the company taking
 * money the employee does not have. When the available pay cannot cover the
 * scheduled installment, the shortfall is reported rather than carried
 * silently.
 */
const planRecoveries = ({
  obligations = [],
  availableForRecovery,
  payDate,
  precision = 2,
  roundingMode = "HALF_UP",
}) => {
  let remaining = _d(availableForRecovery);
  if (remaining.isNegative()) remaining = ZERO;

  const planned = [];
  const warnings = [];

  for (const obligation of obligations) {
    const outstanding = _d(obligation.outstanding ?? "0");
    if (!outstanding.isPositive()) continue;

    if (obligation.recoveryStartsOn) {
      const starts = _utc(obligation.recoveryStartsOn);
      if (_isAfter(starts, _utc(payDate))) continue;
    }

    let due = ZERO;
    let sequence = null;

    switch (obligation.recoveryMethod) {
      case "equalInstallments": {
        const next = (obligation.schedule || []).find(
          (installment) =>
            installment.status !== "paid" && installment.status !== "waived"
        );
        if (!next) continue;
        if (_isAfter(_utc(next.dueOn), _utc(payDate))) continue;
        due = _d(next.amount).minus(_d(next.paidAmount ?? "0"));
        sequence = next.sequence ?? null;
        break;
      }
      case "fixedAmountPerRun":
        due = _d(obligation.installmentAmount ?? "0");
        break;
      case "percentOfNetPay":
        due = _d(availableForRecovery)
          .times(_d(obligation.recoveryPercent ?? "0"))
          .dividedBy(100, RATE_SCALE);
        break;
      case "manual":
      default:
        // Recovered by hand, by recording a repayment. Payroll leaves it.
        continue;
    }

    if (!due.isPositive()) continue;

    // Never more than is owed.
    if (due.compare(outstanding) > 0) due = outstanding;

    let amount = _money(due, precision, roundingMode);

    if (amount.compare(remaining) > 0) {
      const shortfall = amount.minus(remaining);
      warnings.push(
        `${obligation.reference || obligation.kind}: ${shortfall.toString()} of ` +
          "this installment could not be recovered because the pay available " +
          "would not cover it; the balance stays outstanding"
      );
      amount = remaining;
    }

    if (!amount.isPositive()) continue;

    planned.push({
      obligationId: obligation.obligationId,
      kind: obligation.kind,
      reference: obligation.reference || "",
      installmentSequence: sequence,
      amount: amount.toString(),
      outstandingBefore: outstanding.toString(),
      outstandingAfter: outstanding.minus(amount).toString(),
    });

    remaining = remaining.minus(amount);
    if (!remaining.isPositive()) break;
  }

  return { planned, warnings };
};

/**
 * Computes one payslip.
 *
 * Everything in `input` is plain data. Nothing is read from anywhere, so the
 * same input always gives the same slip — which is what makes a payroll run
 * reproducible and a disputed figure explicable.
 */
const computePayslip = (input) => {
  const {
    period,
    policy,
    employee,
    revision,
    holidays = [],
    leaveRequests = [],
    overtimeByKind = [],
    obligations = [],
    absentDays = "0",
    suppliedAmounts = {},
  } = input;

  const precision = Number(policy.currencyPrecision ?? 2);
  const rounding = policy.roundingMode || "HALF_UP";
  const workDays = employee.workDays || [];

  const window = employmentWindow({
    from: period.from,
    to: period.to,
    hireDate: employee.hireDate,
    terminationDate: employee.terminationDate,
  });

  if (!window) {
    throw new ApiError(
      "This employee was not employed during the period, so no payslip can be computed",
      409
    );
  }

  const leave = classifyLeave({ window, requests: leaveRequests });

  const attendance = describeAttendance({
    from: period.from,
    to: period.to,
    window,
    workDays,
    holidays,
    policy,
    absentDays,
    leave,
  });

  const divisor = attendance._divisor;
  const payableDays = attendance._payable;
  const hoursPerDay = _d(employee.hoursPerDay ?? "8");

  const warnings = [];
  const lines = [];
  let sortOrder = 0;
  const push = (line) => {
    lines.push({ ...line, sortOrder: (sortOrder += 10) });
  };

  // ── The components, at their full-period value ──────────────────────────
  const valued = valueComponents({
    lines: (revision.lines || []).map((line) => ({
      ...line,
      suppliedAmount: suppliedAmounts[String(line.componentId)],
    })),
    counts: { days: payableDays.toString(), hours: ZERO.toString() },
  });
  warnings.push(...valued.warnings);

  // The daily and hourly rate are derived from the full-period earnings that
  // the company says are proratable. An allowance that is not proratable is
  // not part of a day's pay, which is what that flag means.
  let proratableFull = ZERO;
  for (const entry of valued.resolved) {
    if (entry.line.kind !== "earning") continue;
    if (entry.line.isProratable === false) continue;
    proratableFull = proratableFull.plus(entry.amount);
  }

  const dailyRate = divisor.isZero()
    ? ZERO
    : proratableFull.dividedBy(divisor, RATE_SCALE);
  const hourlyRate = hoursPerDay.isZero()
    ? ZERO
    : dailyRate.dividedBy(hoursPerDay, RATE_SCALE);

  // ── Earnings, prorated where the company says they prorate ─────────────
  let grossEarnings = ZERO;
  let taxableGross = ZERO;

  for (const entry of valued.resolved) {
    const { line } = entry;
    if (line.kind !== "earning") continue;

    const prorates = line.isProratable !== false && !attendance.isFullPeriod;
    const full = entry.amount;
    const earned = prorates
      ? divisor.isZero()
        ? ZERO
        : full.dividedBy(divisor, RATE_SCALE).times(payableDays)
      : full;

    const amount = _money(earned, precision, rounding);
    grossEarnings = grossEarnings.plus(amount);
    if (line.isTaxable) taxableGross = taxableGross.plus(amount);

    push({
      kind: "earning",
      componentId: line.componentId ?? null,
      code: line.code || "",
      name: line.name || "",
      calculation: line.calculation || "fixed",
      basis: entry.basis ? entry.basis.toString() : null,
      rate: entry.rate ? entry.rate.toString() : null,
      quantity: prorates ? payableDays.toString() : entry.quantity
        ? entry.quantity.toString()
        : null,
      amount: amount.toString(),
      isTaxable: Boolean(line.isTaxable),
      isProratable: line.isProratable !== false,
      note: prorates
        ? `${payableDays.toString()} of ${divisor.toString()} days`
        : "",
    });
  }

  // ── Overtime: approved records only, at the rule's multiplier ───────────
  let overtimeAmount = ZERO;
  const overtimeTaken = [];

  // The base an overtime hour is priced from is the components the company
  // flagged as part of it — not the whole gross, unless it said so.
  let overtimeBaseFull = ZERO;
  for (const entry of valued.resolved) {
    if (entry.line.kind !== "earning") continue;
    if (!entry.line.isPartOfOvertimeBase) continue;
    overtimeBaseFull = overtimeBaseFull.plus(entry.amount);
  }
  const overtimeDaily = divisor.isZero()
    ? ZERO
    : overtimeBaseFull.dividedBy(divisor, RATE_SCALE);
  const overtimeHourly = hoursPerDay.isZero()
    ? ZERO
    : overtimeDaily.dividedBy(hoursPerDay, RATE_SCALE);

  for (const group of overtimeByKind) {
    const hours = _d(group.hours ?? "0");
    if (!hours.isPositive()) continue;
    const multiplier = _d(group.multiplier ?? "1");

    if (overtimeBaseFull.isZero()) {
      warnings.push(
        "Overtime was approved but no salary component is marked as part of " +
          "the overtime base, so an overtime hour has no price. Flag the " +
          "components overtime is paid on."
      );
    }

    const amount = _money(
      overtimeHourly.times(multiplier).times(hours),
      precision,
      rounding
    );
    overtimeAmount = overtimeAmount.plus(amount);
    grossEarnings = grossEarnings.plus(amount);

    overtimeTaken.push({
      kind: group.kind,
      hours: hours.toString(),
      multiplier: multiplier.toString(),
      hourlyRate: overtimeHourly.toString(),
      amount: amount.toString(),
      recordIds: group.recordIds || [],
    });

    push({
      kind: "overtime",
      code: `OT-${group.kind}`,
      name: `Overtime (${group.kind})`,
      calculation: "engine",
      basis: overtimeHourly.toString(),
      rate: multiplier.toString(),
      quantity: hours.toString(),
      amount: amount.toString(),
      isTaxable: true,
      isProratable: false,
      note: `${hours.toString()} h × ${multiplier.toString()}`,
    });
    taxableGross = taxableGross.plus(amount);
  }

  // ── Absence and unpaid leave, as explicit lines ────────────────────────
  //
  // Proration already reduced the earnings, so deducting again would charge
  // twice. These lines are written when the company deducts absence at a
  // multiple above one — the extra above the day's pay already withheld —
  // so the slip shows the penalty as the separate thing it is.
  let absenceDeduction = ZERO;
  const multiplier = _d(String(policy.absenceDeductionMultiplier ?? 1));
  if (policy.deductAbsence && attendance._absent.isPositive() && multiplier.compare(_d("1")) > 0) {
    const extra = _money(
      dailyRate.times(attendance._absent).times(multiplier.minus(_d("1"))),
      precision,
      rounding
    );
    if (extra.isPositive()) {
      absenceDeduction = extra;
      push({
        kind: "absence",
        code: "ABSENCE",
        name: "Absence penalty",
        calculation: "engine",
        basis: dailyRate.toString(),
        rate: multiplier.toString(),
        quantity: attendance._absent.toString(),
        amount: extra.toString(),
        note:
          "the days themselves are already unpaid through proration; this is " +
          `the additional ${multiplier.minus(_d("1")).toString()}× the policy charges`,
      });
    }
  }

  // ── Unpaid leave, as the explicit line it should be ────────────────────
  let unpaidLeaveDeduction = ZERO;
  if (attendance._unpaidLeave.isPositive()) {
    const charged = _money(
      dailyRate.times(attendance._unpaidLeave),
      precision,
      rounding
    );
    if (charged.isPositive()) {
      unpaidLeaveDeduction = charged;
      push({
        kind: "unpaidLeave",
        code: "UNPAID",
        name: "Unpaid leave",
        calculation: "engine",
        basis: dailyRate.toString(),
        quantity: attendance._unpaidLeave.toString(),
        amount: charged.toString(),
        note:
          `${attendance._unpaidLeave.toString()} day(s) at the daily rate of ` +
          `${dailyRate.toString()}`,
      });
    }
  }

  // ── Deductions from the structure ──────────────────────────────────────
  let totalDeductions = absenceDeduction.plus(unpaidLeaveDeduction);

  for (const entry of valued.resolved) {
    const { line } = entry;
    if (line.kind !== "deduction") continue;

    // A deduction stated as a percentage was already taken against the
    // relevant base; a fixed one prorates only if the company says it does.
    const prorates = line.isProratable !== false && !attendance.isFullPeriod;
    const full = entry.amount;
    const due = prorates
      ? divisor.isZero()
        ? ZERO
        : full.dividedBy(divisor, RATE_SCALE).times(payableDays)
      : full;

    const amount = _money(due, precision, rounding);
    if (!amount.isPositive()) continue;
    totalDeductions = totalDeductions.plus(amount);

    push({
      kind: "deduction",
      componentId: line.componentId ?? null,
      code: line.code || "",
      name: line.name || "",
      calculation: line.calculation || "fixed",
      basis: entry.basis ? entry.basis.toString() : null,
      rate: entry.rate ? entry.rate.toString() : null,
      quantity: prorates ? payableDays.toString() : null,
      amount: amount.toString(),
      isProratable: line.isProratable !== false,
      note: prorates
        ? `${payableDays.toString()} of ${divisor.toString()} days`
        : "",
    });
  }

  // ── Employer contributions: a cost, not the employee's money ───────────
  let employerContributions = ZERO;
  for (const entry of valued.resolved) {
    const { line } = entry;
    if (line.kind !== "employerContribution") continue;

    const prorates = line.isProratable !== false && !attendance.isFullPeriod;
    const full = entry.amount;
    const due = prorates
      ? divisor.isZero()
        ? ZERO
        : full.dividedBy(divisor, RATE_SCALE).times(payableDays)
      : full;

    const amount = _money(due, precision, rounding);
    if (!amount.isPositive()) continue;
    employerContributions = employerContributions.plus(amount);

    push({
      kind: "employerContribution",
      componentId: line.componentId ?? null,
      code: line.code || "",
      name: line.name || "",
      calculation: line.calculation || "fixed",
      basis: entry.basis ? entry.basis.toString() : null,
      rate: entry.rate ? entry.rate.toString() : null,
      amount: amount.toString(),
      note: "paid by the company, not deducted from pay",
    });
  }

  // ── Tax ────────────────────────────────────────────────────────────────
  const tax = computeTax({
    taxable: taxableGross,
    gross: grossEarnings,
    rule: policy.tax || {},
    isTaxExempt: employee.isTaxExempt,
    rateOverride: employee.taxRateOverride ?? null,
    precision,
    roundingMode: rounding,
  });

  if (tax.amount.isPositive()) {
    totalDeductions = totalDeductions.plus(tax.amount);
    push({
      kind: "tax",
      code: "TAX",
      name: "Payroll tax",
      calculation: "engine",
      basis: tax.base.toString(),
      rate: tax.rate ? tax.rate.toString() : null,
      amount: tax.amount.toString(),
      note: tax.note,
    });
  } else if (tax.note && tax.note !== "no payroll tax configured") {
    warnings.push(`No payroll tax was deducted: ${tax.note}.`);
  }

  // ── Loan and advance recovery, last, against what is left ──────────────
  const beforeRecovery = grossEarnings.minus(totalDeductions);
  const recovery = planRecoveries({
    obligations,
    availableForRecovery: beforeRecovery.toString(),
    payDate: period.payDate || period.to,
    precision,
    roundingMode: rounding,
  });
  warnings.push(...recovery.warnings);

  let loanRecovery = ZERO;
  for (const planned of recovery.planned) {
    const amount = _d(planned.amount);
    loanRecovery = loanRecovery.plus(amount);
    totalDeductions = totalDeductions.plus(amount);
    push({
      kind: planned.kind === "advance" ? "advanceRecovery" : "loanRecovery",
      code: planned.reference || planned.kind.toUpperCase(),
      name: planned.kind === "advance" ? "Advance recovery" : "Loan recovery",
      calculation: "engine",
      amount: planned.amount,
      quantity:
        planned.installmentSequence === null
          ? null
          : String(planned.installmentSequence),
      note:
        `was owed ${planned.outstandingBefore}, ` +
        `${planned.outstandingAfter} left after this run`,
    });
  }

  // ── The net, and the rounding the company asked for ────────────────────
  let netPay = grossEarnings.minus(totalDeductions);
  let roundingAdjustment = ZERO;

  if (policy.roundNetToWholeUnit) {
    const rounded = netPay.round(0, _mode(rounding));
    roundingAdjustment = rounded.minus(netPay);
    if (!roundingAdjustment.isZero()) {
      push({
        kind: "rounding",
        code: "ROUNDING",
        name: "Rounding",
        calculation: "engine",
        // Signed, unlike every other line. Rounding is the one kind whose
        // direction its name does not imply, so the sign has to carry it.
        amount: roundingAdjustment.toString(),
        note:
          roundingAdjustment.isNegative()
            ? "the net was rounded down to a whole unit"
            : "the net was rounded up to a whole unit",
      });
    }
    netPay = rounded;
  }

  if (netPay.isNegative()) {
    warnings.push(
      "The deductions for this period come to more than the pay. The net is " +
        "negative, which has to be resolved before this run is approved."
    );
  }

  return {
    userId: employee.userId,
    profileId: employee.profileId,
    employeeNumber: employee.employeeNumber || "",
    employeeName: employee.name || "",
    jobTitle: employee.jobTitle || "",
    branchName: employee.branchName || "",
    departmentName: employee.departmentName || "",
    hireDate: employee.hireDate ?? null,
    terminationDate: employee.terminationDate ?? null,

    revisionId: revision.revisionId ?? null,
    revisionEffectiveFrom: revision.effectiveFrom ?? null,
    structureCode: revision.structureCode || "",
    structureName: revision.structureName || "",

    workDays,
    hoursPerDay: hoursPerDay.toString(),

    attendance: {
      calendarDays: attendance.calendarDays,
      scheduledDays: attendance.scheduledDays,
      weekendDays: attendance.weekendDays,
      holidayDays: attendance.holidayDays,
      employedDays: attendance.employedDays,
      paidLeaveDays: attendance.paidLeaveDays,
      unpaidLeaveDays: attendance.unpaidLeaveDays,
      absentDays: attendance.absentDays,
      payableDays: attendance.payableDays,
      prorationBasis: attendance.prorationBasis,
      prorationDivisor: attendance.prorationDivisor,
      isFullPeriod: attendance.isFullPeriod,
    },

    lines,
    leaveTaken: leave.taken,
    overtimeTaken,
    recoveries: recovery.planned,

    grossEarnings: _money(grossEarnings, precision, rounding).toString(),
    totalDeductions: _money(totalDeductions, precision, rounding).toString(),
    employerContributions: _money(
      employerContributions,
      precision,
      rounding
    ).toString(),
    taxableGross: _money(taxableGross, precision, rounding).toString(),
    taxAmount: _money(tax.amount, precision, rounding).toString(),
    overtimeAmount: _money(overtimeAmount, precision, rounding).toString(),
    absenceDeduction: _money(absenceDeduction, precision, rounding).toString(),
    unpaidLeaveDeduction: _money(
      unpaidLeaveDeduction,
      precision,
      rounding
    ).toString(),
    loanRecovery: _money(loanRecovery, precision, rounding).toString(),
    roundingAdjustment: _money(
      roundingAdjustment,
      precision,
      rounding
    ).toString(),
    netPay: _money(netPay, precision, rounding).toString(),

    hourlyRate: hourlyRate.toString(),
    dailyRate: dailyRate.toString(),

    payoutMethod: employee.payoutMethod || "bank",
    payoutBankName: employee.payoutBankName || "",
    payoutAccountTail: employee.payoutAccountTail || "",

    warnings,
  };
};

module.exports = {
  employmentWindow,
  classifyLeave,
  describeAttendance,
  valueComponents,
  computeTax,
  planRecoveries,
  computePayslip,
  RATE_SCALE,
};
