const mongoose = require("mongoose");

const Component = require("../models/salaryComponentModel");
const Structure = require("../models/salaryStructureModel");
const Revision = require("../models/salaryRevisionModel");
const Profile = require("../models/employeeFinancialProfileModel");
const Account = require("../models/chartOfAccountModel");
const currencyService = require("./currencyService");
const employeeService = require("./employeeFinanceService");
const audit = require("./accountingAuditService");
const { withTransaction } = require("./withTransaction");
const ApiError = require("../../../utils/apiError");
const { decimal, sum } = require("../money");
const {
  COMPONENT_KINDS,
  COMPONENT_CALCULATIONS,
  REVISION_REASONS,
} = require("../accountingConstants");

/**
 * Salary components, the structures built from them, and every employee's
 * salary history.
 *
 * The rule the whole file is arranged around: **a salary is written once.**
 * `recordRevision` appends; nothing updates. A raise, a promotion and a
 * corrected typo are all new revisions, each with its own effective date and
 * reason, and the model refuses a save that modifies an existing one. The
 * profile's `current*` fields are a cache of the latest revision, rebuilt
 * from the chain, so losing them loses nothing.
 *
 * The second rule: **a stated figure is never recomputed.** A revision copies
 * each component's code, name, kind, calculation and flags as they stood.
 * Renaming "Transport allowance" next year must not rewrite what was paid
 * last year, and reprinting an old slip must not need this year's component
 * definitions to still exist.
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

// ── Components ──────────────────────────────────────────────────────────────

const listComponents = ({ companyId, includeInactive = false, kind = null }) => {
  const filter = { companyId };
  if (!includeInactive) filter.isActive = true;
  const wanted = _trimmed(kind);
  if (wanted) {
    if (!COMPONENT_KINDS.includes(wanted)) {
      throw new ApiError(`${wanted} is not a component kind`, 400);
    }
    filter.kind = wanted;
  }
  return Component.find(filter).sort({ sortOrder: 1, name: 1 });
};

const getComponent = async (companyId, componentId) => {
  const component = await Component.findOne({ companyId, _id: componentId });
  if (!component) throw new ApiError("Salary component not found", 404);
  return component;
};

const _assertPostableAccount = async (companyId, accountId) => {
  const id = _objectId(accountId);
  if (!id) return null;
  const account = await Account.findOne({ companyId, _id: id });
  if (!account) throw new ApiError("That account does not exist", 400);
  if (!account.isPostable) {
    throw new ApiError(
      `${account.code} ${account.name} is a heading and cannot take postings. Choose an account that accepts journal lines.`,
      400
    );
  }
  return account._id;
};

const _readAmount = (value, field, { allowNegative = false } = {}) => {
  if (value === undefined || value === null || value === "") return null;
  const amount = decimal(String(value));
  if (!allowNegative && amount.isNegative()) {
    throw new ApiError(`${field} cannot be negative`, 400);
  }
  return amount;
};

const createComponent = async (companyId, payload, actorId) => {
  const code = _trimmed(payload.code);
  const name = _trimmed(payload.name);
  if (!code) throw new ApiError("A component code is required", 400);
  if (!name) throw new ApiError("A component name is required", 400);

  const kind = _trimmed(payload.kind);
  if (!COMPONENT_KINDS.includes(kind)) {
    throw new ApiError(
      `A component is an earning, a deduction or an employer contribution (got ${kind || "nothing"})`,
      400
    );
  }

  const calculation = _trimmed(payload.calculation) || "fixed";
  if (!COMPONENT_CALCULATIONS.includes(calculation)) {
    throw new ApiError(`${calculation} is not a calculation this engine knows`, 400);
  }

  const clash = await Component.findOne({ companyId, code });
  if (clash) throw new ApiError(`Component code ${code} is already used`, 409);

  const isBasic = Boolean(payload.isBasic);
  if (isBasic) {
    if (kind !== "earning") {
      throw new ApiError("The basic component has to be an earning", 400);
    }
    const existing = await Component.findOne({ companyId, isBasic: true });
    if (existing) {
      throw new ApiError(
        `${existing.name} is already this company's basic component. A percentage of basic has to resolve to one thing.`,
        409
      );
    }
  }

  const component = await Component.create({
    companyId,
    code,
    name,
    alternateName: _trimmed(payload.alternateName),
    kind,
    calculation,
    defaultValue: (_readAmount(payload.defaultValue, "Default value") || null)?.toDecimal128() ?? null,
    isTaxable: Boolean(payload.isTaxable),
    isProratable: payload.isProratable === undefined ? true : Boolean(payload.isProratable),
    isPartOfOvertimeBase: Boolean(payload.isPartOfOvertimeBase),
    isPartOfEndOfServiceBase: Boolean(payload.isPartOfEndOfServiceBase),
    accountId: await _assertPostableAccount(companyId, payload.accountId),
    sortOrder: Number.isFinite(Number(payload.sortOrder)) ? Number(payload.sortOrder) : 100,
    isBasic,
    isActive: payload.isActive === undefined ? true : Boolean(payload.isActive),
    createdBy: actorId ? String(actorId) : null,
  });

  await audit.record({
    companyId,
    actorId,
    action: "salaryComponent.created",
    targetType: "salaryComponent",
    targetId: component._id,
    after: { code, name, kind, calculation, isBasic },
  });

  return component;
};

const updateComponent = async (companyId, componentId, payload, actorId) => {
  const component = await getComponent(companyId, componentId);
  const before = {
    code: component.code,
    name: component.name,
    kind: component.kind,
    calculation: component.calculation,
    isTaxable: component.isTaxable,
    isActive: component.isActive,
  };

  if (payload.code !== undefined) {
    const code = _trimmed(payload.code);
    if (!code) throw new ApiError("A component code is required", 400);
    if (code !== component.code) {
      const clash = await Component.findOne({ companyId, code });
      if (clash) throw new ApiError(`Component code ${code} is already used`, 409);
      component.code = code;
    }
  }

  if (payload.name !== undefined) {
    const name = _trimmed(payload.name);
    if (!name) throw new ApiError("A component name is required", 400);
    component.name = name;
  }

  if (payload.alternateName !== undefined) {
    component.alternateName = _trimmed(payload.alternateName);
  }

  if (payload.kind !== undefined) {
    const kind = _trimmed(payload.kind);
    if (!COMPONENT_KINDS.includes(kind)) {
      throw new ApiError(`${kind} is not a component kind`, 400);
    }
    if (kind !== component.kind && component.isReferenced) {
      // An earning that becomes a deduction would silently flip the sign of
      // every salary already built on it.
      throw new ApiError(
        `${component.name} is already used in a salary structure or an employee's salary, so it cannot change between earning and deduction. Deactivate it and add a new component instead.`,
        409
      );
    }
    component.kind = kind;
  }

  if (payload.calculation !== undefined) {
    const calculation = _trimmed(payload.calculation);
    if (!COMPONENT_CALCULATIONS.includes(calculation)) {
      throw new ApiError(`${calculation} is not a calculation this engine knows`, 400);
    }
    component.calculation = calculation;
  }

  if (payload.defaultValue !== undefined) {
    const amount = _readAmount(payload.defaultValue, "Default value");
    component.defaultValue = amount ? amount.toDecimal128() : null;
  }

  if (payload.isTaxable !== undefined) component.isTaxable = Boolean(payload.isTaxable);
  if (payload.isProratable !== undefined) component.isProratable = Boolean(payload.isProratable);
  if (payload.isPartOfOvertimeBase !== undefined) {
    component.isPartOfOvertimeBase = Boolean(payload.isPartOfOvertimeBase);
  }
  if (payload.isPartOfEndOfServiceBase !== undefined) {
    component.isPartOfEndOfServiceBase = Boolean(payload.isPartOfEndOfServiceBase);
  }
  if (payload.accountId !== undefined) {
    component.accountId = await _assertPostableAccount(companyId, payload.accountId);
  }
  if (payload.sortOrder !== undefined && Number.isFinite(Number(payload.sortOrder))) {
    component.sortOrder = Number(payload.sortOrder);
  }

  if (payload.isBasic !== undefined && Boolean(payload.isBasic) !== component.isBasic) {
    if (payload.isBasic) {
      if (component.kind !== "earning") {
        throw new ApiError("The basic component has to be an earning", 400);
      }
      await Component.updateMany(
        { companyId, isBasic: true },
        { $set: { isBasic: false } }
      );
      component.isBasic = true;
    } else {
      component.isBasic = false;
    }
  }

  if (payload.isActive !== undefined) component.isActive = Boolean(payload.isActive);

  component.updatedBy = actorId ? String(actorId) : null;
  await component.save();

  await audit.record({
    companyId,
    actorId,
    action: component.isActive ? "salaryComponent.updated" : "salaryComponent.deactivated",
    targetType: "salaryComponent",
    targetId: component._id,
    before,
    after: {
      code: component.code,
      name: component.name,
      kind: component.kind,
      calculation: component.calculation,
      isTaxable: component.isTaxable,
      isActive: component.isActive,
    },
  });

  return component;
};

const deleteComponent = async (companyId, componentId, actorId) => {
  const component = await getComponent(companyId, componentId);

  if (component.isReferenced) {
    throw new ApiError(
      `${component.name} is part of a salary structure or an employee's salary history and cannot be deleted. Deactivate it instead.`,
      409
    );
  }

  await Component.deleteOne({ companyId, _id: component._id });

  await audit.record({
    companyId,
    actorId,
    action: "salaryComponent.deactivated",
    targetType: "salaryComponent",
    targetId: component._id,
    before: { code: component.code, name: component.name },
    note: "deleted while unreferenced",
  });

  return { deleted: true };
};

// ── Structures ──────────────────────────────────────────────────────────────

const listStructures = ({ companyId, includeInactive = false }) => {
  const filter = { companyId };
  if (!includeInactive) filter.isActive = true;
  return Structure.find(filter).sort({ name: 1 });
};

const getStructure = async (companyId, structureId) => {
  const structure = await Structure.findOne({ companyId, _id: structureId });
  if (!structure) throw new ApiError("Salary structure not found", 404);
  return structure;
};

/**
 * Validates and normalizes the lines of a structure.
 *
 * Every line has to name a component of this company, and a line whose
 * calculation needs a value has to carry one: a `fixed` line with no amount
 * is not "zero", it is a structure nobody finished writing, and payroll would
 * otherwise pay the zero.
 */
