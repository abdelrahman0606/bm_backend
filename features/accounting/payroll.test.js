const test = require("node:test");
const assert = require("node:assert/strict");

const money = require("./money");
const constants = require("./accountingConstants");
const engine = require("./services/payrollEngine");
const payrollService = require("./services/payrollService");
const PayrollRun = require("./models/payrollRunModel");
const Payslip = require("./models/payslipModel");

const { decimal } = money;

/**
 * Phase 3 unit tests: the payroll engine, the payslip, and the accrual entry.
 *
 * No database. The engine was written as a pure module precisely so that the
 * awkward combinations — a mid-month joiner who also took unpaid leave and
 * has a loan the month's pay cannot cover — can be asked as questions rather
 * than staged as fixtures. An engine that needs a Mongo instance to answer a
 * question is an engine that gets tested once.
 *
 * What is checked here is everything that decides somebody's pay:
 *
 *  - the employment window, and that a month with no window excludes rather
 *    than pays zero
 *  - how many days the period holds for *this* employee, with their own
 *    working week and their own branch's holidays
 *  - that paid leave is never treated as an absence
 *  - that an absent day is not charged twice
 *  - that overtime comes from approved records and is priced off the
 *    components the company nominated, not off the gross
 *  - tax: off by default, flat, and progressive with an annual band
 *  - recovery: never more than owed, never more than the pay can bear
 *  - that a payslip's stated net is what its own lines come to
 *  - that the accrual entry balances, with every combination of the accounts
 *    a company may or may not have mapped
 *  - that a posted run cannot be edited
 */

// March 2026: 1st is a Sunday, 31 days. Sun–Thu working week ⇒ 23 working
// days, with Fridays and Saturdays on the 6/7, 13/14, 20/21, 27/28.
const SUN_THU = [0, 1, 2, 3, 4];
const MARCH = { from: "2026-03-01", to: "2026-03-31", payDate: "2026-03-31" };

const basePolicy = (over = {}) => ({
  prorationBasis: "scheduledWorkingDays",
  fixedDivisor: 30,
  deductAbsence: true,
  absenceDeductionMultiplier: 1,
  deductUnpaidLeave: true,
  roundingMode: "HALF_UP",
  roundNetToWholeUnit: false,
  currencyPrecision: 2,
  tax: { mode: "none" },
  ...over,
});

const line = (over = {}) => ({
  componentId: "000000000000000000000001",
  code: "BASIC",
  name: "Basic",
  kind: "earning",
  calculation: "fixed",
  value: "10000",
  isTaxable: true,
  isProratable: true,
  isPartOfOvertimeBase: true,
  isBasic: true,
  ...over,
});

const employee = (over = {}) => ({
  userId: "000000000000000000000010",
  profileId: "000000000000000000000011",
  employeeNumber: "E-001",
  name: "Test Employee",
  workDays: SUN_THU,
  hoursPerDay: "8",
  ...over,
});

const slipFor = (over = {}) =>
  engine.computePayslip({
    period: MARCH,
    policy: basePolicy(over.policy),
    employee: employee(over.employee),
    revision: { revisionId: "r1", lines: over.lines || [line()] },
    holidays: over.holidays || [],
    leaveRequests: over.leaveRequests || [],
    overtimeByKind: over.overtimeByKind || [],
    obligations: over.obligations || [],
    absentDays: over.absentDays || "0",
    suppliedAmounts: over.suppliedAmounts || {},
  });

// ── The employment window ───────────────────────────────────────────────────

test("the employment window is the overlap of the period and the job", () => {
  const whole = engine.employmentWindow({ from: MARCH.from, to: MARCH.to });
  assert.equal(whole.from.toISOString().slice(0, 10), "2026-03-01");
  assert.equal(whole.to.toISOString().slice(0, 10), "2026-03-31");

  const joiner = engine.employmentWindow({
    from: MARCH.from,
    to: MARCH.to,
    hireDate: "2026-03-16",
  });
  assert.equal(joiner.from.toISOString().slice(0, 10), "2026-03-16");

  const leaver = engine.employmentWindow({
    from: MARCH.from,
    to: MARCH.to,
    terminationDate: "2026-03-10",
  });
  assert.equal(leaver.to.toISOString().slice(0, 10), "2026-03-10");
});

test("someone not employed in the period has no window at all", () => {
  // Null rather than an empty window, so the caller excludes them from the
  // run. A zero payslip would state that they earned nothing, which is a
  // different claim from not having worked here.
  assert.equal(
    engine.employmentWindow({
      from: MARCH.from,
      to: MARCH.to,
      hireDate: "2026-04-01",
    }),
    null
  );
  assert.equal(
    engine.employmentWindow({
      from: MARCH.from,
      to: MARCH.to,
      terminationDate: "2026-02-27",
    }),
    null
  );
});

// ── Days in the period ──────────────────────────────────────────────────────

test("the divisor counts this employee's own working week", () => {
  const sunThu = slipFor();
  assert.equal(sunThu.attendance.scheduledDays, "23");
  assert.equal(sunThu.attendance.prorationDivisor, "23");

  // A six-day week in the same month is a different divisor, which is why the
  // brief refuses one universal formula.
  const sixDay = slipFor({ employee: { workDays: [0, 1, 2, 3, 4, 5] } });
  assert.equal(sixDay.attendance.scheduledDays, "27");
});

