const mongoose = require("mongoose");

const Obligation = require("../models/employeeObligationModel");
const Account = require("../models/chartOfAccountModel");
const employeeService = require("./employeeFinanceService");
const settingsService = require("./settingsService");
const currencyService = require("./currencyService");
const journalService = require("./journalService");
const audit = require("./accountingAuditService");
const { withTransaction } = require("./withTransaction");
const ApiError = require("../../../utils/apiError");
const { decimal, sum } = require("../money");
const { RECOVERY_METHODS } = require("../accountingConstants");

/**
 * Employee loans and salary advances: requested, approved, paid out,
 * recovered.
 *
 * Four rules, in the order they matter:
 *
 *  1. **Nothing is lent twice.** Disbursement posts through
 *     `journalService.postAutomatic` with the obligation's own id as the
 *     idempotency reference, so a client that retries a request whose
 *     response it never saw gets the first entry back rather than a second
 *     payment.
 *  2. **The outstanding balance only moves by a repayment.** There is no
 *     "set outstanding" path, because a balance somebody can type is not a
 *     balance anybody can audit.
 *  3. **Over-recovery is refused with the figures.** A repayment larger than
 *     what is left is a mistake worth naming, not something to clamp
 *     silently.
 *  4. **Terms freeze at disbursement.** The installment schedule is written
 *     when the money goes out, so changing the recovery policy next month
 *     cannot retroactively change what was agreed.
 */

const _trimmed = (value) =>
  String(value === undefined || value === null ? "" : value).trim();

const _objectId = (value) => {
  const raw = _trimmed(value);
  return mongoose.Types.ObjectId.isValid(raw) ? raw : null;
};

const _utcDay = (value, field) => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new ApiError(`${field} is not a valid date`, 400);
  }
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
  );
};

const _amount = (value, field, { required = true } = {}) => {
  if (value === undefined || value === null || value === "") {
    if (required) throw new ApiError(`${field} is required`, 400);
    return null;
  }
  const amount = decimal(String(value));
  if (amount.isNegative()) throw new ApiError(`${field} cannot be negative`, 400);
  return amount;
};

const list = async ({
  companyId,
  kind = null,
  userId = null,
  status = null,
  limit = 50,
  skip = 0,
}) => {
  const filter = { companyId };

  const wantedKind = _trimmed(kind);
  if (wantedKind) {
    if (!["loan", "advance"].includes(wantedKind)) {
      throw new ApiError(`${wantedKind} is not a kind of obligation`, 400);
    }
    filter.kind = wantedKind;
  }

  const user = _objectId(userId);
  if (user) filter.userId = user;

  const wantedStatus = _trimmed(status);
  if (wantedStatus) filter.status = wantedStatus;

  const [items, total] = await Promise.all([
    Obligation.find(filter).sort({ requestedOn: -1 }).skip(skip).limit(limit),
    Obligation.countDocuments(filter),
  ]);

  return { items, total };
};

const get = async (companyId, obligationId) => {
  const obligation = await Obligation.findOne({ companyId, _id: obligationId });
  if (!obligation) throw new ApiError("That loan or advance was not found", 404);
  return obligation;
};

