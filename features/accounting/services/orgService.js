const mongoose = require("mongoose");

const Branch = require("../models/branchModel");
const Department = require("../models/departmentModel");
const HolidayCalendar = require("../models/holidayCalendarModel");
const audit = require("./accountingAuditService");
const ApiError = require("../../../utils/apiError");

/**
 * Branches, departments and holiday calendars: the company's own structure.
 *
 * These are the dimensions everything else is reported by, so two rules run
 * through the whole file:
 *
 *  1. **A referenced record is deactivated, never deleted.** The moment a
 *     journal line, an employee profile or a budget names a branch, deleting
 *     it would orphan figures that are already in the books. This is the same
 *     rule the chart of accounts follows, and `isReferenced` is the same kind
 *     of flag as `hasPostedEntries`.
 *  2. **The four departments the client already navigates by are seeded with
 *     the codes the client already uses** — `operations`, `management`,
 *     `external-activities`, `marketing` — and marked `isSystem`. A company
 *     may rename them; nothing may remove them, because the client's
 *     navigation resolves those codes.
 */

const _trimmed = (value) => String(value === undefined || value === null ? "" : value).trim();

const _objectId = (value) => {
  const raw = _trimmed(value);
  return mongoose.Types.ObjectId.isValid(raw) ? raw : null;
};

/** The four the Flutter `DepartmentType` enum already knows, in its order. */
const SYSTEM_DEPARTMENTS = Object.freeze([
  { code: "operations", name: "Operations" },
  { code: "management", name: "Management" },
  { code: "external-activities", name: "External activities" },
  { code: "marketing", name: "Marketing" },
]);

// ── Branches ────────────────────────────────────────────────────────────────

const listBranches = ({ companyId, includeInactive = false }) => {
  const filter = { companyId };
  if (!includeInactive) filter.isActive = true;
  return Branch.find(filter).sort({ isHeadOffice: -1, name: 1 });
};

const getBranch = async (companyId, branchId) => {
  const branch = await Branch.findOne({ companyId, _id: branchId });
  if (!branch) throw new ApiError("Branch not found", 404);
  return branch;
};

const createBranch = async (companyId, payload, actorId) => {
  const code = _trimmed(payload.code).toUpperCase();
  const name = _trimmed(payload.name);
  if (!code) throw new ApiError("A branch code is required", 400);
  if (!name) throw new ApiError("A branch name is required", 400);

  const clash = await Branch.findOne({ companyId, code });
  if (clash) {
    throw new ApiError(`Branch code ${code} is already used`, 409);
  }

  const isHeadOffice = Boolean(payload.isHeadOffice);
  if (isHeadOffice) await _clearHeadOffice(companyId);

  const branch = await Branch.create({
    companyId,
    code,
    name,
    alternateName: _trimmed(payload.alternateName),
    address: _trimmed(payload.address),
    phone: _trimmed(payload.phone),
    isHeadOffice,
    isActive: payload.isActive === undefined ? true : Boolean(payload.isActive),
    createdBy: actorId ? String(actorId) : null,
  });

  await audit.record({
    companyId,
    actorId,
    action: "branch.created",
    targetType: "branch",
    targetId: branch._id,
    after: { code, name, isHeadOffice },
  });

  return branch;
};