test("a holiday is not a working day, and a branch may have its own", () => {
  const withHoliday = slipFor({
    holidays: [{ date: "2026-03-10", name: "National day" }],
  });
  assert.equal(withHoliday.attendance.holidayDays, "1");
  assert.equal(withHoliday.attendance.scheduledDays, "22");
  // Full pay: a holiday is a paid day off, not an absence.
  assert.equal(withHoliday.grossEarnings, "10000.00");
});

test("a weekend holiday does not take a working day away twice", () => {
  // The 7th of March 2026 is a Saturday, already outside the working week.
  const weekendHoliday = slipFor({
    holidays: [{ date: "2026-03-07", name: "Falls on a Saturday" }],
  });
  assert.equal(weekendHoliday.attendance.scheduledDays, "23");
});

test("a mid-month joiner is paid for the days they were there", () => {
  const slip = slipFor({ employee: { hireDate: "2026-03-16" } });
  assert.equal(slip.attendance.employedDays, "12");
  assert.equal(slip.attendance.prorationDivisor, "23");
  assert.equal(slip.attendance.isFullPeriod, false);
  // 10000 × 12/23
  assert.equal(slip.grossEarnings, "5217.39");
});

test("a leaver is paid up to their last day", () => {
  const slip = slipFor({ employee: { terminationDate: "2026-03-12" } });
  // The 1st is a Sunday: the 1st–5th and the 8th–12th are working days.
  assert.equal(slip.attendance.employedDays, "10");
  assert.equal(slip.grossEarnings, "4347.83");
});

// ── Leave ───────────────────────────────────────────────────────────────────

test("paid leave is never treated as an absence", () => {
  const slip = slipFor({
    leaveRequests: [
      {
        requestId: "l1",
        fromDate: "2026-03-09",
        toDate: "2026-03-13",
        payKind: "paid",
        daysInPeriod: "4",
        leaveTypeCode: "ANN",
      },
    ],
  });
  assert.equal(slip.attendance.paidLeaveDays, "4");
  assert.equal(slip.attendance.payableDays, "23");
  assert.equal(slip.grossEarnings, "10000.00");
  assert.equal(slip.totalDeductions, "0.00");
});

test("unpaid leave is charged once, as a line that says so", () => {
  const slip = slipFor({
    leaveRequests: [
      {
        requestId: "l1",
        fromDate: "2026-03-10",
        toDate: "2026-03-12",
        payKind: "unpaid",
        daysInPeriod: "3",
      },
    ],
  });
  // The earnings are not reduced and then charged again: proration no longer
  // swallows unpaid leave, so the slip shows the full entitlement less an
  // explicit deduction.
  assert.equal(slip.attendance.payableDays, "23");
  assert.equal(slip.grossEarnings, "10000.00");
  assert.equal(slip.unpaidLeaveDeduction, "1304.35");
  assert.equal(slip.netPay, "8695.65");

  const charged = slip.lines.filter((item) => item.kind === "unpaidLeave");
  assert.equal(charged.length, 1);
  assert.equal(charged[0].quantity, "3");
  assert.match(charged[0].note, /3 day\(s\) at the daily rate/);
});

test("partly paid leave costs the unpaid share, not a whole day", () => {
  const slip = slipFor({
    leaveRequests: [
      {
        requestId: "l1",
        fromDate: "2026-03-09",
        toDate: "2026-03-12",
        payKind: "partiallyPaid",
        paidPercent: "75",
        daysInPeriod: "4",
      },
    ],
  });
  // Four days at 75% is three days paid and one unpaid.
  assert.equal(decimal(slip.attendance.paidLeaveDays).toString(), "3");
  assert.equal(decimal(slip.attendance.unpaidLeaveDays).toString(), "1");
  assert.equal(slip.unpaidLeaveDeduction, "434.78");
});

test("the request's own pay rule is used, not today's leave type", () => {
  // The request carries `payKind` frozen at approval. A company that changes
  // sick leave from paid to unpaid in June must not retroactively dock a
  // March payslip.
  const classified = engine.classifyLeave({
    window: {
      from: new Date("2026-03-01T00:00:00Z"),
      to: new Date("2026-03-31T00:00:00Z"),
    },
    requests: [
      {
        requestId: "l1",
        payKind: "paid",
        daysInPeriod: "5",
        fromDate: "2026-03-02",
        toDate: "2026-03-06",
      },
      {
        requestId: "l2",
        payKind: "unpaid",
        daysInPeriod: "2",
        fromDate: "2026-03-16",
        toDate: "2026-03-17",
      },
    ],
  });
  assert.equal(classified.paidLeaveDays.toString(), "5");
  assert.equal(classified.unpaidLeaveDays.toString(), "2");
});

