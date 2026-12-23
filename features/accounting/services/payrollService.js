const mongoose = require("mongoose");

const ApiError = require("../../../utils/apiError");
const { decimal, sum } = require("../money");
const { PAYROLL_EXCLUSION_REASONS } = require("../accountingConstants");

const PayrollRun = require("../models/payrollRunModel");
const Payslip = require("../models/payslipModel");
const Profile = require("../models/employeeFinancialProfileModel");
const Obligation = require("../models/employeeObligationModel");
const LeaveRequest = require("../models/leaveRequestModel");
const OvertimeRecord = require("../models/overtimeRecordModel");
const Branch = require("../models/branchModel");
const Department = require("../models/departmentModel");
const Account = require("../models/chartOfAccountModel");

const settingsService = require("./settingsService");
const sequenceService = require("./sequenceService");
const journalService = require("./journalService");
const salaryService = require("./salaryService");
const leaveService = require("./leaveService");
const overtimeService = require("./overtimeService");
const orgService = require("./orgService");
const workCalendar = require("./workCalendarService");
const engine = require("./payrollEngine");
const audit = require("./accountingAuditService");
const { withTransaction } = require("./withTransaction");

/**
 * Payroll runs: gathering the facts, calling the engine, and posting.
 *
 * The division of labour is deliberate. `payrollEngine` decides every figure
 * and touches nothing; this service does all the reading and writing and
 * decides no figure. That is why the engine can be tested exhaustively
 * without a database, and why this file has no arithmetic in it beyond
 * adding up the slips the engine returned.
 *
 * ## The life of a run
 *
 * ```
 *   draft ──recompute──► draft          (freely, nothing depends on it)
 *     │
 *     ├──cancel──► cancelled
 *     └──approve─► approved ──post──► posted ──pay──► paid
 *                     │                  │
 *                     └──cancel──►       └──reverse──► reversed
 *                        cancelled
 * ```
 *
 * `posted` is the one-way door. From there the ledger answers for the run,
 * so a mistake is corrected by reversing the entry and running the period
 * again — never by editing. That is the same rule the journal itself keeps,
 * and payroll gets no exemption from it.
 */

const _objectId = (value) => {
  if (!value) return null;
  const text = String(value);
  return mongoose.Types.ObjectId.isValid(text)
    ? new mongoose.Types.ObjectId(text)
    : null;
};

const _trimmed = (value) =>
  typeof value === "string" ? value.trim() : value === undefined || value === null ? "" : String(value);

const _day = (value, label) => {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new ApiError(`${label} is not a valid date`, 400);
  }
  return workCalendar.utcDay(date);
};

const _precisionOf = (settings) => {
  const precision = Number(settings.currencyPrecision);
  return Number.isFinite(precision) && precision >= 0 ? precision : 2;
};

/**
 * The policy snapshot a run is computed under.
 *
 * Read once and copied onto the run, so a recompute of the same draft uses
 * the same policy it was created with — and a posted run keeps explaining
 * itself after the company changes its mind in July.
 */
const _snapshotPolicy = (settings) => {
  const policy = settings.payrollPolicy || {};
  const tax = policy.tax || {};

  return {
    prorationBasis: policy.prorationBasis || "scheduledWorkingDays",
    fixedDivisor: Number(policy.fixedDivisor) || 30,
    deductAbsence: policy.deductAbsence !== false,
    absenceDeductionMultiplier:
      Number(policy.absenceDeductionMultiplier) >= 0
        ? Number(policy.absenceDeductionMultiplier)
        : 1,
    deductUnpaidLeave: policy.deductUnpaidLeave !== false,
    roundingMode: policy.roundingMode || "HALF_UP",
    roundNetToWholeUnit: Boolean(policy.roundNetToWholeUnit),
    currencyPrecision: _precisionOf(settings),
    baseCurrency: settings.baseCurrency,
    tax: {
      mode: tax.mode || "none",
      flatPercent: tax.flatPercent ? String(tax.flatPercent) : "0",
      brackets: (tax.brackets || []).map((bracket) => ({
        upTo: bracket.upTo === null || bracket.upTo === undefined ? null : String(bracket.upTo),
        percent: String(bracket.percent ?? "0"),
      })),
      bracketPeriod: tax.bracketPeriod || "annual",
      periodsPerYear: Number(tax.periodsPerYear) || 12,
      basis: tax.basis || "taxableGross",
    },
  };
};

/** The accounts a run will post to, resolved and checked up front. */
const _resolveAccounts = async (companyId, settings) => {
  const defaults = settings.defaultAccounts || {};
  const wanted = [
    "salaryExpense",
    "allowanceExpense",
    "overtimeExpense",
    "salaryPayable",
    "taxPayable",
    "employeeLoans",
    "employeeAdvances",
    "roundingDifference",
  ];

  const map = {};
  for (const key of wanted) {
    map[key] = _objectId(defaults[key]);
  }

  // Only two are indispensable: something to charge the cost to, and
  // something to owe the employee from. The rest fall back to those, and
  // the run says which fallback it used rather than refusing a company that
  // has not mapped every nicety.
  if (!map.salaryExpense) {
    throw new ApiError(
      "No account is configured for salary expense. Set it in Accounting settings before running payroll.",
      409
    );
  }
  if (!map.salaryPayable) {
    throw new ApiError(
      "No account is configured for salaries payable. Set it in Accounting settings before running payroll.",
      409
    );
  }

  // Rounding the net creates a real difference that has to land somewhere.
  // Without an account for it the accrual entry would not balance, and an
  // unbalanced entry is refused by the journal — better to say so here, in
  // words that name the setting, than to fail at posting time.
  if (
    (settings.payrollPolicy || {}).roundNetToWholeUnit &&
    !map.roundingDifference
  ) {
    throw new ApiError(
      "This company rounds net pay to a whole unit, so an account is needed for the rounding difference. Set it in Accounting settings, or turn the rounding off.",
      409
    );
  }

  const ids = Object.values(map).filter(Boolean);
  const found = await Account.find({ companyId, _id: { $in: ids } });
  const byId = new Map(found.map((account) => [String(account._id), account]));

  for (const [key, id] of Object.entries(map)) {
    if (!id) continue;
    const account = byId.get(String(id));
    if (!account) {
      throw new ApiError(
        `The account configured for ${key} no longer exists. Check Accounting settings.`,
        409
      );
    }
    if (!account.isPostable) {
      throw new ApiError(
        `The account configured for ${key} (${account.code}) is a heading and cannot be posted to. Point it at a postable account.`,
        409
      );
    }
  }

  return map;
};

