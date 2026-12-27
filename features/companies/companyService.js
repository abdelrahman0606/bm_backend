const mongoose = require("mongoose");
const Company = require("./companyModel");
const User = require("../users/userModel");
const ApiError = require("../../utils/apiError");
const engine = require("../../core/access/permissionEngine");
const { scopeEnforced } = require("../../core/access/accessConfig");
const { searchFilter, rankByRelevance } = require("../../core/search/textSearch");

/**
 * Whether `actor` may reach the company `id` for `action`.
 *
 * The creator always may — it is their company and the permission editor has
 * nothing to do with that. Anybody else needs a grant naming the company, or
 * the whole type. While scope enforcement is staged off this answers yes, so
 * accounts without grants keep working.
 */
const _mayReach = (actor, company, action) => {
  if (!company) return false;
  if (actor && actor.isMaster) return true;
  if (actor && actor.id && String(company.createdBy) === String(actor.id)) return true;

  // Check if user holds a company grant for this company (ignoring actions for view)
  const hasCompanyGrant = (actor?.permissions || []).some((p) => {
    if (!p || String(p.resourceType).trim().toLowerCase() !== "company") return false;
    const resId = String(p.resourceId || "").trim();
    return resId === "*" || resId.toLowerCase() === "all" || resId === String(company._id);
  });
  if (hasCompanyGrant && action === "view") return true;

  if (!scopeEnforced()) return true;
  return engine.can(actor, "company", action, String(company._id));
};

/**
 * The `ids` query parameter as a list of ObjectIds, or null when absent.
 *
 * Values that are not ObjectIds are dropped rather than cast, so a malformed
 * parameter narrows the result instead of failing the request.
 */
const _parseIds = (raw) => {
  if (raw === undefined || raw === null || raw === "") return null;
  const values = Array.isArray(raw) ? raw : String(raw).split(",");
  return values
    .map((value) => String(value).trim())
    .filter((value) => mongoose.Types.ObjectId.isValid(value));
};

const buildCompanyResponse = (company) => {
  return {
    _id: company._id,
    id: company.id,
    title: company.title,
    description: company.description,
    logo: company.logo,
    createdBy: company.createdBy,
    isPrimary: company.isPrimary,
    isDeleted: Boolean(company.isDeleted),
    index: company.index,
    createdAt: company.createdAt,
    updatedAt: company.updatedAt,
  };
};

/**
 * The position a newly created company goes at: one past the last one.
 *
 * `index` is required and is the order companies are listed in. A client
 * knows its own list and sends one; a caller that has no list — the
 * assistant's `create_company`, a script — has to be able to ask for the next
 * one rather than guess, because a duplicate or a gap shows up as a reordered
 * list for everybody.
 */
exports.nextCompanyIndex = async () => {
  const last = await Company.findOne().sort({ index: -1 }).select("index").lean();
  const highest = Number.isFinite(last?.index) ? last.index : -1;
  return highest + 1;
};

exports.createCompany = async (companyData, userId) => {
  const company = await Company.create({
    ...companyData,
    createdBy: userId,
  });
  return buildCompanyResponse(company);
};