const _readStructureLines = async (companyId, lines) => {
  if (!Array.isArray(lines) || lines.length === 0) {
    throw new ApiError("A salary structure needs at least one component", 400);
  }

  const seen = new Set();
  const normalized = [];

  for (const line of lines) {
    const componentId = _objectId(line && line.componentId);
    if (!componentId) throw new ApiError("Every structure line names a component", 400);
    if (seen.has(componentId)) {
      throw new ApiError("The same component is listed twice in this structure", 400);
    }
    seen.add(componentId);

    const component = await getComponent(companyId, componentId);
    if (!component.isActive) {
      throw new ApiError(
        `${component.name} is not active and cannot be added to a structure`,
        400
      );
    }

    const calculation = _trimmed(line.calculation) || null;
    if (calculation && !COMPONENT_CALCULATIONS.includes(calculation)) {
      throw new ApiError(`${calculation} is not a calculation this engine knows`, 400);
    }

    const effective = calculation || component.calculation;
    const value = _readAmount(line.value, `${component.name} value`);

    if (effective !== "formulaFree" && value === null && component.defaultValue === null) {
      throw new ApiError(
        `${component.name} needs a value: its calculation is "${effective}" and neither the structure line nor the component has one.`,
        400
      );
    }

    normalized.push({
      componentId: component._id,
      value: value ? value.toDecimal128() : component.defaultValue,
      calculation,
      sortOrder: Number.isFinite(Number(line.sortOrder))
        ? Number(line.sortOrder)
        : component.sortOrder,
    });
  }

  return normalized.sort((left, right) => left.sortOrder - right.sortOrder);
};