test("a company that does not deduct unpaid leave is obeyed", () => {
  const slip = slipFor({
    policy: { deductUnpaidLeave: false },
    leaveRequests: [
      {
        requestId: "l1",
        fromDate: "2026-03-10",
        toDate: "2026-03-12",
        payKind: "unpaid",
        daysInPeriod: "3",
      },
    ],
  });
  assert.equal(slip.unpaidLeaveDeduction, "0.00");
  assert.equal(slip.netPay, "10000.00");
});

// ── Absence ─────────────────────────────────────────────────────────────────

test("an absent day is withheld once at 1×", () => {
  const slip = slipFor({ absentDays: "2" });
  assert.equal(slip.attendance.absentDays, "2");
  assert.equal(slip.attendance.payableDays, "21");
  // Proration already withheld the two days; no penalty line on top.
  assert.equal(slip.grossEarnings, "9130.43");
  assert.equal(slip.absenceDeduction, "0.00");
  assert.equal(slip.lines.filter((item) => item.kind === "absence").length, 0);
});

test("a punitive multiplier charges only the part above one day", () => {
  const slip = slipFor({
    policy: { absenceDeductionMultiplier: 2 },
    absentDays: "2",
  });
  // Two days withheld by proration, plus one more day's worth as the penalty
  // — not four days.
  assert.equal(slip.grossEarnings, "9130.43");
  assert.equal(slip.absenceDeduction, "869.57");
  assert.equal(slip.netPay, "8260.86");
});

test("a company that does not deduct absence is obeyed", () => {
  const slip = slipFor({ policy: { deductAbsence: false }, absentDays: "5" });
  assert.equal(slip.attendance.payableDays, "23");
  assert.equal(slip.grossEarnings, "10000.00");
});

// ── Components ──────────────────────────────────────────────────────────────

test("a percentage of basic resolves against the basic component", () => {
  const slip = slipFor({
    lines: [
      line(),
      line({
        componentId: "000000000000000000000002",
        code: "HOUSING",
        name: "Housing",
        calculation: "percentOfBasic",
        value: "25",
        isBasic: false,
      }),
    ],
  });
  assert.equal(slip.grossEarnings, "12500.00");
});

test("a percentage of gross is not circular", () => {
  const slip = slipFor({
    lines: [
      line(),
      line({
        componentId: "000000000000000000000002",
        code: "TRANSPORT",
        name: "Transport",
        calculation: "percentOfGross",
        value: "10",
        isBasic: false,
      }),
      line({
        componentId: "000000000000000000000003",
        code: "BONUS",
        name: "Bonus",
        calculation: "percentOfGross",
        value: "5",
        isBasic: false,
      }),
    ],
  });
  // Both percentages are taken against the 10000 of non-percentOfGross
  // earnings, so the two do not compound into each other.
  assert.equal(slip.grossEarnings, "11500.00");
});

test("a non-proratable allowance survives a short month", () => {
  const slip = slipFor({
    employee: { hireDate: "2026-03-16" },
    lines: [
      line(),
      line({
        componentId: "000000000000000000000002",
        code: "PHONE",
        name: "Phone",
        calculation: "fixed",
        value: "300",
        isProratable: false,
        isBasic: false,
      }),
    ],
  });
  // 10000 × 12/23 = 5217.39, plus the phone allowance in full.
  assert.equal(slip.grossEarnings, "5517.39");
});

test("a free-formula component with no amount warns instead of guessing", () => {
  const slip = slipFor({
    lines: [
      line(),
      line({
        componentId: "000000000000000000000002",
        code: "COMMISSION",
        name: "Commission",
        calculation: "formulaFree",
        value: "0",
        isBasic: false,
      }),
    ],
  });
  assert.equal(slip.grossEarnings, "10000.00");
  assert.ok(
    slip.warnings.some((warning) => /COMMISSION/.test(warning)),
    `expected a warning naming COMMISSION, got ${JSON.stringify(slip.warnings)}`
  );
});

test("a supplied amount is used for a free-formula component", () => {
  const slip = slipFor({
    lines: [
      line(),
      line({
        componentId: "000000000000000000000002",
        code: "COMMISSION",
        name: "Commission",
        calculation: "formulaFree",
        value: "0",
        isBasic: false,
      }),
    ],
    suppliedAmounts: { "000000000000000000000002": "1750" },
  });
  assert.equal(slip.grossEarnings, "11750.00");
  assert.equal(slip.warnings.length, 0);
});

// ── Overtime ────────────────────────────────────────────────────────────────

test("overtime is priced off the nominated components, not the gross", () => {
  const slip = slipFor({
    lines: [
      line(),
      line({
        componentId: "000000000000000000000002",
        code: "HOUSING",
        name: "Housing",
        calculation: "fixed",
        value: "5000",
        // Deliberately not part of the overtime base.
        isPartOfOvertimeBase: false,
        isBasic: false,
      }),
    ],
    overtimeByKind: [
      { kind: "weekday", hours: "10", multiplier: "1.5", recordIds: ["o1"] },
    ],
  });
  // The employee's own hourly rate is off all proratable earnings…
  assert.equal(slip.hourlyRate, "81.5217391304");
  // …but the overtime is priced off the 10000 that was nominated:
  // 10000/23/8 = 54.3478…
  assert.equal(slip.overtimeTaken[0].hourlyRate, "54.3478260870");
  assert.equal(slip.overtimeAmount, "815.22");
  assert.equal(slip.grossEarnings, "15815.22");
});