const updateBranch = async (companyId, branchId, payload, actorId) => {
  const branch = await getBranch(companyId, branchId);
  const before = {
    code: branch.code,
    name: branch.name,
    isHeadOffice: branch.isHeadOffice,
    isActive: branch.isActive,
  };

  if (payload.code !== undefined) {
    const code = _trimmed(payload.code).toUpperCase();
    if (!code) throw new ApiError("A branch code is required", 400);
    if (code !== branch.code) {
      const clash = await Branch.findOne({ companyId, code });
      if (clash) throw new ApiError(`Branch code ${code} is already used`, 409);
      branch.code = code;
    }
  }

  if (payload.name !== undefined) {
    const name = _trimmed(payload.name);
    if (!name) throw new ApiError("A branch name is required", 400);
    branch.name = name;
  }

  if (payload.alternateName !== undefined) branch.alternateName = _trimmed(payload.alternateName);
  if (payload.address !== undefined) branch.address = _trimmed(payload.address);
  if (payload.phone !== undefined) branch.phone = _trimmed(payload.phone);

  if (payload.isHeadOffice !== undefined && Boolean(payload.isHeadOffice) !== branch.isHeadOffice) {
    if (payload.isHeadOffice) {
      await _clearHeadOffice(companyId);
      branch.isHeadOffice = true;
    } else {
      branch.isHeadOffice = false;
    }
  }

  if (payload.isActive !== undefined) {
    const active = Boolean(payload.isActive);
    if (!active && branch.isHeadOffice) {
      throw new ApiError(
        "The head office cannot be deactivated. Name another branch the head office first.",
        409
      );
    }
    branch.isActive = active;
  }

  branch.updatedBy = actorId ? String(actorId) : null;
  await branch.save();

  await audit.record({
    companyId,
    actorId,
    action: branch.isActive ? "branch.updated" : "branch.deactivated",
    targetType: "branch",
    targetId: branch._id,
    before,
    after: {
      code: branch.code,
      name: branch.name,
      isHeadOffice: branch.isHeadOffice,
      isActive: branch.isActive,
    },
  });

  return branch;
};

const _clearHeadOffice = (companyId) =>
  Branch.updateMany({ companyId, isHeadOffice: true }, { $set: { isHeadOffice: false } });

/**
 * Deletes a branch nothing references.
 *
 * A referenced branch is refused with the reason, rather than cascading: the
 * caller is told to deactivate it, which keeps every figure already filed
 * under it readable.
 */
const deleteBranch = async (companyId, branchId, actorId) => {
  const branch = await getBranch(companyId, branchId);

  if (branch.isReferenced) {
    throw new ApiError(
      `${branch.name} is used by records already in the books and cannot be deleted. Deactivate it instead.`,
      409
    );
  }

  await Branch.deleteOne({ _id: branch._id, companyId });

  await audit.record({
    companyId,
    actorId,
    action: "branch.deactivated",
    targetType: "branch",
    targetId: branch._id,
    before: { code: branch.code, name: branch.name },
    note: "deleted while unreferenced",
  });

  return { deleted: true };
};

/** Marks a branch referenced. Called by anything that stores a branch id. */
const markBranchReferenced = (companyId, branchId) => {
  const id = _objectId(branchId);
  if (!id) return Promise.resolve(null);
  return Branch.updateOne(
    { companyId, _id: id, isReferenced: false },
    { $set: { isReferenced: true } }
  );
};

// ── Departments ─────────────────────────────────────────────────────────────

const listDepartments = ({ companyId, includeInactive = false, branchId = null }) => {
  const filter = { companyId };
  if (!includeInactive) filter.isActive = true;
  const branch = _objectId(branchId);
  if (branch) filter.branchId = branch;
  return Department.find(filter).sort({ name: 1 });
};

const getDepartment = async (companyId, departmentId) => {
  const department = await Department.findOne({ companyId, _id: departmentId });
  if (!department) throw new ApiError("Department not found", 404);
  return department;
};

/**
 * Creates the four departments the client's navigation already uses.
 *
 * Idempotent: a company that already has them gets them back untouched, so
 * this can be called whenever the module is opened rather than only once.
 */
const seedSystemDepartments = async (companyId, actorId) => {
  const existing = await Department.find({ companyId }).select("code");
  const have = new Set(existing.map((department) => department.code));

  const created = [];
  for (const seed of SYSTEM_DEPARTMENTS) {
    if (have.has(seed.code)) continue;
    const department = await Department.create({
      companyId,
      code: seed.code,
      name: seed.name,
      isSystem: true,
      createdBy: actorId ? String(actorId) : null,
    });
    created.push(department);
  }

  if (created.length > 0) {
    await audit.record({
      companyId,
      actorId,
      action: "department.created",
      targetType: "department",
      targetId: companyId,
      after: { seeded: created.map((department) => department.code) },
      note: "system departments seeded",
    });
  }

  return { created: created.length, departments: await listDepartments({ companyId, includeInactive: true }) };
};