/**
 * The days of one leave request that fall inside the period.
 *
 * Counted with the leave type's own rules, which is why the type is loaded
 * rather than assumed: a type that does not count weekends turns a
 * Thursday-to-Sunday request into two days, and payroll must charge the same
 * number the approval was granted for.
 */
const _leaveDaysInPeriod = async ({
  companyId,
  request,
  from,
  to,
  workDays,
  holidays,
  typeCache,
}) => {
  const key = String(request.leaveTypeId);
  if (!typeCache.has(key)) {
    const type = await leaveService.getType(companyId, request.leaveTypeId).catch(() => null);
    typeCache.set(key, type);
  }
  const type = typeCache.get(key);

  const overlapFrom =
    request.fromDate.getTime() > from.getTime() ? request.fromDate : from;
  const overlapTo = request.toDate.getTime() < to.getTime() ? request.toDate : to;
  if (overlapFrom.getTime() > overlapTo.getTime()) return "0";

  // A half day is only ever a single-day request, so a clipped range can
  // never be half of something.
  const isHalfDay =
    Boolean(request.isHalfDay) &&
    overlapFrom.getTime() === request.fromDate.getTime() &&
    overlapTo.getTime() === request.toDate.getTime();

  return workCalendar.countLeaveDays({
    from: overlapFrom,
    to: overlapTo,
    workDays,
    holidays,
    countsWeekends: type ? type.countsWeekends : false,
    countsHolidays: type ? type.countsHolidays : false,
    isHalfDay,
  });
};

/** Everything the engine needs about one employee, read in one go. */
const _gatherEmployee = async ({
  companyId,
  profile,
  from,
  to,
  payDate,
  holidaysFor,
  names,
  typeCache,
  absentDays,
  suppliedAmounts,
}) => {
  const revision = await salaryService.revisionOn(companyId, profile.userId, to);
  if (!revision) return { excluded: "noSalaryRecorded" };

  const workDays = (profile.workingSchedule && profile.workingSchedule.workDays) || [];
  const holidays = await holidaysFor(profile.branchId);

  const [requests, overtime, obligations] = await Promise.all([
    leaveService.approvedLeaveBetween({
      companyId,
      userId: profile.userId,
      from,
      to,
    }),
    overtimeService.approvedOvertimeBetween({
      companyId,
      userId: profile.userId,
      from,
      to,
    }),
    Obligation.find({ companyId, userId: profile.userId, status: "disbursed" }).sort({
      requestedOn: 1,
    }),
  ]);

  const leaveRequests = [];
  for (const request of requests) {
    // A request a previous run already paid for must not be charged twice.
    if (request.consumedByRunId) continue;
    const days = await _leaveDaysInPeriod({
      companyId,
      request,
      from,
      to,
      workDays,
      holidays,
      typeCache,
    });
    leaveRequests.push({
      requestId: String(request._id),
      leaveTypeCode: request.leaveTypeCode || "",
      leaveTypeName: request.leaveTypeName || "",
      payKind: request.payKind,
      paidPercent: request.paidPercent ? String(request.paidPercent) : null,
      fromDate: request.fromDate,
      toDate: request.toDate,
      daysInPeriod: days,
    });
  }

  const unconsumedOvertime = overtime.records.filter(
    (record) => !record.consumedByRunId
  );
  const byKind = new Map();
  for (const record of unconsumedOvertime) {
    const current = byKind.get(record.kind) || {
      kind: record.kind,
      hours: decimal("0"),
      multiplier: decimal(record.multiplier),
      recordIds: [],
    };
    current.hours = current.hours.plus(decimal(record.payableHours));
    current.recordIds.push(String(record._id));
    byKind.set(record.kind, current);
  }

  return {
    employee: {
      userId: String(profile.userId),
      profileId: String(profile._id),
      employeeNumber: profile.employeeNumber || "",
      name: names.nameOf(profile),
      jobTitle: profile.jobTitle || "",
      branchName: names.branchOf(profile.branchId),
      departmentName: names.departmentOf(profile.departmentId),
      hireDate: profile.hireDate || null,
      terminationDate: profile.terminationDate || null,
      workDays,
      hoursPerDay:
        profile.workingSchedule && profile.workingSchedule.hoursPerDay
          ? String(profile.workingSchedule.hoursPerDay)
          : "8",
      isTaxExempt: Boolean(profile.isTaxExempt),
      taxRateOverride: profile.taxRateOverride ? String(profile.taxRateOverride) : null,
      payoutMethod: (profile.payout && profile.payout.method) || "bank",
      payoutBankName: (profile.payout && profile.payout.bankName) || "",
      payoutAccountTail:
        (profile.payout && (profile.payout.ibanTail || profile.payout.accountNumberTail)) || "",
    },
    revision: {
      revisionId: String(revision._id),
      effectiveFrom: revision.effectiveFrom,
      structureCode: revision.structureCode || "",
      structureName: revision.structureName || "",
      lines: (revision.lines || []).map((line) => ({
        componentId: String(line.componentId),
        code: line.code,
        name: line.name,
        kind: line.kind,
        calculation: line.calculation,
        value: line.value ? String(line.value) : "0",
        isTaxable: Boolean(line.isTaxable),
        isProratable: line.isProratable !== false,
        isPartOfOvertimeBase: Boolean(line.isPartOfOvertimeBase),
        isBasic: String(line.code).toUpperCase() === "BASIC",
      })),
    },
    holidays,
    leaveRequests,
    overtimeByKind: [...byKind.values()].map((entry) => ({
      kind: entry.kind,
      hours: entry.hours.toString(),
      multiplier: entry.multiplier.toString(),
      recordIds: entry.recordIds,
    })),
    obligations: obligations.map((obligation) => ({
      obligationId: String(obligation._id),
      kind: obligation.kind,
      reference: obligation.reference || "",
      recoveryMethod: obligation.recoveryMethod,
      installmentCount: obligation.installmentCount,
      installmentAmount: obligation.installmentAmount
        ? String(obligation.installmentAmount)
        : null,
      recoveryPercent: obligation.recoveryPercent
        ? String(obligation.recoveryPercent)
        : null,
      recoveryStartsOn: obligation.recoveryStartsOn || null,
      outstanding: String(obligation.outstanding),
      schedule: (obligation.schedule || []).map((installment) => ({
        sequence: installment.sequence,
        dueOn: installment.dueOn,
        amount: String(installment.amount),
        paidAmount: String(installment.paidAmount || "0"),
        status: installment.status,
      })),
    })),
    absentDays: absentDays[String(profile.userId)] || "0",
    suppliedAmounts: suppliedAmounts[String(profile.userId)] || {},
  };
};