const createStructure = async (companyId, payload, actorId) => {
  const code = _trimmed(payload.code);
  const name = _trimmed(payload.name);
  if (!code) throw new ApiError("A structure code is required", 400);
  if (!name) throw new ApiError("A structure name is required", 400);

  const clash = await Structure.findOne({ companyId, code });
  if (clash) throw new ApiError(`Structure code ${code} is already used`, 409);

  const currency = _trimmed(payload.currency).toUpperCase();
  await currencyService.assertUsable(companyId, currency);

  const lines = await _readStructureLines(companyId, payload.lines);

  const structure = await Structure.create({
    companyId,
    code,
    name,
    alternateName: _trimmed(payload.alternateName),
    currency,
    lines,
    isActive: payload.isActive === undefined ? true : Boolean(payload.isActive),
    createdBy: actorId ? String(actorId) : null,
  });

  await Component.updateMany(
    { companyId, _id: { $in: lines.map((line) => line.componentId) } },
    { $set: { isReferenced: true } }
  );

  await audit.record({
    companyId,
    actorId,
    action: "salaryStructure.created",
    targetType: "salaryStructure",
    targetId: structure._id,
    after: { code, name, currency, lines: lines.length },
  });

  return structure;
};

const updateStructure = async (companyId, structureId, payload, actorId) => {
  const structure = await getStructure(companyId, structureId);
  const before = {
    code: structure.code,
    name: structure.name,
    currency: structure.currency,
    lines: structure.lines.length,
    isActive: structure.isActive,
  };

  if (payload.code !== undefined) {
    const code = _trimmed(payload.code);
    if (!code) throw new ApiError("A structure code is required", 400);
    if (code !== structure.code) {
      const clash = await Structure.findOne({ companyId, code });
      if (clash) throw new ApiError(`Structure code ${code} is already used`, 409);
      structure.code = code;
    }
  }

  if (payload.name !== undefined) {
    const name = _trimmed(payload.name);
    if (!name) throw new ApiError("A structure name is required", 400);
    structure.name = name;
  }

  if (payload.alternateName !== undefined) {
    structure.alternateName = _trimmed(payload.alternateName);
  }

  if (payload.currency !== undefined) {
    const currency = _trimmed(payload.currency).toUpperCase();
    await currencyService.assertUsable(companyId, currency);
    if (currency !== structure.currency && structure.isReferenced) {
      throw new ApiError(
        `${structure.name} is already assigned to employees in ${structure.currency}. Create a new structure in ${currency} rather than restating this one, so their history stays readable.`,
        409
      );
    }
    structure.currency = currency;
  }

  if (payload.lines !== undefined) {
    const lines = await _readStructureLines(companyId, payload.lines);
    structure.lines = lines;
    await Component.updateMany(
      { companyId, _id: { $in: lines.map((line) => line.componentId) } },
      { $set: { isReferenced: true } }
    );
  }

  if (payload.isActive !== undefined) structure.isActive = Boolean(payload.isActive);

  structure.updatedBy = actorId ? String(actorId) : null;
  await structure.save();

  await audit.record({
    companyId,
    actorId,
    action: structure.isActive ? "salaryStructure.updated" : "salaryStructure.deactivated",
    targetType: "salaryStructure",
    targetId: structure._id,
    before,
    after: {
      code: structure.code,
      name: structure.name,
      currency: structure.currency,
      lines: structure.lines.length,
      isActive: structure.isActive,
    },
  });

  return structure;
};