const createDepartment = async (companyId, payload, actorId) => {
  const code = _trimmed(payload.code);
  const name = _trimmed(payload.name);
  if (!code) throw new ApiError("A department code is required", 400);
  if (!name) throw new ApiError("A department name is required", 400);

  const clash = await Department.findOne({ companyId, code });
  if (clash) throw new ApiError(`Department code ${code} is already used`, 409);

  const parentId = _objectId(payload.parentId);
  let path = [];
  if (parentId) {
    const parent = await getDepartment(companyId, parentId);
    path = [...(parent.path || []), parent._id];
  }

  const branchId = _objectId(payload.branchId);
  if (branchId) await getBranch(companyId, branchId);

  const department = await Department.create({
    companyId,
    code,
    name,
    alternateName: _trimmed(payload.alternateName),
    parentId: parentId || null,
    path,
    branchId: branchId || null,
    headUserId: _objectId(payload.headUserId),
    isActive: payload.isActive === undefined ? true : Boolean(payload.isActive),
    createdBy: actorId ? String(actorId) : null,
  });

  if (branchId) await markBranchReferenced(companyId, branchId);

  await audit.record({
    companyId,
    actorId,
    action: "department.created",
    targetType: "department",
    targetId: department._id,
    after: { code, name, parentId, branchId },
  });

  return department;
};

const updateDepartment = async (companyId, departmentId, payload, actorId) => {
  const department = await getDepartment(companyId, departmentId);
  const before = {
    code: department.code,
    name: department.name,
    branchId: department.branchId,
    isActive: department.isActive,
  };

  if (payload.code !== undefined) {
    const code = _trimmed(payload.code);
    if (!code) throw new ApiError("A department code is required", 400);
    if (code !== department.code) {
      if (department.isSystem) {
        throw new ApiError(
          `${department.name} is one of the departments the application navigates by; its code cannot change. Rename it instead.`,
          409
        );
      }
      const clash = await Department.findOne({ companyId, code });
      if (clash) throw new ApiError(`Department code ${code} is already used`, 409);
      department.code = code;
    }
  }

  if (payload.name !== undefined) {
    const name = _trimmed(payload.name);
    if (!name) throw new ApiError("A department name is required", 400);
    department.name = name;
  }

  if (payload.alternateName !== undefined) {
    department.alternateName = _trimmed(payload.alternateName);
  }

  if (payload.branchId !== undefined) {
    const branchId = _objectId(payload.branchId);
    if (branchId) {
      await getBranch(companyId, branchId);
      await markBranchReferenced(companyId, branchId);
    }
    department.branchId = branchId || null;
  }

  if (payload.headUserId !== undefined) {
    department.headUserId = _objectId(payload.headUserId);
  }

  if (payload.isActive !== undefined) {
    const active = Boolean(payload.isActive);
    if (!active && department.isSystem) {
      throw new ApiError(
        `${department.name} is one of the departments the application navigates by and cannot be deactivated.`,
        409
      );
    }
    department.isActive = active;
  }

  department.updatedBy = actorId ? String(actorId) : null;
  await department.save();

  await audit.record({
    companyId,
    actorId,
    action: department.isActive ? "department.updated" : "department.deactivated",
    targetType: "department",
    targetId: department._id,
    before,
    after: {
      code: department.code,
      name: department.name,
      branchId: department.branchId,
      isActive: department.isActive,
    },
  });

  return department;
};

const deleteDepartment = async (companyId, departmentId, actorId) => {
  const department = await getDepartment(companyId, departmentId);

  if (department.isSystem) {
    throw new ApiError(
      `${department.name} is one of the departments the application navigates by and cannot be deleted.`,
      409
    );
  }
  if (department.isReferenced) {
    throw new ApiError(
      `${department.name} is used by records already in the books and cannot be deleted. Deactivate it instead.`,
      409
    );
  }

  const children = await Department.countDocuments({ companyId, parentId: department._id });
  if (children > 0) {
    throw new ApiError(
      `${department.name} has ${children} department(s) inside it. Move or remove those first.`,
      409
    );
  }

  await Department.deleteOne({ _id: department._id, companyId });

  await audit.record({
    companyId,
    actorId,
    action: "department.deactivated",
    targetType: "department",
    targetId: department._id,
    before: { code: department.code, name: department.name },
    note: "deleted while unreferenced",
  });

  return { deleted: true };
};