/** Branch, department and employee names, loaded once per run. */
const _nameResolver = async (companyId, profiles) => {
  const [branches, departments] = await Promise.all([
    Branch.find({ companyId }),
    Department.find({ companyId }),
  ]);
  const branchById = new Map(branches.map((b) => [String(b._id), b.name]));
  const departmentById = new Map(departments.map((d) => [String(d._id), d.name]));

  const populated = await Profile.find({
    companyId,
    _id: { $in: profiles.map((profile) => profile._id) },
  }).populate({ path: "userId", select: "name firstName lastName email" });

  const nameById = new Map();
  for (const profile of populated) {
    const user = profile.userId;
    if (!user || typeof user !== "object") continue;
    const name =
      user.name ||
      [user.firstName, user.lastName].filter(Boolean).join(" ") ||
      user.email ||
      "";
    nameById.set(String(profile._id), name);
  }

  return {
    branchOf: (id) => (id ? branchById.get(String(id)) || "" : ""),
    departmentOf: (id) => (id ? departmentById.get(String(id)) || "" : ""),
    nameOf: (profile) =>
      nameById.get(String(profile._id)) || profile.employeeNumber || "",
  };
};

/** The holiday calendar that applies to a branch, cached per run. */
const _holidayLoader = (companyId, year) => {
  const cache = new Map();
  return async (branchId) => {
    const key = branchId ? String(branchId) : "company";
    if (!cache.has(key)) {
      const days = await orgService
        .holidaysFor(companyId, { year, branchId })
        .catch(() => []);
      cache.set(key, days);
    }
    return cache.get(key);
  };
};

/**
 * Computes every payslip for a run and writes them with the run's totals.
 *
 * The slips and the run's figures go in together, in one transaction: a run
 * whose stated total does not match the slips under it is worse than no run
 * at all, because it will be believed.
 */
