const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const mongoose = require("mongoose");

const money = require("./money");
const constants = require("./accountingConstants");
const workCalendar = require("./services/workCalendarService");
const overtimeService = require("./services/overtimeService");
const obligationService = require("./services/obligationService");
const salaryService = require("./services/salaryService");
const revisionGuard = require("./models/revisionGuard");
const Profile = require("./models/employeeFinancialProfileModel");
const Obligation = require("./models/employeeObligationModel");
const LeaveRequest = require("./models/leaveRequestModel");
const LeaveBalance = require("./models/leaveBalanceModel");
const Component = require("./models/salaryComponentModel");

const { decimal } = money;

/**
 * Phase 2 unit tests: employee finance, salaries, loans, leave and overtime.
 *
 * No database, like the Phase 1 suite. What is tested is where the money is
 * decided: how many days a period holds for one employee, what a leave type
 * makes of a weekend, what an overtime rule makes of a claim, how an
 * installment schedule adds back up to the loan, what a salary revision says
 * its gross is, and the rules that refuse a rewrite of history.
 *
 * The database paths — a leave approval moving a balance inside a
 * transaction, a disbursement posting through the journal — are integration
 * behaviour and are **not** claimed as covered here.
 */

// ── The working calendar, which payroll divides by ──────────────────────────

/** A Sunday-to-Thursday week, which is the common one in this product's market. */
const SUN_THU = [0, 1, 2, 3, 4];
/** A Monday-to-Friday week. */
const MON_FRI = [1, 2, 3, 4, 5];

test("a date is reduced to its UTC calendar day, so a period cannot drift", () => {
  const late = workCalendar.utcDay("2026-03-15T23:45:00+05:00");
  assert.equal(late.toISOString(), "2026-03-15T00:00:00.000Z");

  const early = workCalendar.utcDay("2026-03-15T00:30:00-06:00");
  assert.equal(early.toISOString(), "2026-03-15T00:00:00.000Z");
});

test("a range includes both ends", () => {
  const days = workCalendar.daysInRange("2026-03-01", "2026-03-07");
  assert.equal(days.length, 7);
  assert.equal(days[0].toISOString().slice(0, 10), "2026-03-01");
  assert.equal(days[6].toISOString().slice(0, 10), "2026-03-07");
});

test("a range that ends before it starts is refused, not silently empty", () => {
  assert.throws(
    () => workCalendar.daysInRange("2026-03-07", "2026-03-01"),
    /before its start/
  );
});

test("a day is classified by the employee's own week, not a global one", () => {
  // 2026-03-06 is a Friday.
  const forSunThu = workCalendar.classifyDay("2026-03-06", { workDays: SUN_THU });
  const forMonFri = workCalendar.classifyDay("2026-03-06", { workDays: MON_FRI });

  assert.equal(forSunThu.kind, "weekend");
  assert.equal(forMonFri.kind, "working");
});

test("a holiday on a day the employee does not work stays a weekend", () => {
  // A company holiday on Friday means nothing to somebody who never works
  // Fridays — counting it as a holiday would pay a premium for a day off.
  const holidays = [{ date: "2026-03-06", name: "Founding day" }];
  const info = workCalendar.classifyDay("2026-03-06", { workDays: SUN_THU, holidays });
  assert.equal(info.kind, "weekend");
});

test("describePeriod counts scheduled days, weekends, holidays and half days", () => {
  const holidays = [
    { date: "2026-03-03", name: "National day" },
    { date: "2026-03-05", name: "Half day", isHalfDay: true },
  ];
  const described = workCalendar.describePeriod({
    from: "2026-03-01",
    to: "2026-03-07",
    workDays: SUN_THU,
    holidays,
  });

  assert.equal(described.calendarDays, 7);
  // Sun 1, Mon 2, Wed 4 are whole working days; Thu 5 is half a day.
  assert.equal(described.scheduledDays, "3.5");
  assert.equal(described.weekendDays, 2);
  assert.equal(described.holidayDays, 2);
  assert.equal(described.halfHolidayDays, 1);
});