const markDepartmentReferenced = (companyId, departmentId) => {
  const id = _objectId(departmentId);
  if (!id) return Promise.resolve(null);
  return Department.updateOne(
    { companyId, _id: id, isReferenced: false },
    { $set: { isReferenced: true } }
  );
};

// ── Holiday calendars ───────────────────────────────────────────────────────

const listCalendars = ({ companyId, year = null, includeInactive = false }) => {
  const filter = { companyId };
  if (!includeInactive) filter.isActive = true;
  if (year) filter.year = Number(year);
  return HolidayCalendar.find(filter).sort({ year: -1, name: 1 });
};

const _normalizeDays = (days) => {
  const seen = new Set();
  const normalized = [];

  for (const day of Array.isArray(days) ? days : []) {
    const date = day && day.date ? new Date(day.date) : null;
    if (!date || Number.isNaN(date.getTime())) {
      throw new ApiError("Every holiday needs a valid date", 400);
    }
    const name = _trimmed(day.name);
    if (!name) throw new ApiError("Every holiday needs a name", 400);

    const utc = new Date(
      Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
    );
    const key = utc.toISOString();
    if (seen.has(key)) {
      throw new ApiError(
        `${utc.toISOString().slice(0, 10)} is listed twice in this calendar`,
        400
      );
    }
    seen.add(key);

    normalized.push({ date: utc, name, isHalfDay: Boolean(day.isHalfDay) });
  }

  return normalized.sort((left, right) => left.date - right.date);
};

const saveCalendar = async (companyId, payload, actorId) => {
  const year = Number(payload.year);
  if (!Number.isInteger(year) || year < 1970 || year > 9999) {
    throw new ApiError("A four-digit year is required", 400);
  }

  const branchId = _objectId(payload.branchId);
  if (branchId) await getBranch(companyId, branchId);

  const days = _normalizeDays(payload.days);
  const name = _trimmed(payload.name) || `${year}`;

  const existing = await HolidayCalendar.findOne({
    companyId,
    year,
    branchId: branchId || null,
  });

  if (existing) {
    const before = { days: existing.days.length, name: existing.name };
    existing.name = name;
    existing.days = days;
    if (payload.isActive !== undefined) existing.isActive = Boolean(payload.isActive);
    existing.updatedBy = actorId ? String(actorId) : null;
    await existing.save();

    await audit.record({
      companyId,
      actorId,
      action: "holidayCalendar.updated",
      targetType: "holidayCalendar",
      targetId: existing._id,
      before,
      after: { days: days.length, name },
    });

    return existing;
  }

  const calendar = await HolidayCalendar.create({
    companyId,
    year,
    name,
    branchId: branchId || null,
    days,
    isActive: payload.isActive === undefined ? true : Boolean(payload.isActive),
    createdBy: actorId ? String(actorId) : null,
  });

  if (branchId) await markBranchReferenced(companyId, branchId);

  await audit.record({
    companyId,
    actorId,
    action: "holidayCalendar.created",
    targetType: "holidayCalendar",
    targetId: calendar._id,
    after: { year, name, days: days.length },
  });

  return calendar;
};

/**
 * The calendar that governs `branchId` in `year`.
 *
 * A branch-specific calendar wins over the company-wide one, and a company
 * with neither gets null — which the work calendar reads as "no holidays
 * configured", not as "every day is a holiday".
 */
const calendarFor = async (companyId, year, branchId = null) => {
  const id = _objectId(branchId);
  if (id) {
    const specific = await HolidayCalendar.findOne({
      companyId,
      year: Number(year),
      branchId: id,
      isActive: true,
    });
    if (specific) return specific;
  }
  return HolidayCalendar.findOne({
    companyId,
    year: Number(year),
    branchId: null,
    isActive: true,
  });
};

module.exports = {
  SYSTEM_DEPARTMENTS,
  listBranches,
  getBranch,
  createBranch,
  updateBranch,
  deleteBranch,
  markBranchReferenced,
  listDepartments,
  getDepartment,
  seedSystemDepartments,
  createDepartment,
  updateDepartment,
  deleteDepartment,
  markDepartmentReferenced,
  listCalendars,
  saveCalendar,
  calendarFor,
};