const create = async (companyId, payload, actorId) => {
  const kind = _trimmed(payload.kind);
  if (!["loan", "advance"].includes(kind)) {
    throw new ApiError("A loan or an advance has to be chosen", 400);
  }

  const profile = _objectId(payload.profileId)
    ? await employeeService.getById(companyId, payload.profileId)
    : await employeeService.findByUser(companyId, payload.userId);
  if (!profile) throw new ApiError("Employee financial profile not found", 404);

  if (profile.employmentStatus === "terminated") {
    throw new ApiError(
      "This employee's employment has ended, so a new loan or advance cannot be recorded against them.",
      409
    );
  }

  const principal = _amount(payload.principal, "The amount");
  if (principal.isZero()) {
    throw new ApiError("The amount has to be greater than zero", 400);
  }

  const interestAmount = _amount(payload.interestAmount, "Interest", { required: false }) || decimal("0");
  const currency = _trimmed(payload.currency).toUpperCase() || profile.currency;
  await currencyService.assertUsable(companyId, currency);

  const recoveryMethod = _trimmed(payload.recoveryMethod) || (kind === "advance" ? "fixedAmountPerRun" : "equalInstallments");
  if (!RECOVERY_METHODS.includes(recoveryMethod)) {
    throw new ApiError(`${recoveryMethod} is not a recovery method`, 400);
  }

  const installmentCount = Number(payload.installmentCount);
  const count = Number.isInteger(installmentCount) && installmentCount > 0
    ? installmentCount
    : kind === "advance"
      ? 1
      : 1;

  if (recoveryMethod === "fixedAmountPerRun" && payload.installmentAmount === undefined) {
    throw new ApiError(
      "Recovering a fixed amount per run needs that amount",
      400
    );
  }
  if (recoveryMethod === "percentOfNetPay" && payload.percentOfNetPay === undefined) {
    throw new ApiError(
      "Recovering a percentage of net pay needs that percentage",
      400
    );
  }

  const reference = _trimmed(payload.reference);
  if (reference !== "") {
    const clash = await Obligation.findOne({ companyId, reference });
    if (clash) throw new ApiError(`Reference ${reference} is already used`, 409);
  }

  const obligation = await Obligation.create({
    companyId,
    kind,
    userId: profile.userId,
    profileId: profile._id,
    reference,
    principal: principal.toDecimal128(),
    interestAmount: interestAmount.toDecimal128(),
    interestRatePercent:
      payload.interestRatePercent === undefined || payload.interestRatePercent === null
        ? null
        : decimal(String(payload.interestRatePercent)).toDecimal128(),
    currency,
    status: "draft",
    requestedOn: _utcDay(payload.requestedOn || new Date(), "Request date"),
    purpose: _trimmed(payload.purpose),
    recoveryMethod,
    installmentCount: count,
    installmentAmount:
      payload.installmentAmount === undefined || payload.installmentAmount === null
        ? null
        : _amount(payload.installmentAmount, "Installment amount").toDecimal128(),
    percentOfNetPay:
      payload.percentOfNetPay === undefined || payload.percentOfNetPay === null
        ? null
        : _amount(payload.percentOfNetPay, "Percentage of net pay").toDecimal128(),
    recoveryStartsOn: payload.recoveryStartsOn
      ? _utcDay(payload.recoveryStartsOn, "Recovery start")
      : null,
    outstanding: principal.plus(interestAmount).toDecimal128(),
    createdBy: actorId ? String(actorId) : null,
  });

  await audit.record({
    companyId,
    actorId,
    action: kind === "loan" ? "loan.created" : "advance.created",
    targetType: kind,
    targetId: obligation._id,
    after: {
      userId: String(profile.userId),
      principal: principal.toString(),
      currency,
      recoveryMethod,
      installmentCount: count,
    },
  });

  return obligation;
};