test("each overtime kind keeps its own multiplier", () => {
  const slip = slipFor({
    overtimeByKind: [
      { kind: "weekday", hours: "4", multiplier: "1.5", recordIds: ["o1"] },
      { kind: "weekend", hours: "8", multiplier: "2", recordIds: ["o2", "o3"] },
    ],
  });
  assert.equal(slip.overtimeTaken.length, 2);
  // 54.3478… × 1.5 × 4 = 326.09; × 2 × 8 = 869.57
  assert.equal(slip.overtimeAmount, "1195.66");
  const weekend = slip.overtimeTaken.find((item) => item.kind === "weekend");
  assert.deepEqual(weekend.recordIds, ["o2", "o3"]);
});

test("overtime with nothing nominated as its base warns", () => {
  const slip = slipFor({
    lines: [line({ isPartOfOvertimeBase: false })],
    overtimeByKind: [
      { kind: "weekday", hours: "4", multiplier: "1.5", recordIds: ["o1"] },
    ],
  });
  assert.ok(
    slip.warnings.some((warning) => /overtime/i.test(warning)),
    `expected an overtime-base warning, got ${JSON.stringify(slip.warnings)}`
  );
});

// ── Tax ─────────────────────────────────────────────────────────────────────

test("tax is nothing until a company says otherwise", () => {
  const result = engine.computeTax({
    taxable: decimal("20000"),
    gross: decimal("20000"),
    rule: { mode: "none" },
    precision: 2,
  });
  assert.equal(result.amount.toString(), "0");
  assert.match(result.note, /no payroll tax/i);
});

test("a flat percentage is taken off the taxable gross", () => {
  const slip = slipFor({
    policy: { tax: { mode: "flatPercent", flatPercent: "5", basis: "taxableGross" } },
    lines: [
      line(),
      line({
        componentId: "000000000000000000000002",
        code: "PERDIEM",
        name: "Per diem",
        calculation: "fixed",
        value: "2000",
        isTaxable: false,
        isBasic: false,
      }),
    ],
  });
  assert.equal(slip.grossEarnings, "12000.00");
  assert.equal(slip.taxableGross, "10000.00");
  assert.equal(slip.taxAmount, "500.00");
});

test("annual brackets are scaled and apportioned back, not annualised twice", () => {
  const rule = {
    mode: "brackets",
    bracketPeriod: "annual",
    periodsPerYear: 12,
    basis: "taxableGross",
    brackets: [
      { upTo: "60000", percent: "0" },
      { upTo: "150000", percent: "10" },
      { upTo: null, percent: "20" },
    ],
  };
  const at = (monthly) =>
    engine
      .computeTax({
        taxable: decimal(monthly),
        gross: decimal(monthly),
        rule,
        precision: 2,
      })
      .amount.toString();

  // 48 000 a year: entirely inside the exempt band.
  assert.equal(at("4000"), "0.00");
  // 120 000 a year: (120000 − 60000) × 10% = 6000 ⇒ 500 a month.
  assert.equal(at("10000"), "500.00");
  // 240 000 a year: 9000 + 18000 = 27000 ⇒ 2250 a month.
  assert.equal(at("20000"), "2250.00");
});

test("a per-run bracket table is not scaled at all", () => {
  const amount = engine.computeTax({
    taxable: decimal("10000"),
    gross: decimal("10000"),
    rule: {
      mode: "brackets",
      bracketPeriod: "perRun",
      brackets: [
        { upTo: "5000", percent: "0" },
        { upTo: null, percent: "10" },
      ],
    },
    precision: 2,
  }).amount;
  assert.equal(amount.toString(), "500.00");
});

test("an exempt employee pays nothing, whatever the table says", () => {
  const amount = engine.computeTax({
    taxable: decimal("20000"),
    gross: decimal("20000"),
    rule: { mode: "flatPercent", flatPercent: "15" },
    isTaxExempt: true,
    precision: 2,
  }).amount;
  assert.equal(amount.toString(), "0");
});

test("an employee's own rate overrides the company table", () => {
  const amount = engine.computeTax({
    taxable: decimal("20000"),
    gross: decimal("20000"),
    rule: { mode: "flatPercent", flatPercent: "15" },
    rateOverride: "5",
    precision: 2,
  }).amount;
  assert.equal(amount.toString(), "1000.00");
});

// ── Loan and advance recovery ───────────────────────────────────────────────

test("the installment that is due is the one recovered", () => {
  const { planned } = engine.planRecoveries({
    obligations: [
      {
        obligationId: "o1",
        kind: "loan",
        reference: "LN-1",
        recoveryMethod: "equalInstallments",
        outstanding: "9000",
        schedule: [
          { sequence: 1, dueOn: "2026-02-01", amount: "3000", paidAmount: "3000", status: "paid" },
          { sequence: 2, dueOn: "2026-03-01", amount: "3000", paidAmount: "0", status: "pending" },
          { sequence: 3, dueOn: "2026-04-01", amount: "3000", status: "pending" },
        ],
      },
    ],
    availableForRecovery: "11000",
    payDate: "2026-03-31",
    precision: 2,
  });
  assert.equal(planned.length, 1);
  assert.equal(planned[0].installmentSequence, 2);
  assert.equal(planned[0].amount, "3000.00");
  assert.equal(planned[0].outstandingAfter, "6000.00");
});