const _computeInto = async ({ companyId, run, settings, actorId }) => {
  const from = workCalendar.utcDay(run.periodFrom);
  const to = workCalendar.utcDay(run.periodTo);
  const payDate = workCalendar.utcDay(run.payDate);

  const query = { companyId };
  if (run.branchId) query.branchId = run.branchId;
  if (run.departmentId) query.departmentId = run.departmentId;

  const profiles = await Profile.find(query).sort({ employeeNumber: 1 });
  const names = await _nameResolver(companyId, profiles);
  const holidaysFor = _holidayLoader(companyId, to.getUTCFullYear());
  const typeCache = new Map();

  const absentDays = run.$locals.absentDays || {};
  const suppliedAmounts = run.$locals.suppliedAmounts || {};
  const removed = new Set((run.excludedUserIds || []).map(String));

  const slips = [];
  const excluded = [];

  for (const profile of profiles) {
    const userId = String(profile.userId);

    if (removed.has(userId)) {
      excluded.push({
        userId: profile.userId,
        profileId: profile._id,
        employeeNumber: profile.employeeNumber || "",
        name: names.nameOf(profile),
        reason: "excludedByOperator",
      });
      continue;
    }

    if (!["active", "onLeave", "suspended"].includes(profile.employmentStatus)) {
      // A terminated employee may still be owed their final period, so the
      // date decides rather than the label. Anything else — a profile on
      // `draft`, say — is not payable at all.
      if (profile.employmentStatus !== "terminated") {
        excluded.push({
          userId: profile.userId,
          profileId: profile._id,
          employeeNumber: profile.employeeNumber || "",
          name: names.nameOf(profile),
          reason: "statusNotPayable",
          detail: profile.employmentStatus,
        });
        continue;
      }
    }

    if (profile.currency !== run.currency) {
      excluded.push({
        userId: profile.userId,
        profileId: profile._id,
        employeeNumber: profile.employeeNumber || "",
        name: names.nameOf(profile),
        reason: "currencyMismatch",
        detail: `paid in ${profile.currency}, this run is in ${run.currency}`,
      });
      continue;
    }

    const window = engine.employmentWindow({
      from,
      to,
      hireDate: profile.hireDate,
      terminationDate: profile.terminationDate,
    });
    if (!window) {
      excluded.push({
        userId: profile.userId,
        profileId: profile._id,
        employeeNumber: profile.employeeNumber || "",
        name: names.nameOf(profile),
        reason:
          profile.terminationDate &&
          workCalendar.utcDay(profile.terminationDate).getTime() < from.getTime()
            ? "terminatedBeforePeriod"
            : "notEmployedInPeriod",
      });
      continue;
    }

    const gathered = await _gatherEmployee({
      companyId,
      profile,
      from,
      to,
      payDate,
      holidaysFor,
      names,
      typeCache,
      absentDays,
      suppliedAmounts,
    });

    if (gathered.excluded) {
      excluded.push({
        userId: profile.userId,
        profileId: profile._id,
        employeeNumber: profile.employeeNumber || "",
        name: names.nameOf(profile),
        reason: gathered.excluded,
      });
      continue;
    }

    const slip = engine.computePayslip({
      period: { from, to, payDate },
      policy: run.policy.toObject ? run.policy.toObject() : run.policy,
      ...gathered,
    });

    // The slip has to explain itself: its stated net must be what its own
    // lines come to. A mismatch is a bug in the engine, and it is caught
    // here rather than discovered by an employee.
    const rederived = Payslip.recompute(slip.lines, decimal);
    if (!decimal(slip.netPay).equals(rederived.netPay)) {
      throw new ApiError(
        `The payslip for ${slip.employeeNumber || slip.userId} does not add up: ` +
          `its lines come to ${rederived.netPay.toString()} but its net says ` +
          `${slip.netPay}. The run was not saved.`,
        500
      );
    }

    slips.push({
      companyId,
      runId: run._id,
      periodFrom: from,
      periodTo: to,
      payDate,
      currency: run.currency,
      ...slip,
    });
  }

  const totals = {
    employeeCount: slips.length,
    totalGross: sum(slips.map((slip) => decimal(slip.grossEarnings))),
    totalEarnings: sum(slips.map((slip) => decimal(slip.grossEarnings))),
    totalDeductions: sum(slips.map((slip) => decimal(slip.totalDeductions))),
    totalEmployerContributions: sum(
      slips.map((slip) => decimal(slip.employerContributions))
    ),
    totalTax: sum(slips.map((slip) => decimal(slip.taxAmount))),
    totalLoanRecovery: sum(slips.map((slip) => decimal(slip.loanRecovery))),
    totalNet: sum(slips.map((slip) => decimal(slip.netPay))),
  };

  return await withTransaction(async (session) => {
    const options = session ? { session } : {};

    await Payslip.deleteMany({ companyId, runId: run._id }, options);
    if (slips.length > 0) {
      await Payslip.insertMany(slips, { ...options, ordered: true });
    }

    return PayrollRun.findOneAndUpdate(
      { companyId, _id: run._id, status: "draft" },
      {
        $set: {
          employeeCount: totals.employeeCount,
          totalGross: totals.totalGross.toDecimal128(),
          totalEarnings: totals.totalEarnings.toDecimal128(),
          totalDeductions: totals.totalDeductions.toDecimal128(),
          totalEmployerContributions:
            totals.totalEmployerContributions.toDecimal128(),
          totalTax: totals.totalTax.toDecimal128(),
          totalLoanRecovery: totals.totalLoanRecovery.toDecimal128(),
          totalNet: totals.totalNet.toDecimal128(),
          excluded,
          computedAt: new Date(),
          computedBy: actorId ? String(actorId) : null,
        },
      },
      { new: true, ...options }
    );
  });
};

/**
 * Creates a draft run and computes it.
 *
 * Refuses a second open run for the same period and currency: two drafts for
 * March in SAR would both look authoritative, and whichever posted second
 * would pay everybody twice.
 */
const create = async (companyId, payload, actorId) => {
  const settings = await settingsService.require(companyId);

  const periodFrom = _day(payload.periodFrom, "Period start");
  const periodTo = _day(payload.periodTo, "Period end");
  if (periodTo.getTime() < periodFrom.getTime()) {
    throw new ApiError("A pay period cannot end before it starts", 400);
  }

  const payDate = payload.payDate ? _day(payload.payDate, "Pay date") : periodTo;
  const currency = (_trimmed(payload.currency) || settings.baseCurrency).toUpperCase();
  if (currency.length !== 3) {
    throw new ApiError("A three-letter currency code is required", 400);
  }

  const branchId = _objectId(payload.branchId);
  const departmentId = _objectId(payload.departmentId);

  const clash = await PayrollRun.findOne({
    companyId,
    currency,
    periodFrom,
    periodTo,
    branchId: branchId || null,
    departmentId: departmentId || null,
    status: { $in: ["draft", "approved", "posted", "paid"] },
  });
  if (clash) {
    throw new ApiError(
      `There is already a ${clash.status} payroll run for this period in ${currency}` +
        `${clash.number ? ` (${clash.number})` : ""}. Open it, or cancel it, rather than starting a second one.`,
      409
    );
  }

  const accounts = await _resolveAccounts(companyId, settings);
  const number = await sequenceService.next(companyId, "payrollRun", payDate);

  const run = await PayrollRun.create({
    companyId,
    number,
    title: _trimmed(payload.title),
    periodFrom,
    periodTo,
    payDate,
    frequency: _trimmed(payload.frequency) || "monthly",
    currency,
    branchId,
    departmentId,
    status: "draft",
    policy: _snapshotPolicy(settings),
    accounts,
    excludedUserIds: (payload.excludedUserIds || [])
      .map(_objectId)
      .filter(Boolean),
    note: _trimmed(payload.note),
  });

  run.$locals.absentDays = payload.absentDays || {};
  run.$locals.suppliedAmounts = payload.suppliedAmounts || {};

  const computed = await _computeInto({ companyId, run, settings, actorId });

  await audit.record({
    companyId,
    actorId,
    action: "payrollRun.created",
    targetType: "payrollRun",
    targetId: run._id,
    after: {
      number,
      period: `${periodFrom.toISOString().slice(0, 10)} → ${periodTo
        .toISOString()
        .slice(0, 10)}`,
      currency,
      employees: computed.employeeCount,
      net: String(computed.totalNet),
    },
  });

  return computed;
};