test("a leave type that does not count weekends does not charge for them", () => {
  // Thursday to Sunday, for a Sunday-Thursday worker: Thu and Sun are working.
  const days = workCalendar.countLeaveDays({
    from: "2026-03-05",
    to: "2026-03-08",
    workDays: SUN_THU,
    holidays: [],
  });
  assert.equal(days, "2");
});

test("a leave type that counts weekends charges for the whole period", () => {
  const days = workCalendar.countLeaveDays({
    from: "2026-03-05",
    to: "2026-03-08",
    workDays: SUN_THU,
    holidays: [],
    countsWeekends: true,
  });
  assert.equal(days, "4");
});

test("a holiday inside leave is free unless the type says otherwise", () => {
  const holidays = [{ date: "2026-03-04", name: "National day" }];

  const free = workCalendar.countLeaveDays({
    from: "2026-03-03",
    to: "2026-03-05",
    workDays: SUN_THU,
    holidays,
  });
  assert.equal(free, "2", "Tue and Thu are leave; the Wednesday holiday is not");

  const charged = workCalendar.countLeaveDays({
    from: "2026-03-03",
    to: "2026-03-05",
    workDays: SUN_THU,
    holidays,
    countsHolidays: true,
  });
  assert.equal(charged, "3");
});

test("a half day is half a day, and only ever one date", () => {
  const half = workCalendar.countLeaveDays({
    from: "2026-03-04",
    to: "2026-03-04",
    workDays: SUN_THU,
    isHalfDay: true,
  });
  assert.equal(half, "0.5");

  assert.throws(
    () =>
      workCalendar.countLeaveDays({
        from: "2026-03-04",
        to: "2026-03-05",
        workDays: SUN_THU,
        isHalfDay: true,
      }),
    /single date/
  );
});

test("a half day on a day the employee does not work consumes nothing", () => {
  const none = workCalendar.countLeaveDays({
    from: "2026-03-06",
    to: "2026-03-06",
    workDays: SUN_THU,
    isHalfDay: true,
  });
  assert.equal(none, "0");
});

test("all three proration bases give their own answer for the same month", () => {
  const holidays = [{ date: "2026-03-03", name: "National day" }];
  const period = { from: "2026-03-01", to: "2026-03-31", workDays: SUN_THU, holidays };

  assert.equal(
    workCalendar.prorationDivisor({ basis: "calendarDays", ...period }),
    "31"
  );
  // March 2026 holds 23 Sunday-Thursday days. A company holiday is not a day
  // the employee owes, so it comes out of the divisor.
  assert.equal(
    workCalendar.prorationDivisor({
      basis: "scheduledWorkingDays",
      from: "2026-03-01",
      to: "2026-03-31",
      workDays: SUN_THU,
    }),
    "23"
  );
  assert.equal(
    workCalendar.prorationDivisor({ basis: "scheduledWorkingDays", ...period }),
    "22"
  );
  assert.equal(
    workCalendar.prorationDivisor({ basis: "fixedDivisor", fixedDivisor: 26, ...period }),
    "26"
  );
});

test("a divisor of zero is refused rather than returned", () => {
  assert.throws(
    () =>
      workCalendar.prorationDivisor({
        basis: "fixedDivisor",
        fixedDivisor: 0,
        from: "2026-03-01",
        to: "2026-03-31",
      }),
    /greater than zero/
  );

  // An employee with no working days in the period: dividing by their
  // scheduled days would be dividing by nothing.
  assert.throws(
    () =>
      workCalendar.prorationDivisor({
        basis: "scheduledWorkingDays",
        from: "2026-03-06",
        to: "2026-03-07",
        workDays: SUN_THU,
      }),
    /no scheduled working days/
  );
});

// ── Overtime: what a rule makes of a claim ──────────────────────────────────

const rule = (over = {}) => ({
  minimumMinutes: 0,
  roundingMinutes: 0,
  maxHoursPerDay: "0",
  multiplier: "1.5",
  ...over,
});