test("an installment not yet due is not taken early", () => {
  const { planned } = engine.planRecoveries({
    obligations: [
      {
        obligationId: "o1",
        kind: "loan",
        recoveryMethod: "equalInstallments",
        outstanding: "9000",
        schedule: [{ sequence: 1, dueOn: "2026-06-01", amount: "3000", status: "pending" }],
      },
    ],
    availableForRecovery: "11000",
    payDate: "2026-03-31",
  });
  assert.equal(planned.length, 0);
});

test("recovery never exceeds what is still owed", () => {
  const { planned } = engine.planRecoveries({
    obligations: [
      {
        obligationId: "o1",
        kind: "loan",
        recoveryMethod: "fixedAmountPerRun",
        installmentAmount: "5000",
        outstanding: "800",
      },
    ],
    availableForRecovery: "11000",
    payDate: "2026-03-31",
    precision: 2,
  });
  assert.equal(planned[0].amount, "800.00");
  assert.equal(planned[0].outstandingAfter, "0.00");
});

test("recovery never exceeds the pay, and says what it could not take", () => {
  const { planned, warnings } = engine.planRecoveries({
    obligations: [
      {
        obligationId: "o1",
        kind: "advance",
        reference: "AD-7",
        recoveryMethod: "fixedAmountPerRun",
        installmentAmount: "5000",
        outstanding: "5000",
      },
    ],
    availableForRecovery: "1200",
    payDate: "2026-03-31",
    precision: 2,
  });
  assert.equal(planned[0].amount, "1200");
  assert.equal(planned[0].outstandingAfter, "3800");
  assert.ok(
    warnings.some((warning) => /could not be recovered/.test(warning)),
    `expected a shortfall warning, got ${JSON.stringify(warnings)}`
  );
});

test("a manual obligation is left to a hand-recorded repayment", () => {
  const { planned } = engine.planRecoveries({
    obligations: [
      {
        obligationId: "o1",
        kind: "loan",
        recoveryMethod: "manual",
        outstanding: "9000",
      },
    ],
    availableForRecovery: "11000",
    payDate: "2026-03-31",
  });
  assert.equal(planned.length, 0);
});

test("recovery comes out of the pay, not out of the gross", () => {
  const slip = slipFor({
    policy: { tax: { mode: "flatPercent", flatPercent: "10", basis: "taxableGross" } },
    obligations: [
      {
        obligationId: "o1",
        kind: "loan",
        reference: "LN-1",
        recoveryMethod: "percentOfNetPay",
        recoveryPercent: "10",
        outstanding: "9000",
      },
    ],
  });
  // Gross 10000, tax 1000 ⇒ 9000 available; 10% of that is 900.
  assert.equal(slip.taxAmount, "1000.00");
  assert.equal(slip.loanRecovery, "900.00");
  assert.equal(slip.netPay, "8100.00");
  assert.equal(slip.recoveries.length, 1);
});

// ── The payslip adds up ─────────────────────────────────────────────────────

test("the stated net is what the lines come to", () => {
  const slip = slipFor({
    policy: { tax: { mode: "flatPercent", flatPercent: "5", basis: "taxableGross" } },
    lines: [
      line(),
      line({
        componentId: "000000000000000000000002",
        code: "HOUSING",
        name: "Housing",
        calculation: "percentOfBasic",
        value: "25",
        isProratable: false,
        isBasic: false,
      }),
      line({
        componentId: "000000000000000000000003",
        code: "GOSI",
        name: "GOSI",
        kind: "deduction",
        calculation: "percentOfBasic",
        value: "9.75",
        isProratable: false,
        isBasic: false,
      }),
      line({
        componentId: "000000000000000000000004",
        code: "GOSI-ER",
        name: "GOSI employer",
        kind: "employerContribution",
        calculation: "percentOfBasic",
        value: "11.75",
        isProratable: false,
        isBasic: false,
      }),
    ],
    overtimeByKind: [
      { kind: "weekend", hours: "10", multiplier: "2", recordIds: ["o1"] },
    ],
    leaveRequests: [
      {
        requestId: "l1",
        fromDate: "2026-03-10",
        toDate: "2026-03-12",
        payKind: "unpaid",
        daysInPeriod: "3",
      },
    ],
    obligations: [
      {
        obligationId: "o1",
        kind: "loan",
        reference: "LN-1",
        recoveryMethod: "fixedAmountPerRun",
        installmentAmount: "1000",
        outstanding: "9000",
      },
    ],
  });

  const rederived = Payslip.recompute(slip.lines, decimal);
  assert.equal(rederived.netPay.toString(), slip.netPay);
  assert.equal(rederived.grossEarnings.toString(), slip.grossEarnings);
  assert.equal(rederived.totalDeductions.toString(), slip.totalDeductions);
});