/** Recomputes a draft against today's data. */
const recompute = async (companyId, runId, payload = {}, actorId) => {
  const run = await get(companyId, runId);

  if (!run.isRecomputable()) {
    throw new ApiError(
      `This run is ${run.status}. Only a draft can be recomputed — the figures somebody approved have to be the figures that post.`,
      409
    );
  }

  const settings = await settingsService.require(companyId);

  run.$locals.absentDays = payload.absentDays || {};
  run.$locals.suppliedAmounts = payload.suppliedAmounts || {};

  const computed = await _computeInto({ companyId, run, settings, actorId });

  await audit.record({
    companyId,
    actorId,
    action: "payrollRun.recomputed",
    targetType: "payrollRun",
    targetId: run._id,
    after: {
      employees: computed.employeeCount,
      net: String(computed.totalNet),
    },
  });

  return computed;
};

/** Takes one employee out of a draft, or puts them back, then recomputes. */
const setEmployeeExcluded = async (
  companyId,
  runId,
  { userId, excluded },
  actorId
) => {
  const run = await get(companyId, runId);
  if (!run.isRecomputable()) {
    throw new ApiError(
      `This run is ${run.status}, so its population can no longer change`,
      409
    );
  }

  const id = _objectId(userId);
  if (!id) throw new ApiError("An employee has to be named", 400);

  const current = new Set((run.excludedUserIds || []).map(String));
  if (excluded) current.add(String(id));
  else current.delete(String(id));

  run.excludedUserIds = [...current].map((value) => new mongoose.Types.ObjectId(value));
  await run.save();

  await audit.record({
    companyId,
    actorId,
    action: excluded ? "payrollRun.employeeExcluded" : "payrollRun.employeeRestored",
    targetType: "payrollRun",
    targetId: run._id,
    after: { userId: String(id) },
  });

  const settings = await settingsService.require(companyId);
  run.$locals.absentDays = {};
  run.$locals.suppliedAmounts = {};
  return _computeInto({ companyId, run, settings, actorId });
};

/**
 * Approves a run.
 *
 * A separate authority from posting it, and deliberately so: the person who
 * computes payroll should not be the only person who agrees with it.
 */
const approve = async (companyId, runId, { note = "" } = {}, actorId) => {
  const run = await get(companyId, runId);

  if (run.status === "approved") return run;
  if (run.status !== "draft") {
    throw new ApiError(`A ${run.status} run cannot be approved`, 409);
  }
  if (run.employeeCount === 0) {
    throw new ApiError(
      "This run has no payslips, so there is nothing to approve",
      409
    );
  }

  const negative = await Payslip.findOne({
    companyId,
    runId: run._id,
    netPay: { $lt: mongoose.Types.Decimal128.fromString("0") },
  });
  if (negative) {
    throw new ApiError(
      `${negative.employeeName || negative.employeeNumber} has a negative net of ` +
        `${String(negative.netPay)}. Resolve that before approving the run.`,
      409
    );
  }

  run.status = "approved";
  run.approvedBy = actorId ? String(actorId) : null;
  run.approvedAt = new Date();
  run.approvalNote = _trimmed(note);
  await run.save();

  await audit.record({
    companyId,
    actorId,
    action: "payrollRun.approved",
    targetType: "payrollRun",
    targetId: run._id,
    before: { status: "draft" },
    after: { status: "approved", net: String(run.totalNet) },
    note,
  });

  return run;
};

/**
 * Builds the accrual entry's lines from the slips.
 *
 * Expense is debited, what the employee is owed is credited, and every
 * deduction that is somebody else's money — tax, loan recovery — is credited
 * to the account that holds it. Loan recovery credits the receivable, which
 * is what reduces the employee's debt in the books as well as on the loan.
 */
const _accrualLines = (run, slips) => {
  const accounts = run.accounts || {};
  const currency = run.currency;
  const zero = decimal("0");

  let salaryCost = zero;
  let allowanceCost = zero;
  let overtimeCost = zero;
  let employerCost = zero;
  let tax = zero;
  let loanRecovery = zero;
  let advanceRecovery = zero;
  let net = zero;
  let rounding = zero;

  for (const slip of slips) {
    net = net.plus(decimal(slip.netPay));
    tax = tax.plus(decimal(slip.taxAmount));
    employerCost = employerCost.plus(decimal(slip.employerContributions));
    rounding = rounding.plus(decimal(slip.roundingAdjustment));

    for (const line of slip.lines) {
      const amount = decimal(line.amount);
      switch (line.kind) {
        case "earning":
          // An allowance goes to its own expense account when the company
          // mapped one; otherwise it is salary cost like the rest.
          if (
            accounts.allowanceExpense &&
            String(line.code).toUpperCase() !== "BASIC"
          ) {
            allowanceCost = allowanceCost.plus(amount);
          } else {
            salaryCost = salaryCost.plus(amount);
          }
          break;
        case "overtime":
          if (accounts.overtimeExpense) {
            overtimeCost = overtimeCost.plus(amount);
          } else {
            salaryCost = salaryCost.plus(amount);
          }
          break;
        case "absence":
        case "unpaidLeave":
          // A reduction of the cost, not a liability. Taken off the expense
          // so the ledger shows what the period actually cost.
          salaryCost = salaryCost.minus(amount);
          break;
        case "deduction":
          // A deduction the company keeps reduces what it owes the
          // employee, and the net already reflects it. Nothing to post
          // separately: it is neither tax nor a receivable.
          break;
        case "loanRecovery":
          loanRecovery = loanRecovery.plus(amount);
          break;
        case "advanceRecovery":
          advanceRecovery = advanceRecovery.plus(amount);
          break;
        default:
          break;
      }
    }
  }

  // Deductions the company simply keeps are neither an expense reduction nor
  // a liability to a third party; they stay inside the gross-to-net gap. The
  // entry balances because the expense is the gross and the credits are the
  // net plus everything withheld from it.
  const withheldOther = slips.reduce((carried, slip) => {
    let other = decimal("0");
    for (const line of slip.lines) {
      if (line.kind === "deduction") other = other.plus(decimal(line.amount));
    }
    return carried.plus(other);
  }, zero);

  const lines = [];
  const debit = (accountId, amount, memo) => {
    if (!accountId || !decimal(amount).isPositive()) return;
    lines.push({
      accountId: String(accountId),
      debit: decimal(amount).toString(),
      currency,
      memo,
    });
  };
  const credit = (accountId, amount, memo) => {
    if (!accountId || !decimal(amount).isPositive()) return;
    lines.push({
      accountId: String(accountId),
      credit: decimal(amount).toString(),
      currency,
      memo,
    });
  };

  debit(accounts.salaryExpense, salaryCost, "Salaries");
  debit(accounts.allowanceExpense, allowanceCost, "Allowances");
  debit(accounts.overtimeExpense, overtimeCost, "Overtime");
  debit(accounts.salaryExpense, employerCost, "Employer contributions");

  credit(accounts.salaryPayable, net, "Net payable to employees");
  credit(accounts.taxPayable || accounts.salaryPayable, tax, "Payroll tax withheld");
  credit(
    accounts.employeeLoans || accounts.salaryPayable,
    loanRecovery,
    "Loan installments recovered from pay"
  );
  credit(
    accounts.employeeAdvances || accounts.salaryPayable,
    advanceRecovery,
    "Advances recovered from pay"
  );
  credit(
    accounts.salaryPayable,
    withheldOther,
    "Other amounts withheld from pay"
  );

  // The employer's own contributions are a cost and a liability both.
  credit(
    accounts.salaryPayable,
    employerCost,
    "Employer contributions payable"
  );

  if (!decimal(rounding).isZero() && accounts.roundingDifference) {
    const amount = decimal(rounding);
    if (amount.isPositive()) {
      debit(accounts.roundingDifference, amount, "Net rounded up");
    } else {
      credit(accounts.roundingDifference, amount.abs(), "Net rounded down");
    }
  }

  return lines;
};