const update = async (companyId, obligationId, payload, actorId) => {
  const obligation = await get(companyId, obligationId);

  if (obligation.status !== "draft" && obligation.status !== "approved") {
    throw new ApiError(
      `This ${obligation.kind} has already been ${obligation.status} and its terms cannot change. Record a repayment or a new ${obligation.kind} instead.`,
      409
    );
  }

  const before = {
    principal: String(obligation.principal),
    interestAmount: String(obligation.interestAmount),
    recoveryMethod: obligation.recoveryMethod,
    installmentCount: obligation.installmentCount,
  };

  if (payload.principal !== undefined) {
    const principal = _amount(payload.principal, "The amount");
    if (principal.isZero()) {
      throw new ApiError("The amount has to be greater than zero", 400);
    }
    obligation.principal = principal.toDecimal128();
  }

  if (payload.interestAmount !== undefined) {
    obligation.interestAmount = (
      _amount(payload.interestAmount, "Interest", { required: false }) || decimal("0")
    ).toDecimal128();
  }

  if (payload.interestRatePercent !== undefined) {
    obligation.interestRatePercent =
      payload.interestRatePercent === null || payload.interestRatePercent === ""
        ? null
        : decimal(String(payload.interestRatePercent)).toDecimal128();
  }

  if (payload.purpose !== undefined) obligation.purpose = _trimmed(payload.purpose);

  if (payload.recoveryMethod !== undefined) {
    const method = _trimmed(payload.recoveryMethod);
    if (!RECOVERY_METHODS.includes(method)) {
      throw new ApiError(`${method} is not a recovery method`, 400);
    }
    obligation.recoveryMethod = method;
  }

  if (payload.installmentCount !== undefined) {
    const count = Number(payload.installmentCount);
    if (!Number.isInteger(count) || count < 1) {
      throw new ApiError("The number of installments has to be a whole number of at least 1", 400);
    }
    obligation.installmentCount = count;
  }

  if (payload.installmentAmount !== undefined) {
    obligation.installmentAmount =
      payload.installmentAmount === null || payload.installmentAmount === ""
        ? null
        : _amount(payload.installmentAmount, "Installment amount").toDecimal128();
  }

  if (payload.percentOfNetPay !== undefined) {
    obligation.percentOfNetPay =
      payload.percentOfNetPay === null || payload.percentOfNetPay === ""
        ? null
        : _amount(payload.percentOfNetPay, "Percentage of net pay").toDecimal128();
  }

  if (payload.recoveryStartsOn !== undefined) {
    obligation.recoveryStartsOn = payload.recoveryStartsOn
      ? _utcDay(payload.recoveryStartsOn, "Recovery start")
      : null;
  }

  // Nothing has been lent yet, so the outstanding figure is simply the terms.
  obligation.outstanding = decimal(obligation.principal)
    .plus(decimal(obligation.interestAmount))
    .minus(decimal(obligation.totalRepaid))
    .toDecimal128();

  obligation.updatedBy = actorId ? String(actorId) : null;
  await obligation.save();

  await audit.record({
    companyId,
    actorId,
    action: obligation.kind === "loan" ? "loan.updated" : "advance.updated",
    targetType: obligation.kind,
    targetId: obligation._id,
    before,
    after: {
      principal: String(obligation.principal),
      interestAmount: String(obligation.interestAmount),
      recoveryMethod: obligation.recoveryMethod,
      installmentCount: obligation.installmentCount,
    },
  });

  return obligation;
};

const approve = async (companyId, obligationId, payload, actorId) => {
  const obligation = await get(companyId, obligationId);

  if (obligation.status === "approved") return obligation;
  if (obligation.status !== "draft") {
    throw new ApiError(
      `A ${obligation.kind} that is ${obligation.status} cannot be approved`,
      409
    );
  }

  obligation.status = "approved";
  obligation.approvedBy = actorId ? String(actorId) : null;
  obligation.approvedAt = new Date();
  obligation.updatedBy = actorId ? String(actorId) : null;
  await obligation.save();

  await audit.record({
    companyId,
    actorId,
    action: obligation.kind === "loan" ? "loan.approved" : "advance.approved",
    targetType: obligation.kind,
    targetId: obligation._id,
    before: { status: "draft" },
    after: { status: "approved" },
    note: _trimmed(payload && payload.note),
  });

  return obligation;
};

const cancel = async (companyId, obligationId, payload, actorId) => {
  const obligation = await get(companyId, obligationId);

  if (obligation.status === "disbursed") {
    throw new ApiError(
      `This ${obligation.kind} has already been paid out. Record repayments, or write it off through an adjustment, rather than cancelling it.`,
      409
    );
  }
  if (obligation.status === "settled") {
    throw new ApiError(`This ${obligation.kind} is already settled`, 409);
  }

  const before = { status: obligation.status };
  obligation.status = "cancelled";
  obligation.rejectionReason = _trimmed(payload && payload.reason);
  obligation.updatedBy = actorId ? String(actorId) : null;
  await obligation.save();

  await audit.record({
    companyId,
    actorId,
    action: obligation.kind === "loan" ? "loan.cancelled" : "advance.cancelled",
    targetType: obligation.kind,
    targetId: obligation._id,
    before,
    after: { status: "cancelled", reason: obligation.rejectionReason },
  });

  return obligation;
};