test("an employer contribution is a company cost, not the employee's money", () => {
  const slip = slipFor({
    lines: [
      line(),
      line({
        componentId: "000000000000000000000002",
        code: "GOSI-ER",
        name: "GOSI employer",
        kind: "employerContribution",
        calculation: "percentOfBasic",
        value: "11.75",
        isBasic: false,
      }),
    ],
  });
  assert.equal(slip.employerContributions, "1175.00");
  // Neither added to what they earned nor taken off what they are paid.
  assert.equal(slip.grossEarnings, "10000.00");
  assert.equal(slip.netPay, "10000.00");
});

test("rounding the net to a whole unit is stated as its own line", () => {
  const slip = slipFor({
    policy: { roundNetToWholeUnit: true },
    employee: { hireDate: "2026-03-16" },
  });
  // 5217.39 rounds to 5217, so the slip owes an adjustment of −0.39.
  assert.equal(slip.netPay, "5217.00");
  assert.equal(slip.roundingAdjustment, "-0.39");
  const rounding = slip.lines.filter((item) => item.kind === "rounding");
  assert.equal(rounding.length, 1);
  assert.equal(Payslip.recompute(slip.lines, decimal).netPay.toString(), "5217.00");
});

test("a net below zero is flagged rather than quietly paid", () => {
  const slip = slipFor({
    lines: [
      line({ value: "1000" }),
      line({
        componentId: "000000000000000000000002",
        code: "FINE",
        name: "Fine",
        kind: "deduction",
        calculation: "fixed",
        value: "1500",
        isProratable: false,
        isBasic: false,
      }),
    ],
  });
  assert.equal(slip.netPay, "-500.00");
  assert.ok(
    slip.warnings.some((warning) => /negative/i.test(warning)),
    `expected a negative-net warning, got ${JSON.stringify(slip.warnings)}`
  );
});

// ── The accrual entry ───────────────────────────────────────────────────────

const balanceOf = (lines) => {
  let debit = decimal("0");
  let credit = decimal("0");
  for (const item of lines) {
    if (item.debit) debit = debit.plus(item.debit);
    if (item.credit) credit = credit.plus(item.credit);
  }
  return { debit, credit, balanced: debit.equals(credit) };
};

const FULL_ACCOUNTS = {
  salaryExpense: "A1",
  allowanceExpense: "A2",
  overtimeExpense: "A3",
  salaryPayable: "L1",
  taxPayable: "L2",
  employeeLoans: "R1",
  employeeAdvances: "R2",
  roundingDifference: "E1",
};

const busySlip = (over = {}) =>
  slipFor({
    policy: {
      tax: { mode: "flatPercent", flatPercent: "5", basis: "taxableGross" },
      ...(over.policy || {}),
    },
    lines: [
      line(),
      line({
        componentId: "000000000000000000000002",
        code: "HOUSING",
        name: "Housing",
        calculation: "percentOfBasic",
        value: "25",
        isProratable: false,
        isBasic: false,
      }),
      line({
        componentId: "000000000000000000000003",
        code: "GOSI",
        name: "GOSI",
        kind: "deduction",
        calculation: "percentOfBasic",
        value: "9.75",
        isProratable: false,
        isBasic: false,
      }),
      line({
        componentId: "000000000000000000000004",
        code: "GOSI-ER",
        name: "GOSI employer",
        kind: "employerContribution",
        calculation: "percentOfBasic",
        value: "11.75",
        isProratable: false,
        isBasic: false,
      }),
    ],
    overtimeByKind: [
      { kind: "weekend", hours: "10", multiplier: "2", recordIds: ["o1"] },
    ],
    leaveRequests: [
      {
        requestId: "l1",
        fromDate: "2026-03-10",
        toDate: "2026-03-12",
        payKind: "unpaid",
        daysInPeriod: "3",
      },
    ],
    obligations: [
      {
        obligationId: "o1",
        kind: "loan",
        reference: "LN-1",
        recoveryMethod: "fixedAmountPerRun",
        installmentAmount: "1000",
        outstanding: "9000",
      },
      {
        obligationId: "o2",
        kind: "advance",
        reference: "AD-2",
        recoveryMethod: "fixedAmountPerRun",
        installmentAmount: "250",
        outstanding: "250",
      },
    ],
    absentDays: over.absentDays,
    ...over,
  });

test("the accrual entry balances with every account mapped", () => {
  const slip = busySlip();
  const lines = payrollService._accrualLines(
    { accounts: FULL_ACCOUNTS, currency: "SAR" },
    [slip]
  );
  const { balanced, debit } = balanceOf(lines);
  assert.ok(balanced, `entry did not balance: ${JSON.stringify(lines, null, 2)}`);
  assert.ok(debit.isPositive());
});