/**
 * Posts the run's accrual entry.
 *
 * Idempotent through `postAutomatic`, which claims the operation before it
 * writes: a retried post returns the entry already made rather than posting
 * the month's payroll twice. The slips' leave and overtime records are
 * stamped with the run in the same transaction, so a record cannot be paid
 * by two runs.
 */
const post = async (companyId, runId, payload = {}, actorId) => {
  const run = await get(companyId, runId);

  if (run.status === "posted" || run.status === "paid") {
    return { run, entry: await _entryOf(companyId, run.journalEntryId), replayed: true };
  }
  if (run.status !== "approved") {
    throw new ApiError(
      `This run is ${run.status}. A run is approved before it is posted, so that the figures in the ledger are figures somebody agreed to.`,
      409
    );
  }

  const slips = await Payslip.find({ companyId, runId: run._id });
  if (slips.length === 0) {
    throw new ApiError("This run has no payslips, so there is nothing to post", 409);
  }

  const lines = _accrualLines(run, slips);
  if (lines.length === 0) {
    throw new ApiError(
      "This run comes to nothing, so there is no entry to post",
      409
    );
  }

  const { entry, replayed } = await journalService.postAutomatic(
    companyId,
    {
      operation: "payrollRun.post",
      reference: String(run._id),
      payload: {
        date: run.payDate,
        memo:
          _trimmed(payload.memo) ||
          `Payroll ${run.number || ""} ${run.periodFrom
            .toISOString()
            .slice(0, 10)} to ${run.periodTo.toISOString().slice(0, 10)}`.trim(),
        kind: "automatic",
        currency: run.currency,
        source: { type: "payrollRun", id: String(run._id) },
        lines,
      },
    },
    actorId
  );

  const updated = await withTransaction(async (session) => {
    const options = session ? { session } : {};

    const leaveIds = [];
    const overtimeIds = [];
    for (const slip of slips) {
      for (const leave of slip.leaveTaken || []) {
        leaveIds.push(leave.requestId);
      }
      for (const overtime of slip.overtimeTaken || []) {
        overtimeIds.push(...(overtime.recordIds || []));
      }
    }

    if (leaveIds.length > 0) {
      await LeaveRequest.updateMany(
        { companyId, _id: { $in: leaveIds }, consumedByRunId: null },
        { $set: { consumedByRunId: run._id } },
        options
      );
    }
    if (overtimeIds.length > 0) {
      await OvertimeRecord.updateMany(
        { companyId, _id: { $in: overtimeIds }, consumedByRunId: null },
        { $set: { consumedByRunId: run._id } },
        options
      );
    }

    await _applyRecoveries({ companyId, run, slips, session, actorId });

    return PayrollRun.findOneAndUpdate(
      { companyId, _id: run._id, status: "approved" },
      {
        $set: {
          status: "posted",
          journalEntryId: entry._id,
          postedBy: actorId ? String(actorId) : null,
          postedAt: new Date(),
        },
      },
      { new: true, ...options }
    );
  });

  if (!updated) {
    throw new ApiError(
      "This run changed while it was being posted. Read it again and retry.",
      409
    );
  }

  await audit.record({
    companyId,
    actorId,
    action: "payrollRun.posted",
    targetType: "payrollRun",
    targetId: run._id,
    before: { status: "approved" },
    after: {
      status: "posted",
      entry: entry.number,
      net: String(run.totalNet),
      replayed,
    },
  });

  return { run: updated, entry, replayed };
};

/**
 * Writes each slip's recoveries onto the loans they came from.
 *
 * The installment is marked paid, the outstanding comes down, and a
 * repayment is recorded with `source: "payroll"` and the run's entry — so the
 * loan's own history shows where the money came from, and the obligation
 * settles itself when nothing is left.
 */