/**
 * The installment schedule, built at disbursement.
 *
 * `equalInstallments` divides what is payable into `installmentCount` parts,
 * and the **last installment carries the remainder** so the parts add back up
 * to the total exactly. Dividing 1 000 by 3 and storing 333.33 three times
 * would quietly forgive a cent, which is the kind of error that makes a
 * ledger stop balancing.
 */
const buildSchedule = ({
  totalPayable,
  installmentCount,
  installmentAmount,
  recoveryMethod,
  startsOn,
  precision = 2,
}) => {
  const total = decimal(String(totalPayable));
  if (total.isZero()) return [];

  const start = _utcDay(startsOn, "Recovery start");

  const dueOn = (index) => {
    const date = new Date(start);
    date.setUTCMonth(date.getUTCMonth() + index);
    return date;
  };

  if (recoveryMethod === "percentOfNetPay" || recoveryMethod === "manual") {
    // The amount per run is not known until the run exists, so the schedule
    // is a single open installment: the real figures are the repayments.
    return [
      {
        sequence: 1,
        dueOn: dueOn(0),
        amount: total.toDecimal128(),
        paidAmount: decimal("0").toDecimal128(),
        status: "pending",
      },
    ];
  }

  // `equalInstallments` has a count, so it produces exactly that many and the
  // last one carries the remainder. `fixedAmountPerRun` has an amount
  // instead, so it produces as many as that amount needs — the last of which
  // is whatever is left, which is usually smaller than the rest.
  const schedule = [];

  if (recoveryMethod === "equalInstallments") {
    const count = Math.max(1, Number(installmentCount) || 1);
    const per = total.dividedBy(decimal(String(count)), precision);

    let remaining = total;
    for (let index = 0; index < count; index += 1) {
      const isLast = index === count - 1;
      const amount = isLast ? remaining : per;
      if (!isLast && amount.compare(remaining) >= 0) {
        // The rounded installment already covers everything left, so this is
        // effectively the last one: stop rather than writing zero rows.
        schedule.push({
          sequence: index + 1,
          dueOn: dueOn(index),
          amount: remaining.toDecimal128(),
          paidAmount: decimal("0").toDecimal128(),
          status: "pending",
        });
        remaining = decimal("0");
        break;
      }
      schedule.push({
        sequence: index + 1,
        dueOn: dueOn(index),
        amount: amount.toDecimal128(),
        paidAmount: decimal("0").toDecimal128(),
        status: "pending",
      });
      remaining = remaining.minus(amount);
    }

    return schedule;
  }

  const per = installmentAmount
    ? decimal(String(installmentAmount))
    : total.dividedBy(decimal(String(Math.max(1, Number(installmentCount) || 1))), precision);

  if (per.isZero() || per.isNegative()) {
    throw new ApiError("An installment has to be greater than zero", 400);
  }

  let remaining = total;
  let index = 0;
  while (remaining.isPositive() && index < 600) {
    const amount = remaining.compare(per) <= 0 ? remaining : per;
    schedule.push({
      sequence: index + 1,
      dueOn: dueOn(index),
      amount: amount.toDecimal128(),
      paidAmount: decimal("0").toDecimal128(),
      status: "pending",
    });
    remaining = remaining.minus(amount);
    index += 1;
  }

  return schedule;
};

/**
 * Pays the money out, and posts the entry for it.
 *
 * Debit the employee receivable (loans or advances, by kind), credit cash or
 * bank. Both accounts come from the company's configured default-account
 * slots: an unconfigured slot is refused by name rather than posted to
 * something arbitrary.
 */