const deleteStructure = async (companyId, structureId, actorId) => {
  const structure = await getStructure(companyId, structureId);

  if (structure.isReferenced) {
    throw new ApiError(
      `${structure.name} is named by at least one employee's salary history and cannot be deleted. Deactivate it instead.`,
      409
    );
  }

  await Structure.deleteOne({ companyId, _id: structure._id });

  await audit.record({
    companyId,
    actorId,
    action: "salaryStructure.deactivated",
    targetType: "salaryStructure",
    targetId: structure._id,
    before: { code: structure.code, name: structure.name },
    note: "deleted while unreferenced",
  });

  return { deleted: true };
};

/** A structure with its component details filled in, for a preview screen. */
const describeStructure = async (companyId, structureId) => {
  const structure = await getStructure(companyId, structureId);
  const components = await Component.find({
    companyId,
    _id: { $in: structure.lines.map((line) => line.componentId) },
  });
  const byId = new Map(components.map((component) => [String(component._id), component]));

  const lines = structure.lines.map((line) => {
    const component = byId.get(String(line.componentId));
    return {
      componentId: String(line.componentId),
      code: component ? component.code : "",
      name: component ? component.name : "(deleted component)",
      kind: component ? component.kind : "earning",
      calculation: line.calculation || (component ? component.calculation : "fixed"),
      value: line.value === null || line.value === undefined ? null : String(line.value),
      isTaxable: component ? component.isTaxable : false,
      isProratable: component ? component.isProratable : true,
      sortOrder: line.sortOrder,
    };
  });

  const plain = structure.toJSON();
  plain.lines = lines;
  return plain;
};