const _applyRecoveries = async ({ companyId, run, slips, session, actorId }) => {
  const options = session ? { session } : {};

  for (const slip of slips) {
    for (const recovery of slip.recoveries || []) {
      const obligation = await Obligation.findOne(
        { companyId, _id: recovery.obligationId },
        null,
        options
      );
      if (!obligation) continue;

      const amount = decimal(recovery.amount);
      const before = decimal(obligation.outstanding);
      let remaining = before.minus(amount);
      if (remaining.isNegative()) remaining = decimal("0");

      const schedule = (obligation.schedule || []).map((installment) => {
        if (
          recovery.installmentSequence === null ||
          installment.sequence !== recovery.installmentSequence
        ) {
          return installment;
        }
        const paid = decimal(installment.paidAmount || "0").plus(amount);
        const due = decimal(installment.amount);
        return {
          ...(installment.toObject ? installment.toObject() : installment),
          paidAmount: paid.toDecimal128(),
          status: paid.compare(due) >= 0 ? "paid" : "partial",
          payrollItemId: slip._id,
        };
      });

      const repayment = {
        on: run.payDate,
        amount: amount.toDecimal128(),
        source: "payroll",
        reference: run.number || "",
        journalEntryId: run.journalEntryId || null,
        recordedBy: actorId ? String(actorId) : null,
        note: `Recovered by payroll run ${run.number || String(run._id)}`,
      };

      await Obligation.updateOne(
        { companyId, _id: obligation._id },
        {
          $set: {
            schedule,
            outstanding: remaining.toDecimal128(),
            totalRepaid: decimal(obligation.totalRepaid)
              .plus(amount)
              .toDecimal128(),
            ...(remaining.isZero()
              ? { status: "settled", settledOn: run.payDate }
              : {}),
          },
          $push: { repayments: repayment },
        },
        options
      );
    }
  }
};

/**
 * Records that the net actually left the company.
 *
 * A second entry, not an edit of the first: the accrual recognised the cost
 * and the liability, and this clears the liability against cash or a bank.
 * A company that accrues in March and pays in April has two dates, and the
 * ledger has to show both.
 */
const pay = async (companyId, runId, payload = {}, actorId) => {
  const run = await get(companyId, runId);

  if (run.status === "paid") {
    return { run, entry: await _entryOf(companyId, run.paymentEntryId), replayed: true };
  }
  if (run.status !== "posted") {
    throw new ApiError(
      `This run is ${run.status}. Only a posted run can be paid — the liability has to exist before it is cleared.`,
      409
    );
  }

  const settings = await settingsService.require(companyId);
  const defaults = settings.defaultAccounts || {};

  const source = _trimmed(payload.paidFrom) || "bank";
  if (!["cash", "bank"].includes(source)) {
    throw new ApiError("Payroll is paid out of cash or a bank account", 400);
  }
  const fundingId = _objectId(defaults[source]);
  if (!fundingId) {
    throw new ApiError(
      `No account is configured for ${source}. Set it in Accounting settings before paying payroll out.`,
      409
    );
  }

  const payableId = _objectId((run.accounts || {}).salaryPayable);
  const net = decimal(run.totalNet);
  if (!net.isPositive()) {
    throw new ApiError("This run's net is zero, so there is nothing to pay", 409);
  }

  const paidOn = payload.paidOn ? _day(payload.paidOn, "Payment date") : run.payDate;

  const { entry, replayed } = await journalService.postAutomatic(
    companyId,
    {
      operation: "payrollRun.pay",
      reference: String(run._id),
      payload: {
        date: paidOn,
        memo:
          _trimmed(payload.memo) || `Payroll ${run.number || ""} paid`.trim(),
        kind: "automatic",
        currency: run.currency,
        source: { type: "payrollPayment", id: String(run._id) },
        lines: [
          {
            accountId: String(payableId),
            debit: net.toString(),
            currency: run.currency,
            memo: "Net payroll settled",
          },
          {
            accountId: String(fundingId),
            credit: net.toString(),
            currency: run.currency,
            memo: source === "cash" ? "Paid in cash" : "Paid by bank transfer",
          },
        ],
      },
    },
    actorId
  );

  const updated = await PayrollRun.findOneAndUpdate(
    { companyId, _id: run._id, status: "posted" },
    {
      $set: {
        status: "paid",
        paymentEntryId: entry._id,
        paidFrom: fundingId,
        paidBy: actorId ? String(actorId) : null,
        paidAt: new Date(),
      },
    },
    { new: true }
  );

  if (!updated) {
    throw new ApiError(
      "This run changed while it was being paid. Read it again and retry.",
      409
    );
  }

  await audit.record({
    companyId,
    actorId,
    action: "payrollRun.paid",
    targetType: "payrollRun",
    targetId: run._id,
    before: { status: "posted" },
    after: { status: "paid", entry: entry.number, amount: net.toString(), replayed },
  });

  return { run: updated, entry, replayed };
};

/**
 * Reverses a posted run.
 *
 * The entry is reversed rather than deleted, and the leave and overtime the
 * run consumed are released so a corrected run can count them again. The
 * recoveries are given back to the loans for the same reason: an employee
 * whose March payroll was reversed did not repay their loan in March.
 */