exports.getCompanies = async (query = {}, userId, actor = null) => {
  const { page = 0, limit = 10, search } = query;
  const filter = {};

  // `$ne: true` rather than `false`: every company that already exists was
  // written before this field did, so the field is absent on all of them.
  // A `false` match would exclude the lot.
  //
  // On `filter` rather than in `conditions`, so the count below is filtered
  // the same way. A total that still counts retired companies offers pages
  // that come back short.
  filter.isDeleted = { $ne: true };

  // Every word somewhere in the name or the description, in any order, with
  // Arabic spellings treated as the same word and everything typed escaped
  // first. See core/search/textSearch.js for why each of those is needed.
  //
  // Collected rather than assigned: the scope conditions below also use
  // `$and`, and the two have to end up in the same one.
  const searchClause = search ? searchFilter(search, ["title", "description"]) : null;

  // Determine current user permissions & role
  let permissions = actor?.permissions;
  let userRole = actor?.role;

  if ((!permissions || permissions.length === 0) && userId) {
    const userDoc = await User.findById(userId).select("role permissions");
    if (userDoc) {
      userRole = userRole || userDoc.role;
      permissions = userDoc.permissions || [];
    }
  }

  const isMaster = Boolean(actor?.isMaster || userRole === "master");

  // Filter permissions where resourceType is "company" (without checking actions)
  const companyPermissions = (permissions || []).filter(
    (p) => p && String(p.resourceType).trim().toLowerCase() === "company"
  );

  const hasAllCompanies = companyPermissions.some((p) => {
    const resId = String(p.resourceId || "").trim();
    return resId === "*" || resId.toLowerCase() === "all" || resId === "";
  });

  const conditions = [];

  if (!hasAllCompanies) {
    if (companyPermissions.length > 0) {
      // User has specific company permissions -> get only these companies
      const allowedIds = [
        ...new Set(
          companyPermissions
            .map((p) => String(p.resourceId || "").trim())
            .filter((id) => mongoose.Types.ObjectId.isValid(id))
        ),
      ];
      conditions.push({ _id: { $in: allowedIds } });
    } else if (!isMaster) {
      // Non-master user with no company permissions sees nothing
      conditions.push({ _id: { $in: [] } });
    }
  }

  // The client may narrow the request to the ids it knows it may see.
  const requestedIds = _parseIds(query.ids);
  if (requestedIds !== null) {
    conditions.push({ _id: { $in: requestedIds } });
  }

  if (searchClause) {
    conditions.push(...searchClause.$and);
  }

  if (conditions.length > 0) {
    filter.$and = conditions;
  }

  const skip = page * limit;
  const size = parseInt(limit, 10);
  const total = await Company.countDocuments(filter);

  let rows;
  if (searchClause && total > 0 && total <= RANK_LIMIT) {
    // A search, and few enough matches to order properly.
    //
    // The database can say which rows contain the words; only this can say
    // that a company actually called "Acme" beats one whose description
    // mentions it. Ranking a page would put the best match on whichever page
    // the database happened to file it under, which for a caller that reads
    // the first result — the assistant does — is the same as getting it
    // wrong.
    const matched = await Company.find(filter).sort({ index: 1, createdAt: -1 });
    rows = rankByRelevance(matched, search, "title").slice(skip, skip + size);
  } else {
    rows = await Company.find(filter)
      .skip(skip)
      .limit(size)
      .sort({ index: 1, createdAt: -1 });
  }

  return {
    companies: rows.map((c) => buildCompanyResponse(c)),
    pagination: {
      page: parseInt(page, 10),
      limit: size,
      total,
      pages: Math.ceil(total / limit),
    },
  };
};

exports.getCompanyById = async (id, userId, actor = null) => {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new ApiError("Company not found", 404);
  }

  const company = await Company.findById(id);
  if (!company) {
    throw new ApiError("Company not found", 404);
  }

  let currentActor = actor;
  if ((!currentActor || !currentActor.permissions || currentActor.permissions.length === 0) && userId) {
    const userDoc = await User.findById(userId).select("role permissions");
    if (userDoc) {
      currentActor = new engine.Actor({
        id: String(userDoc._id),
        role: userDoc.role,
        permissions: (userDoc.permissions || []).map((p) => ({
          resourceType: p.resourceType,
          resourceId: p.resourceId,
          resourceName: p.resourceName,
          actions: [...(p.actions || [])],
        })),
      });
    }
  }

  if (!_mayReach(currentActor ?? { id: userId }, company, "view")) {
    throw new ApiError("You do not have access to this company", 403);
  }

  return buildCompanyResponse(company);
};

exports.updateCompany = async (id, updateData, userId, actor = null) => {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new ApiError("Company not found", 404);
  }

  const existing = await Company.findById(id);
  if (!existing) {
    throw new ApiError("Company not found", 404);
  }

  if (!_mayReach(actor ?? { id: userId }, existing, "update")) {
    throw new ApiError("You do not have update access to this company", 403);
  }

  // createdBy is ownership, not data: a client must not be able to hand a
  // company to somebody else, or to itself.
  const { createdBy, _id, id: _ignoredId, ...safeData } = updateData || {};

  // Retiring a company travels as an update, but it is not one. Somebody
  // trusted to rename a company is not thereby trusted to take it out of
  // circulation, so the flag is gated on delete — the same permission the
  // DELETE route needs. Checked here because the client gating its own menu
  // decides nothing: this is the check that holds.
  const retiring =
    Object.prototype.hasOwnProperty.call(safeData, "isDeleted") &&
    Boolean(safeData.isDeleted) !== Boolean(existing.isDeleted);
  if (retiring && !_mayReach(actor ?? { id: userId }, existing, "delete")) {
    throw new ApiError("You do not have delete access to this company", 403);
  }

  const company = await Company.findByIdAndUpdate(
    id,
    { ...safeData },
    { new: true, runValidators: true }
  );

  return buildCompanyResponse(company);
};