const disburse = async (companyId, obligationId, payload, actorId) => {
  const obligation = await get(companyId, obligationId);

  if (obligation.status === "disbursed") {
    // Already paid out. Returned rather than refused: a client retrying a
    // request whose response it never saw has done nothing wrong.
    return { obligation, replayed: true };
  }
  if (obligation.status !== "approved") {
    throw new ApiError(
      `This ${obligation.kind} has to be approved before it can be paid out`,
      409
    );
  }

  const settings = await settingsService.require(companyId);
  const defaults = settings.defaultAccounts || {};

  const receivableKey = obligation.kind === "loan" ? "employeeLoans" : "employeeAdvances";
  const receivableId = _objectId(defaults[receivableKey]);
  if (!receivableId) {
    throw new ApiError(
      `No account is configured for ${receivableKey}. Set it in Accounting settings before paying ${obligation.kind}s out.`,
      409
    );
  }

  const paidFrom = _trimmed(payload && payload.paidFrom) || "cash";
  if (!["cash", "bank"].includes(paidFrom)) {
    throw new ApiError("Money is paid out of cash or a bank account", 400);
  }
  const fundingId = _objectId(defaults[paidFrom]);
  if (!fundingId) {
    throw new ApiError(
      `No account is configured for ${paidFrom}. Set it in Accounting settings before paying ${obligation.kind}s out.`,
      409
    );
  }

  const [receivable, funding] = await Promise.all([
    Account.findOne({ companyId, _id: receivableId }),
    Account.findOne({ companyId, _id: fundingId }),
  ]);
  if (!receivable || !funding) {
    throw new ApiError(
      "A configured default account no longer exists. Check Accounting settings.",
      409
    );
  }

  const disbursedOn = _utcDay(
    (payload && payload.disbursedOn) || new Date(),
    "Disbursement date"
  );
  const total = decimal(obligation.principal).plus(decimal(obligation.interestAmount));

  const { entry, replayed } = await journalService.postAutomatic(
    companyId,
    {
      operation: `${obligation.kind}.disburse`,
      reference: String(obligation._id),
      payload: {
        date: disbursedOn,
        memo:
          _trimmed(payload && payload.memo) ||
          `${obligation.kind === "loan" ? "Employee loan" : "Salary advance"}${
            obligation.reference ? ` ${obligation.reference}` : ""
          }`,
        kind: "automatic",
        source: { type: obligation.kind, id: String(obligation._id) },
        lines: [
          {
            accountId: String(receivable._id),
            debit: total.toString(),
            currency: obligation.currency,
            memo: "Receivable from employee",
          },
          {
            accountId: String(funding._id),
            credit: total.toString(),
            currency: obligation.currency,
            memo: paidFrom === "cash" ? "Paid in cash" : "Paid by bank transfer",
          },
        ],
      },
    },
    actorId
  );

  const precision = Number(settings.currencyPrecision) >= 0 ? Number(settings.currencyPrecision) : 2;

  const updated = await withTransaction(async (session) => {
    const options = session ? { session } : {};

    const schedule = buildSchedule({
      totalPayable: total.toString(),
      installmentCount: obligation.installmentCount,
      installmentAmount: obligation.installmentAmount,
      recoveryMethod: obligation.recoveryMethod,
      startsOn: obligation.recoveryStartsOn || disbursedOn,
      precision,
    });

    return Obligation.findOneAndUpdate(
      { companyId, _id: obligation._id },
      {
        $set: {
          status: "disbursed",
          disbursedOn,
          journalEntryId: entry._id,
          schedule,
          outstanding: total.minus(decimal(obligation.totalRepaid)).toDecimal128(),
          updatedBy: actorId ? String(actorId) : null,
        },
      },
      { new: true, ...options }
    );
  });

  await audit.record({
    companyId,
    actorId,
    action: obligation.kind === "loan" ? "loan.disbursed" : "advance.disbursed",
    targetType: obligation.kind,
    targetId: obligation._id,
    before: { status: "approved" },
    after: {
      status: "disbursed",
      journalEntry: entry.number,
      amount: total.toString(),
      paidFrom,
      replayed,
    },
  });

  return { obligation: updated, entry, replayed };
};

/**
 * Records money coming back.
 *
 * Over-recovery is refused with both figures named, and the installments are
 * marked off in order so "which installments are still open?" has an answer
 * that does not need reconstructing.
 */