test("a claim under the rule's minimum pays nothing", () => {
  assert.equal(overtimeService.payableHoursFor("0.25", rule({ minimumMinutes: 30 })), "0");
  // Exactly at the minimum is paid: the rule says "shorter than", not "up to".
  assert.equal(
    decimal(overtimeService.payableHoursFor("0.5", rule({ minimumMinutes: 30 }))).toString(),
    "0.5000"
  );
});

test("a claim is rounded up to the rule's unit, never down", () => {
  // 66 minutes with a 15-minute unit is 75 minutes, not 60: rounding a worked
  // half hour away would be the company helping itself to the time.
  assert.equal(overtimeService.payableHoursFor("1.1", rule({ roundingMinutes: 15 })), "1.2500");
  // Already on the unit: unchanged.
  assert.equal(overtimeService.payableHoursFor("1.25", rule({ roundingMinutes: 15 })), "1.2500");
});

test("the daily cap is applied last", () => {
  assert.equal(overtimeService.payableHoursFor("6", rule({ maxHoursPerDay: "4" })), "4");
});

test("a claim of nothing is nothing, and never negative", () => {
  assert.equal(overtimeService.payableHoursFor("0", rule()), "0");
  assert.equal(overtimeService.payableHoursFor("-3", rule()), "0");
});

test("with no minimum, no rounding and no cap, the claim is the claim", () => {
  assert.equal(overtimeService.payableHoursFor("2.75", rule()), "2.7500");
});

test("every overtime kind the vocabulary declares can carry a rule", () => {
  for (const kind of constants.OVERTIME_KINDS) {
    assert.equal(typeof kind, "string");
    assert.ok(kind.length > 0);
  }
  assert.deepEqual(
    [...constants.OVERTIME_KINDS].sort(),
    ["holiday", "night", "weekday", "weekend"]
  );
});

// ── Loans: the installment schedule has to add back up ──────────────────────

const scheduleTotal = (schedule) =>
  schedule.reduce((total, installment) => total.plus(decimal(installment.amount)), decimal("0"));

test("equal installments add back up to the total, with the remainder last", () => {
  const schedule = obligationService.buildSchedule({
    totalPayable: "1000.00",
    installmentCount: 3,
    recoveryMethod: "equalInstallments",
    startsOn: "2026-04-01",
    precision: 2,
  });

  assert.equal(schedule.length, 3, "three installments were asked for");
  assert.deepEqual(
    schedule.map((installment) => String(installment.amount)),
    ["333.33", "333.33", "333.34"]
  );
  assert.equal(scheduleTotal(schedule).toString(), "1000.00");
});

test("installments fall on the same day of successive months", () => {
  const schedule = obligationService.buildSchedule({
    totalPayable: "900.00",
    installmentCount: 3,
    recoveryMethod: "equalInstallments",
    startsOn: "2026-04-15",
    precision: 2,
  });

  assert.deepEqual(
    schedule.map((installment) => installment.dueOn.toISOString().slice(0, 10)),
    ["2026-04-15", "2026-05-15", "2026-06-15"]
  );
});

test("a fixed amount per run runs until the loan is exhausted", () => {
  const schedule = obligationService.buildSchedule({
    totalPayable: "1000.00",
    installmentCount: 1,
    installmentAmount: "300.00",
    recoveryMethod: "fixedAmountPerRun",
    startsOn: "2026-04-01",
    precision: 2,
  });

  assert.deepEqual(
    schedule.map((installment) => String(installment.amount)),
    ["300.00", "300.00", "300.00", "100.00"]
  );
  assert.equal(scheduleTotal(schedule).toString(), "1000.00");
});

test("a percentage of net pay is one open installment, because the amount is not known yet", () => {
  const schedule = obligationService.buildSchedule({
    totalPayable: "900.00",
    installmentCount: 6,
    recoveryMethod: "percentOfNetPay",
    startsOn: "2026-04-01",
    precision: 2,
  });

  assert.equal(schedule.length, 1);
  assert.equal(String(schedule[0].amount), "900.00");
});