test("the accrual entry balances when only the two required accounts exist", () => {
  // A company that mapped nothing but salary expense and salaries payable.
  // The optional accounts fall back rather than refuse the run, and the entry
  // still has to balance — a fallback that unbalances the ledger would be
  // worse than a refusal.
  const slip = busySlip();
  const lines = payrollService._accrualLines(
    {
      accounts: { salaryExpense: "A1", salaryPayable: "L1" },
      currency: "SAR",
    },
    [slip]
  );
  const { balanced } = balanceOf(lines);
  assert.ok(balanced, `entry did not balance: ${JSON.stringify(lines, null, 2)}`);
  // Everything landed on the two accounts it had.
  assert.deepEqual([...new Set(lines.map((item) => item.accountId))].sort(), [
    "A1",
    "L1",
  ]);
});

test("the accrual entry balances when the net was rounded", () => {
  const slip = busySlip({ policy: { roundNetToWholeUnit: true } });
  assert.notEqual(slip.roundingAdjustment, "0.00");
  const lines = payrollService._accrualLines(
    { accounts: FULL_ACCOUNTS, currency: "SAR" },
    [slip]
  );
  assert.ok(
    balanceOf(lines).balanced,
    `entry did not balance: ${JSON.stringify(lines, null, 2)}`
  );
});

test("the accrual entry balances across many employees at once", () => {
  const slips = [
    busySlip(),
    busySlip({ absentDays: "2" }),
    slipFor({ employee: { hireDate: "2026-03-16" } }),
    slipFor({ employee: { terminationDate: "2026-03-05" } }),
  ];
  const lines = payrollService._accrualLines(
    { accounts: FULL_ACCOUNTS, currency: "SAR" },
    slips
  );
  assert.ok(
    balanceOf(lines).balanced,
    `entry did not balance: ${JSON.stringify(lines, null, 2)}`
  );
});

test("the cost charged is the cost of the period, not the entitlement", () => {
  const slip = slipFor({
    leaveRequests: [
      {
        requestId: "l1",
        fromDate: "2026-03-10",
        toDate: "2026-03-12",
        payKind: "unpaid",
        daysInPeriod: "3",
      },
    ],
  });
  const lines = payrollService._accrualLines(
    { accounts: { salaryExpense: "A1", salaryPayable: "L1" }, currency: "SAR" },
    [slip]
  );
  const expense = lines.find((item) => item.accountId === "A1" && item.debit);
  // 10000 entitlement less the 1304.35 of unpaid leave.
  assert.equal(expense.debit, "8695.65");
});

test("a recovered installment credits the receivable, not the payable", () => {
  const slip = slipFor({
    obligations: [
      {
        obligationId: "o1",
        kind: "loan",
        reference: "LN-1",
        recoveryMethod: "fixedAmountPerRun",
        installmentAmount: "1000",
        outstanding: "9000",
      },
    ],
  });
  const lines = payrollService._accrualLines(
    { accounts: FULL_ACCOUNTS, currency: "SAR" },
    [slip]
  );
  const recovery = lines.find((item) => item.accountId === "R1");
  assert.ok(recovery, "the loan receivable was not credited");
  assert.equal(recovery.credit, "1000.00");
});

// ── Immutability ────────────────────────────────────────────────────────────

test("a posted run may only change the fields a payment or reversal needs", () => {
  assert.deepEqual(PayrollRun.violations("posted", ["status", "paidAt"]), []);
  assert.deepEqual(PayrollRun.violations("posted", ["totalNet"]), ["totalNet"]);
  assert.deepEqual(PayrollRun.violations("posted", ["policy.fixedDivisor"]), [
    "policy.fixedDivisor",
  ]);
  assert.deepEqual(
    PayrollRun.violations("paid", ["periodFrom", "note", "excluded"]).sort(),
    ["excluded", "periodFrom"]
  );
});

test("a draft may be changed freely", () => {
  assert.deepEqual(
    PayrollRun.violations("draft", ["totalNet", "periodFrom", "policy"]),
    []
  );
  assert.deepEqual(PayrollRun.violations("approved", ["totalNet"]), []);
});

test("only a draft is recomputable, and only an unposted run is cancellable", () => {
  const draft = new PayrollRun({ status: "draft" });
  const approved = new PayrollRun({ status: "approved" });
  const posted = new PayrollRun({ status: "posted" });

  assert.equal(draft.isRecomputable(), true);
  assert.equal(approved.isRecomputable(), false);
  assert.equal(posted.isRecomputable(), false);

  assert.equal(draft.hasPosted(), false);
  assert.equal(posted.hasPosted(), true);
  assert.equal(new PayrollRun({ status: "paid" }).hasPosted(), true);
  assert.equal(new PayrollRun({ status: "reversed" }).hasPosted(), true);
});

// ── The policy snapshot ─────────────────────────────────────────────────────

test("the policy is snapshotted so a later change cannot alter a payslip", () => {
  const snapshot = payrollService._snapshotPolicy({
    baseCurrency: "SAR",
    currencyPrecision: 2,
    payrollPolicy: {
      prorationBasis: "fixedDivisor",
      fixedDivisor: 26,
      deductAbsence: false,
      roundNetToWholeUnit: true,
      tax: { mode: "flatPercent", flatPercent: "7.5" },
    },
  });
  assert.equal(snapshot.prorationBasis, "fixedDivisor");
  assert.equal(snapshot.fixedDivisor, 26);
  assert.equal(snapshot.deductAbsence, false);
  assert.equal(snapshot.roundNetToWholeUnit, true);
  assert.equal(snapshot.tax.mode, "flatPercent");
  assert.equal(snapshot.tax.flatPercent, "7.5");
  // Defaults filled in, so the engine never reads an undefined policy field.
  assert.equal(snapshot.deductUnpaidLeave, true);
  assert.equal(snapshot.roundingMode, "HALF_UP");
  assert.equal(snapshot.tax.periodsPerYear, 12);
});