const reverse = async (companyId, runId, { reason = "", date } = {}, actorId) => {
  const run = await get(companyId, runId);

  if (run.status === "reversed") return run;
  if (run.status !== "posted") {
    throw new ApiError(
      run.status === "paid"
        ? "This run has already been paid. Reversing it would not bring the money back — record the correction as its own entry."
        : `A ${run.status} run has nothing in the ledger to reverse`,
      409
    );
  }
  if (!_trimmed(reason)) {
    throw new ApiError(
      "A reversal has to say why, because both entries stay in the ledger for good",
      400
    );
  }

  const reversal = await journalService.reverse(
    companyId,
    run.journalEntryId,
    { date, reason },
    actorId
  );

  const slips = await Payslip.find({ companyId, runId: run._id });

  const updated = await withTransaction(async (session) => {
    const options = session ? { session } : {};

    await LeaveRequest.updateMany(
      { companyId, consumedByRunId: run._id },
      { $set: { consumedByRunId: null } },
      options
    );
    await OvertimeRecord.updateMany(
      { companyId, consumedByRunId: run._id },
      { $set: { consumedByRunId: null } },
      options
    );

    for (const slip of slips) {
      for (const recovery of slip.recoveries || []) {
        const obligation = await Obligation.findOne(
          { companyId, _id: recovery.obligationId },
          null,
          options
        );
        if (!obligation) continue;

        const amount = decimal(recovery.amount);
        const schedule = (obligation.schedule || []).map((installment) => {
          if (
            recovery.installmentSequence === null ||
            installment.sequence !== recovery.installmentSequence
          ) {
            return installment;
          }
          let paid = decimal(installment.paidAmount || "0").minus(amount);
          if (paid.isNegative()) paid = decimal("0");
          return {
            ...(installment.toObject ? installment.toObject() : installment),
            paidAmount: paid.toDecimal128(),
            status: paid.isZero() ? "pending" : "partial",
            payrollItemId: null,
          };
        });

        await Obligation.updateOne(
          { companyId, _id: obligation._id },
          {
            $set: {
              schedule,
              outstanding: decimal(obligation.outstanding)
                .plus(amount)
                .toDecimal128(),
              totalRepaid: decimal(obligation.totalRepaid)
                .minus(amount)
                .toDecimal128(),
              status: "disbursed",
              settledOn: null,
            },
            $pull: { repayments: { reference: run.number || "", source: "payroll" } },
          },
          options
        );
      }
    }

    return PayrollRun.findOneAndUpdate(
      { companyId, _id: run._id, status: "posted" },
      {
        $set: {
          status: "reversed",
          reversalEntryId: reversal._id,
          reversedBy: actorId ? String(actorId) : null,
          reversedAt: new Date(),
          reversalReason: _trimmed(reason),
        },
      },
      { new: true, ...options }
    );
  });

  if (!updated) {
    throw new ApiError(
      "This run changed while it was being reversed. Read it again and retry.",
      409
    );
  }

  await audit.record({
    companyId,
    actorId,
    action: "payrollRun.reversed",
    targetType: "payrollRun",
    targetId: run._id,
    before: { status: "posted" },
    after: { status: "reversed", reversal: reversal.number },
    note: reason,
  });

  return updated;
};

/** Cancels a run that never reached the ledger. */
const cancel = async (companyId, runId, { reason = "" } = {}, actorId) => {
  const run = await get(companyId, runId);

  if (run.status === "cancelled") return run;
  if (run.hasPosted()) {
    throw new ApiError(
      "This run is in the ledger. Reverse its entry instead of cancelling it.",
      409
    );
  }

  const updated = await withTransaction(async (session) => {
    const options = session ? { session } : {};
    await Payslip.deleteMany({ companyId, runId: run._id }, options);
    return PayrollRun.findOneAndUpdate(
      { companyId, _id: run._id, status: { $in: ["draft", "approved"] } },
      {
        $set: {
          status: "cancelled",
          cancelledBy: actorId ? String(actorId) : null,
          cancelledAt: new Date(),
          cancellationReason: _trimmed(reason),
          employeeCount: 0,
        },
      },
      { new: true, ...options }
    );
  });

  if (!updated) {
    throw new ApiError(
      "This run changed while it was being cancelled. Read it again and retry.",
      409
    );
  }

  await audit.record({
    companyId,
    actorId,
    action: "payrollRun.cancelled",
    targetType: "payrollRun",
    targetId: run._id,
    before: { status: run.status },
    after: { status: "cancelled" },
    note: reason,
  });

  return updated;
};

const _entryOf = async (companyId, entryId) =>
  entryId ? journalService.getById(companyId, entryId).catch(() => null) : null;

const list = async (companyId, { status, from, to, limit = 25, skip = 0 } = {}) => {
  const query = { companyId };
  if (status) query.status = status;
  if (from || to) {
    query.payDate = {};
    if (from) query.payDate.$gte = _day(from, "From");
    if (to) query.payDate.$lte = _day(to, "To");
  }

  const [items, total] = await Promise.all([
    PayrollRun.find(query).sort({ payDate: -1, createdAt: -1 }).skip(skip).limit(limit),
    PayrollRun.countDocuments(query),
  ]);

  return { items, total };
};

const get = async (companyId, runId) => {
  const id = _objectId(runId);
  if (!id) throw new ApiError("Payroll run not found", 404);
  const run = await PayrollRun.findOne({ companyId, _id: id });
  if (!run) throw new ApiError("Payroll run not found", 404);
  return run;
};

const payslipsFor = async (companyId, runId, { limit = 200, skip = 0 } = {}) => {
  const run = await get(companyId, runId);
  const [items, total] = await Promise.all([
    Payslip.find({ companyId, runId: run._id })
      .sort({ employeeNumber: 1, employeeName: 1 })
      .skip(skip)
      .limit(limit),
    Payslip.countDocuments({ companyId, runId: run._id }),
  ]);
  return { run, items, total };
};

const payslip = async (companyId, payslipId) => {
  const id = _objectId(payslipId);
  if (!id) throw new ApiError("Payslip not found", 404);
  const slip = await Payslip.findOne({ companyId, _id: id });
  if (!slip) throw new ApiError("Payslip not found", 404);
  return slip;
};

/** One employee's payslips across runs — their own pay history. */
const payslipsForEmployee = async (
  companyId,
  userId,
  { limit = 24, skip = 0 } = {}
) => {
  const id = _objectId(userId);
  if (!id) throw new ApiError("Employee not found", 404);

  const [items, total] = await Promise.all([
    Payslip.find({ companyId, userId: id })
      .sort({ periodFrom: -1 })
      .skip(skip)
      .limit(limit),
    Payslip.countDocuments({ companyId, userId: id }),
  ]);
  return { items, total };
};

module.exports = {
  create,
  recompute,
  setEmployeeExcluded,
  approve,
  post,
  pay,
  reverse,
  cancel,
  list,
  get,
  payslipsFor,
  payslip,
  payslipsForEmployee,
  EXCLUSION_REASONS: PAYROLL_EXCLUSION_REASONS,
  _snapshotPolicy,
  _accrualLines,
  _leaveDaysInPeriod,
};