// ── Revisions: the salary itself ────────────────────────────────────────────

/**
 * Builds the revision lines from either a structure or an explicit list.
 *
 * Copying the component's name and flags onto the line is the point: this is
 * what makes the revision readable years later, and what stops a component
 * edit from rewriting history.
 */
const _buildRevisionLines = async (companyId, { structure, lines }) => {
  const source = structure
    ? structure.lines.map((line) => ({
        componentId: line.componentId,
        value: line.value,
        calculation: line.calculation,
        sortOrder: line.sortOrder,
      }))
    : await _readStructureLines(companyId, lines);

  const components = await Component.find({
    companyId,
    _id: { $in: source.map((line) => line.componentId) },
  });
  const byId = new Map(components.map((component) => [String(component._id), component]));

  const built = [];
  for (const line of source) {
    const component = byId.get(String(line.componentId));
    if (!component) {
      throw new ApiError(
        "A component in this salary no longer exists. Rebuild the structure before assigning it.",
        409
      );
    }

    const calculation = line.calculation || component.calculation;
    const value =
      line.value === null || line.value === undefined
        ? component.defaultValue
        : line.value;

    if (calculation !== "formulaFree" && (value === null || value === undefined)) {
      throw new ApiError(
        `${component.name} has no value, and its calculation needs one`,
        400
      );
    }

    built.push({
      componentId: component._id,
      code: component.code,
      name: component.name,
      kind: component.kind,
      calculation,
      value: value === null || value === undefined ? decimal("0").toDecimal128() : value,
      isTaxable: component.isTaxable,
      isProratable: component.isProratable,
      isPartOfOvertimeBase: component.isPartOfOvertimeBase,
      isPartOfEndOfServiceBase: component.isPartOfEndOfServiceBase,
      sortOrder: line.sortOrder === undefined ? component.sortOrder : line.sortOrder,
    });
  }

  return built.sort((left, right) => left.sortOrder - right.sortOrder);
};

/**
 * The gross a revision states, and whether that figure is the whole salary.
 *
 * Only `fixed` earnings can be added up without a payroll run's inputs. A
 * revision that also carries a percentage or a per-day component is reported
 * as incomplete rather than understated — a number that silently omits part
 * of somebody's pay is worse than an honest "this is the fixed part".
 */
const _computeGross = (lines) => {
  const fixedEarnings = lines.filter(
    (line) => line.kind === "earning" && line.calculation === "fixed"
  );
  const others = lines.filter(
    (line) => line.kind === "earning" && line.calculation !== "fixed"
  );

  return {
    gross: sum(fixedEarnings.map((line) => decimal(line.value))).toDecimal128(),
    grossIsComplete: others.length === 0,
  };
};

const revisionsFor = ({ companyId, userId, limit = 50, skip = 0 }) =>
  Promise.all([
    Revision.find({ companyId, userId })
      .sort({ effectiveFrom: -1 })
      .skip(skip)
      .limit(limit),
    Revision.countDocuments({ companyId, userId }),
  ]).then(([items, total]) => ({ items, total }));

/** The revision in force on `date`, or null when the employee had none yet. */
const revisionOn = (companyId, userId, date) =>
  Revision.findOne({
    companyId,
    userId,
    effectiveFrom: { $lte: _utcDay(date, "Date") },
  }).sort({ effectiveFrom: -1 });

/**
 * Records a new salary for an employee.
 *
 * Appends a revision and updates the profile's cached pointer in one
 * transaction, so a reader never sees a profile pointing at a revision that
 * is not there — or a revision chain whose newest entry the profile does not
 * know about.
 */