test("a zero-decimal currency still produces a schedule that adds up", () => {
  const schedule = obligationService.buildSchedule({
    totalPayable: "1000",
    installmentCount: 3,
    recoveryMethod: "equalInstallments",
    startsOn: "2026-04-01",
    precision: 0,
  });

  assert.deepEqual(
    schedule.map((installment) => String(installment.amount)),
    ["333", "333", "334"]
  );
  assert.equal(scheduleTotal(schedule).toString(), "1000");
});

test("an obligation reports what is payable, principal plus stated interest", () => {
  const loan = new Obligation({
    companyId: new mongoose.Types.ObjectId(),
    kind: "loan",
    userId: new mongoose.Types.ObjectId(),
    profileId: new mongoose.Types.ObjectId(),
    currency: "EGP",
    requestedOn: new Date("2026-04-01"),
    principal: "12000.00",
    interestAmount: "600.00",
  });

  assert.equal(loan.totalPayable(), "12600.00");
  assert.equal(loan.isRecoverable(), false, "a draft has not been lent yet");

  loan.status = "disbursed";
  assert.equal(loan.isRecoverable(), true);

  loan.status = "settled";
  assert.equal(loan.isRecoverable(), false);
});

// ── Salaries ────────────────────────────────────────────────────────────────

test("the gross is the fixed earnings, and says so when it is not the whole story", () => {
  const fixed = salaryService._computeGross([
    { kind: "earning", calculation: "fixed", value: "5000.00" },
    { kind: "earning", calculation: "fixed", value: "1200.50" },
    { kind: "deduction", calculation: "fixed", value: "300.00" },
  ]);
  assert.equal(String(fixed.gross), "6200.50");
  assert.equal(fixed.grossIsComplete, true);

  const withPercentage = salaryService._computeGross([
    { kind: "earning", calculation: "fixed", value: "5000.00" },
    { kind: "earning", calculation: "percentOfBasic", value: "15" },
  ]);
  assert.equal(String(withPercentage.gross), "5000.00");
  assert.equal(
    withPercentage.grossIsComplete,
    false,
    "a percentage cannot be added up without a payroll run's inputs"
  );
});

test("a deduction never raises the gross", () => {
  const { gross } = salaryService._computeGross([
    { kind: "deduction", calculation: "fixed", value: "900.00" },
    { kind: "employerContribution", calculation: "fixed", value: "400.00" },
  ]);
  assert.equal(String(gross), "0");
});

test("a revision copies the component's name and flags, so history stays readable", async (t) => {
  const componentId = new mongoose.Types.ObjectId();
  t.mock.method(Component, "find", async () => [
    {
      _id: componentId,
      code: "BASIC",
      name: "Basic salary",
      kind: "earning",
      calculation: "fixed",
      isTaxable: true,
      isProratable: true,
      isPartOfOvertimeBase: true,
      isPartOfEndOfServiceBase: true,
      sortOrder: 10,
      defaultValue: null,
    },
  ]);

  const lines = await salaryService._buildRevisionLines("c1", {
    structure: {
      lines: [
        {
          componentId,
          value: mongoose.Types.Decimal128.fromString("7500.00"),
          calculation: null,
          sortOrder: 10,
        },
      ],
    },
  });

  assert.equal(lines.length, 1);
  assert.equal(lines[0].code, "BASIC");
  assert.equal(lines[0].name, "Basic salary");
  assert.equal(lines[0].kind, "earning");
  assert.equal(String(lines[0].value), "7500.00");
  assert.equal(lines[0].isTaxable, true);
  assert.equal(lines[0].isPartOfOvertimeBase, true);
});

test("a revision line whose calculation needs a value and has none is refused", async (t) => {
  const componentId = new mongoose.Types.ObjectId();
  t.mock.method(Component, "find", async () => [
    {
      _id: componentId,
      code: "HOUSING",
      name: "Housing allowance",
      kind: "earning",
      calculation: "fixed",
      isTaxable: false,
      isProratable: true,
      sortOrder: 20,
      defaultValue: null,
    },
  ]);

  await assert.rejects(
    salaryService._buildRevisionLines("c1", {
      structure: {
        lines: [{ componentId, value: null, calculation: null, sortOrder: 20 }],
      },
    }),
    /no value/
  );
});