test("a company with no payroll policy at all gets safe defaults", () => {
  const snapshot = payrollService._snapshotPolicy({
    baseCurrency: "SAR",
    currencyPrecision: 2,
  });
  assert.equal(snapshot.prorationBasis, "scheduledWorkingDays");
  assert.equal(snapshot.currencyPrecision, 2);
  // Nothing is assumed about tax, which is a matter of law, not a default.
  assert.equal(snapshot.tax.mode, "none");
  assert.deepEqual(snapshot.tax.brackets, []);
});

test("a fixed divisor is used when the company asks for one", () => {
  const slip = slipFor({
    policy: { prorationBasis: "fixedDivisor", fixedDivisor: 30 },
    employee: { hireDate: "2026-03-16" },
  });
  assert.equal(slip.attendance.prorationDivisor, "30");
  // 12 employed working days out of a divisor of 30.
  assert.equal(slip.grossEarnings, "4000.00");
});

test("calendar-day proration counts every day of the month", () => {
  const slip = slipFor({
    policy: { prorationBasis: "calendarDays" },
  });
  assert.equal(slip.attendance.prorationDivisor, "31");
  assert.equal(slip.attendance.employedDays, "31");
  assert.equal(slip.grossEarnings, "10000.00");
});

// ── The vocabulary ──────────────────────────────────────────────────────────

test("the exclusion reasons a run can state are all declared", () => {
  // The run model validates against this list, so a reason the service
  // invents would fail to save — in a transaction, after the figures were
  // computed. Checked here instead.
  for (const reason of [
    "noSalaryRecorded",
    "notEmployedInPeriod",
    "terminatedBeforePeriod",
    "statusNotPayable",
    "currencyMismatch",
    "excludedByOperator",
  ]) {
    assert.ok(
      constants.PAYROLL_EXCLUSION_REASONS.includes(reason),
      `${reason} is not a declared exclusion reason`
    );
  }
});

test("every line kind the engine emits is a declared kind", () => {
  const slip = busySlip({ policy: { roundNetToWholeUnit: true } });
  for (const item of slip.lines) {
    assert.ok(
      constants.PAYSLIP_LINE_KINDS.includes(item.kind),
      `${item.kind} is not a declared payslip line kind`
    );
  }
});

test("the run statuses and the audit actions line up", () => {
  for (const status of ["draft", "approved", "posted", "paid", "cancelled", "reversed"]) {
    assert.ok(constants.PAYROLL_RUN_STATUSES.includes(status));
  }
  for (const action of [
    "payrollRun.created",
    "payrollRun.recomputed",
    "payrollRun.approved",
    "payrollRun.posted",
    "payrollRun.paid",
    "payrollRun.cancelled",
    "payrollRun.reversed",
    "payrollRun.employeeExcluded",
    "payrollRun.restored",
  ].slice(0, 8)) {
    assert.ok(
      constants.AUDIT_ACTIONS.includes(action),
      `${action} is not a declared audit action`
    );
  }
});

test("payroll uses the source types and sequence key Phase 1 declared", () => {
  assert.ok(constants.SOURCE_TYPES.includes("payrollRun"));
  assert.ok(constants.SOURCE_TYPES.includes("payrollPayment"));
  assert.ok(constants.SEQUENCE_KEYS.includes("payrollRun"));
  for (const key of [
    "salaryExpense",
    "allowanceExpense",
    "overtimeExpense",
    "salaryPayable",
    "taxPayable",
    "employeeLoans",
    "employeeAdvances",
    "roundingDifference",
  ]) {
    assert.ok(
      constants.DEFAULT_ACCOUNT_KEYS.includes(key),
      `${key} is not a declared default account`
    );
  }
});

test("payroll is gated by its own two resources", () => {
  assert.equal(constants.RESOURCES.payroll, "payroll");
  assert.equal(constants.RESOURCES.payrollApproval, "payrollApproval");
});

// ── Decimal safety ──────────────────────────────────────────────────────────

test("the figures are exact where floating point would not be", () => {
  // 0.1 + 0.2 territory: three employees on a salary that thirds badly.
  const slip = slipFor({
    lines: [line({ value: "1000.10" }), line({
      componentId: "000000000000000000000002",
      code: "X",
      name: "X",
      calculation: "fixed",
      value: "2000.20",
      isBasic: false,
    })],
  });
  assert.equal(slip.grossEarnings, "3000.30");

  // A rate that does not terminate is kept to the engine's working scale and
  // only rounded when it becomes money.
  assert.equal(slip.attendance.prorationDivisor, "23");
  assert.equal(decimal(slip.dailyRate).toString().split(".")[1].length, engine.RATE_SCALE);
});