exports.deleteCompany = async (id, userId, actor = null) => {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new ApiError("Company not found", 404);
  }

  const existing = await Company.findById(id);
  if (!existing) {
    throw new ApiError("Company not found", 404);
  }

  if (!_mayReach(actor ?? { id: userId }, existing, "delete")) {
    throw new ApiError("You do not have delete access to this company", 403);
  }

  await Company.findByIdAndDelete(id);
  return buildCompanyResponse(existing);
};

/** How many companies one retire-many request may name. */
const MAX_BULK_IDS = 200;

/**
 * How many matches a search will order properly before it gives up and takes
 * the database's order.
 *
 * A search that matches more rows than this is not a search anybody is
 * reading the top of; it is a listing, and a listing is already ordered the
 * way the screens expect.
 */
const RANK_LIMIT = 300;
exports.MAX_BULK_IDS = MAX_BULK_IDS;

/**
 * Retires several companies at once: `isDeleted: true`, nothing erased.
 *
 * Deliberately not a hard delete, and deliberately not built on
 * `deleteCompany`. Retiring is what the application means by deleting a
 * company — the row stops being listed and everything hanging off it stays
 * reachable — and a caller asking for forty of them at once is the last
 * caller who should be handed the irreversible version by accident.
 *
 * Partial by design. One id the caller may not touch does not cancel the
 * other thirty-nine: the thirty-nine were asked for, they are each
 * independently permitted, and refusing them teaches the caller to retry the
 * whole thing, which is how a batch gets run twice. What each id did is
 * reported back, so nothing is silently skipped.
 *
 * @returns {Promise<{deleted: Array, skipped: Array, requested: number}>}
 *   `deleted` holds the companies retired by this call, `skipped` holds
 *   `{id, reason}` for every id that was not — already retired, not found, or
 *   not permitted.
 */
exports.softDeleteCompanies = async (ids, userId, actor = null) => {
  const list = Array.isArray(ids) ? ids : [];
  if (list.length === 0) {
    throw new ApiError("ids is required and must name at least one company", 400);
  }
  if (list.length > MAX_BULK_IDS) {
    throw new ApiError(
      `Too many companies at once: ${list.length} named, ${MAX_BULK_IDS} is the most`,
      400,
    );
  }

  // Deduplicated first: the same id twice is one company, and reporting it
  // twice would make a report of 41 for 40 companies.
  const unique = [...new Set(list.map((id) => String(id ?? "").trim()))];

  const deleted = [];
  const skipped = [];
  const currentActor = actor ?? { id: userId };

  // Sequential on purpose. These are writes against rows a human is watching,
  // and forty parallel updates buy nothing a person can perceive while making
  // the failure modes much harder to read.
  for (const id of unique) {
    if (!mongoose.Types.ObjectId.isValid(id)) {
      skipped.push({ id, reason: "not a company id" });
      continue;
    }

    const existing = await Company.findById(id);
    if (!existing) {
      skipped.push({ id, reason: "not found" });
      continue;
    }

    if (!_mayReach(currentActor, existing, "delete")) {
      skipped.push({
        id,
        title: existing.title,
        reason: "no delete access to this company",
      });
      continue;
    }

    if (existing.isDeleted === true) {
      skipped.push({ id, title: existing.title, reason: "already deleted" });
      continue;
    }

    const updated = await Company.findByIdAndUpdate(
      id,
      { isDeleted: true },
      { new: true, runValidators: true },
    );
    deleted.push(buildCompanyResponse(updated));
  }

  return { deleted, skipped, requested: unique.length };
};