test("a component that has vanished is refused rather than skipped", async (t) => {
  t.mock.method(Component, "find", async () => []);

  await assert.rejects(
    salaryService._buildRevisionLines("c1", {
      structure: {
        lines: [
          {
            componentId: new mongoose.Types.ObjectId(),
            value: mongoose.Types.Decimal128.fromString("100"),
            sortOrder: 1,
          },
        ],
      },
    }),
    /no longer exists/
  );
});

// ── History is history ──────────────────────────────────────────────────────

test("a new revision may be written in full", () => {
  assert.deepEqual(revisionGuard.violations(true, ["gross", "lines", "reason"]), []);
});

test("a saved revision may not be changed at all", () => {
  assert.deepEqual(revisionGuard.violations(false, ["gross"]), ["gross"]);
  assert.deepEqual(revisionGuard.violations(false, ["lines.0.value", "gross"]), [
    "lines.0.value",
    "gross",
  ]);
});

test("a touched timestamp is not a rewrite", () => {
  assert.deepEqual(revisionGuard.violations(false, ["updatedAt"]), []);
});

test("the refusal names what somebody tried to change", () => {
  assert.match(revisionGuard.message(["gross", "currency"]), /gross, currency/);
  assert.match(revisionGuard.message(["gross"]), /Record a new revision instead/);
});

// ── Models refuse what they cannot store honestly ───────────────────────────

test("an employee profile needs a hire date and a currency", () => {
  const profile = new Profile({
    companyId: new mongoose.Types.ObjectId(),
    userId: new mongoose.Types.ObjectId(),
  });
  const error = profile.validateSync();
  assert.ok(error, "a profile with no hire date or currency is not storable");
  assert.ok(error.errors.hireDate, "hireDate is required");
  assert.ok(error.errors.currency, "currency is required");
});

test("a working schedule rejects a day number that is not a day", () => {
  const profile = new Profile({
    companyId: new mongoose.Types.ObjectId(),
    userId: new mongoose.Types.ObjectId(),
    hireDate: new Date("2026-01-01"),
    currency: "EGP",
    workingSchedule: { workDays: [0, 1, 7] },
  });
  const error = profile.validateSync();
  assert.ok(error);
  assert.match(JSON.stringify(error.errors), /between 0 and 6/);
});

test("a working schedule rejects the same day twice", () => {
  const profile = new Profile({
    companyId: new mongoose.Types.ObjectId(),
    userId: new mongoose.Types.ObjectId(),
    hireDate: new Date("2026-01-01"),
    currency: "EGP",
    workingSchedule: { workDays: [1, 1, 2] },
  });
  assert.ok(profile.validateSync());
});

test("a profile says whether payroll may include it on a date", () => {
  const profile = new Profile({
    companyId: new mongoose.Types.ObjectId(),
    userId: new mongoose.Types.ObjectId(),
    hireDate: new Date("2026-03-01"),
    currency: "EGP",
  });

  assert.equal(profile.isPayableOn(new Date("2026-02-28")), false, "before the hire date");
  assert.equal(profile.isPayableOn(new Date("2026-03-31")), true);

  profile.terminationDate = new Date("2026-04-15");
  assert.equal(profile.isPayableOn(new Date("2026-04-30")), false, "after the leaving date");
  assert.equal(profile.isPayableOn(new Date("2026-04-10")), true);

  profile.terminationDate = null;
  profile.employmentStatus = "suspended";
  assert.equal(profile.isPayableOn(new Date("2026-03-31")), false, "suspended");
});

test("a leave balance is entitled plus carried plus adjustments, less taken and pending", () => {
  const balance = new LeaveBalance({
    companyId: new mongoose.Types.ObjectId(),
    userId: new mongoose.Types.ObjectId(),
    leaveTypeId: new mongoose.Types.ObjectId(),
    year: 2026,
    entitledDays: "21",
    carriedOverDays: "3.5",
    takenDays: "4",
    pendingDays: "2",
    adjustments: [{ on: new Date(), days: "-1.5", reason: "unpaid day" }],
  });

  assert.equal(decimal(balance.remainingDays()).toString(), "17.0");
});