const recordRepayment = async (companyId, obligationId, payload, actorId) => {
  const obligation = await get(companyId, obligationId);

  if (!obligation.isRecoverable()) {
    throw new ApiError(
      `A ${obligation.kind} that is ${obligation.status} cannot take a repayment`,
      409
    );
  }

  const amount = _amount(payload.amount, "The repayment");
  if (amount.isZero()) {
    throw new ApiError("A repayment has to be greater than zero", 400);
  }

  const outstanding = decimal(obligation.outstanding);
  if (amount.compare(outstanding) > 0) {
    throw new ApiError(
      `This repayment of ${amount.toString()} is more than the ${outstanding.toString()} still outstanding`,
      400
    );
  }

  const on = _utcDay(payload.on || new Date(), "Repayment date");
  const source = _trimmed(payload.source) || "cash";
  if (!["payroll", "cash", "bank", "waiver", "adjustment"].includes(source)) {
    throw new ApiError(`${source} is not a repayment source`, 400);
  }

  // Mark installments off in order, so the schedule stays readable.
  let left = amount;
  const schedule = obligation.schedule.map((installment) => {
    if (!left.isPositive() || installment.status === "paid" || installment.status === "waived") {
      return installment;
    }
    const due = decimal(installment.amount).minus(decimal(installment.paidAmount));
    const applied = left.compare(due) >= 0 ? due : left;
    left = left.minus(applied);
    const paidAmount = decimal(installment.paidAmount).plus(applied);
    return {
      ...(installment.toObject ? installment.toObject() : installment),
      paidAmount: paidAmount.toDecimal128(),
      status: paidAmount.compare(decimal(installment.amount)) >= 0 ? "paid" : "partial",
      payrollItemId: _objectId(payload.payrollItemId) || installment.payrollItemId || null,
    };
  });

  const totalRepaid = decimal(obligation.totalRepaid).plus(amount);
  const remaining = outstanding.minus(amount);
  const settled = remaining.isZero();

  const updated = await Obligation.findOneAndUpdate(
    { companyId, _id: obligation._id, status: "disbursed" },
    {
      $set: {
        schedule,
        totalRepaid: totalRepaid.toDecimal128(),
        outstanding: remaining.toDecimal128(),
        status: settled ? "settled" : "disbursed",
        settledOn: settled ? on : null,
        updatedBy: actorId ? String(actorId) : null,
      },
      $push: {
        repayments: {
          on,
          amount: amount.toDecimal128(),
          source,
          reference: _trimmed(payload.reference),
          journalEntryId: _objectId(payload.journalEntryId),
          recordedBy: actorId ? String(actorId) : null,
          note: _trimmed(payload.note),
        },
      },
    },
    { new: true }
  );

  if (!updated) {
    // The status filter is the lock: two simultaneous repayments cannot both
    // apply, and the second one is told why rather than overwriting.
    throw new ApiError(
      "This loan changed while the repayment was being recorded. Read it again and retry.",
      409
    );
  }

  await audit.record({
    companyId,
    actorId,
    action: obligation.kind === "loan" ? "loan.repaymentRecorded" : "advance.recovered",
    targetType: obligation.kind,
    targetId: obligation._id,
    before: { outstanding: outstanding.toString(), status: obligation.status },
    after: {
      outstanding: remaining.toString(),
      status: updated.status,
      repayment: amount.toString(),
      source,
    },
  });

  return updated;
};

/**
 * What one employee still owes, by kind.
 *
 * Read by the payroll engine in Phase 3 to decide what to deduct, and by the
 * employee screen to show it.
 */
const outstandingFor = async (companyId, userId) => {
  const open = await Obligation.find({
    companyId,
    userId,
    status: "disbursed",
  });

  const byKind = { loan: decimal("0"), advance: decimal("0") };
  for (const obligation of open) {
    byKind[obligation.kind] = byKind[obligation.kind].plus(
      decimal(obligation.outstanding)
    );
  }

  return {
    loans: byKind.loan.toString(),
    advances: byKind.advance.toString(),
    total: byKind.loan.plus(byKind.advance).toString(),
    items: open,
  };
};

module.exports = {
  list,
  get,
  create,
  update,
  approve,
  cancel,
  disburse,
  recordRepayment,
  outstandingFor,
  buildSchedule,
};