const recordRevision = async (companyId, payload, actorId) => {
  const profileId = _objectId(payload.profileId);
  const userId = _objectId(payload.userId);
  if (!profileId && !userId) {
    throw new ApiError("An employee has to be named", 400);
  }

  const profile = profileId
    ? await employeeService.getById(companyId, profileId)
    : await employeeService.findByUser(companyId, userId);
  if (!profile) throw new ApiError("Employee financial profile not found", 404);

  const effectiveFrom = _utcDay(payload.effectiveFrom, "Effective date");

  const reason = _trimmed(payload.reason);
  if (!REVISION_REASONS.includes(reason)) {
    throw new ApiError(
      `A salary change needs a reason (one of: ${REVISION_REASONS.join(", ")})`,
      400
    );
  }

  const structureId = _objectId(payload.structureId);
  const structure = structureId ? await getStructure(companyId, structureId) : null;
  if (structure && !structure.isActive) {
    throw new ApiError(`${structure.name} is not active`, 400);
  }

  if (!structure && !Array.isArray(payload.lines)) {
    throw new ApiError(
      "A salary is either a structure or an explicit list of components",
      400
    );
  }

  const currency = structure
    ? structure.currency
    : _trimmed(payload.currency).toUpperCase() || profile.currency;
  await currencyService.assertUsable(companyId, currency);

  if (currency !== profile.currency) {
    throw new ApiError(
      `This employee is paid in ${profile.currency}, and this salary is stated in ${currency}. Change the profile's currency first, or choose a structure in ${profile.currency}.`,
      400
    );
  }

  const clash = await Revision.findOne({
    companyId,
    userId: profile.userId,
    effectiveFrom,
  });
  if (clash) {
    throw new ApiError(
      `This employee already has a salary effective ${effectiveFrom
        .toISOString()
        .slice(0, 10)}. Choose another date, or correct that revision with a later one.`,
      409
    );
  }

  const lines = await _buildRevisionLines(companyId, {
    structure,
    lines: payload.lines,
  });
  const { gross, grossIsComplete } = _computeGross(lines);

  const previous = await Revision.findOne({ companyId, userId: profile.userId })
    .sort({ effectiveFrom: -1 })
    .select("_id gross effectiveFrom");

  const revision = await withTransaction(async (session) => {
    const options = session ? { session } : {};

    const [created] = await Revision.create(
      [
        {
          companyId,
          userId: profile.userId,
          profileId: profile._id,
          effectiveFrom,
          structureId: structure ? structure._id : null,
          structureCode: structure ? structure.code : "",
          structureName: structure ? structure.name : "",
          currency,
          lines,
          gross,
          grossIsComplete,
          reason,
          note: _trimmed(payload.note),
          previousGross: previous ? previous.gross : null,
          previousRevisionId: previous ? previous._id : null,
          recordedBy: actorId ? String(actorId) : null,
        },
      ],
      options
    );

    // The profile caches the *latest* revision, which is not necessarily the
    // one just written: back-dating a correction must not make the profile
    // claim an old salary is current.
    const latest = await Revision.findOne({ companyId, userId: profile.userId })
      .sort({ effectiveFrom: -1 })
      .select("_id structureId gross effectiveFrom")
      .session(session || null);

    await Profile.updateOne(
      { companyId, _id: profile._id },
      {
        $set: {
          currentRevisionId: latest ? latest._id : created._id,
          currentStructureId: latest ? latest.structureId : null,
          currentGross: latest ? latest.gross : gross,
          currentEffectiveFrom: latest ? latest.effectiveFrom : effectiveFrom,
          updatedBy: actorId ? String(actorId) : null,
        },
      },
      options
    );

    await Component.updateMany(
      { companyId, _id: { $in: lines.map((line) => line.componentId) } },
      { $set: { isReferenced: true } },
      options
    );

    if (structure) {
      await Structure.updateOne(
        { companyId, _id: structure._id, isReferenced: false },
        { $set: { isReferenced: true } },
        options
      );
    }

    return created;
  });

  await audit.record({
    companyId,
    actorId,
    action: "salaryRevision.recorded",
    targetType: "salaryRevision",
    targetId: revision._id,
    before: previous
      ? { gross: String(previous.gross), effectiveFrom: previous.effectiveFrom }
      : null,
    after: {
      userId: String(profile.userId),
      effectiveFrom: effectiveFrom.toISOString(),
      gross: String(gross),
      grossIsComplete,
      currency,
      reason,
      structure: structure ? structure.code : null,
    },
    note: _trimmed(payload.note),
  });

  return revision;
};

module.exports = {
  listComponents,
  getComponent,
  createComponent,
  updateComponent,
  deleteComponent,
  listStructures,
  getStructure,
  describeStructure,
  createStructure,
  updateStructure,
  deleteStructure,
  revisionsFor,
  revisionOn,
  recordRevision,
  _computeGross,
  _buildRevisionLines,
};