test("a leave request knows whether it is still open", () => {
  const request = new LeaveRequest({
    companyId: new mongoose.Types.ObjectId(),
    userId: new mongoose.Types.ObjectId(),
    profileId: new mongoose.Types.ObjectId(),
    leaveTypeId: new mongoose.Types.ObjectId(),
    leaveTypeCode: "ANNUAL",
    leaveTypeName: "Annual leave",
    fromDate: new Date("2026-03-01"),
    toDate: new Date("2026-03-05"),
  });

  assert.equal(request.isOpen(), true, "pending by default");
  request.status = "approved";
  assert.equal(request.isOpen(), false);
  request.status = "draft";
  assert.equal(request.isOpen(), true);
});

// ── Vocabulary: nothing is audited under a name that is not declared ───────

test("every action the Phase 2 services audit is a declared one", () => {
  const dir = path.join(__dirname, "services");
  const files = [
    "orgService.js",
    "employeeFinanceService.js",
    "salaryService.js",
    "obligationService.js",
    "leaveService.js",
    "overtimeService.js",
  ];

  const used = new Set();
  for (const file of files) {
    const source = fs.readFileSync(path.join(dir, file), "utf8");
    for (const match of source.matchAll(/action:\s*"([a-zA-Z.]+)"/g)) {
      used.add(match[1]);
    }
    // The conditional form: `action: x ? "a" : "b"`.
    for (const match of source.matchAll(/\?\s*"([a-zA-Z]+\.[a-zA-Z]+)"\s*:\s*"([a-zA-Z]+\.[a-zA-Z]+)"/g)) {
      used.add(match[1]);
      used.add(match[2]);
    }
  }

  assert.ok(used.size >= 20, `only found ${used.size} audited actions`);
  for (const action of used) {
    assert.ok(
      constants.AUDIT_ACTIONS.includes(action),
      `${action} is audited but not declared in AUDIT_ACTIONS`
    );
  }
});

test("the Phase 2 permission resources exist on both sides", () => {
  const { RESOURCE_TYPES } = require("../../core/access/permissionModel");
  for (const resource of ["orgUnit", "employeeFinance", "employeeTime", "employeeTimeApproval"]) {
    assert.ok(
      Object.values(constants.RESOURCES).includes(resource),
      `${resource} is missing from accountingConstants`
    );
    assert.ok(
      RESOURCE_TYPES.includes(resource),
      `${resource} is missing from core/access/permissionModel.js, so a grant naming it is dropped`
    );
  }
});

test("every Phase 2 route is gated, and its resource is a real one", () => {
  const source = fs.readFileSync(path.join(__dirname, "accountingRoute.js"), "utf8");
  const phase2 = source.slice(source.indexOf("// Phase 2: org records"));

  const blocks = [...phase2.matchAll(/router\.(get|post|patch|delete)\(([\s\S]*?)\n\);/g)];
  const declared = [...phase2.matchAll(/router\.(get|post|patch|delete)\(/g)];

  assert.equal(blocks.length, declared.length, "a route was not parsed, so it was not checked");
  assert.ok(blocks.length >= 40, `only found ${blocks.length} Phase 2 routes`);

  for (const [, verb, bodyText] of blocks) {
    const routePath = (bodyText.match(/"([^"]*)"/) || [, "?"])[1];
    const gate = bodyText.match(/gate\(\s*RESOURCES\.([A-Za-z]+)\s*,\s*"(view|create|update|delete|fullAccess)"/);
    assert.ok(gate, `${verb.toUpperCase()} ${routePath} has no gate(resource, action)`);
    assert.ok(
      Object.prototype.hasOwnProperty.call(constants.RESOURCES, gate[1]),
      `${verb.toUpperCase()} ${routePath} gates on RESOURCES.${gate[1]}, which does not exist`
    );
  }
});
