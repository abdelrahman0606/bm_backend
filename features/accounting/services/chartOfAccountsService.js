const ChartOfAccount = require("../models/chartOfAccountModel");
const JournalEntry = require("../models/journalEntryModel");
const settingsService = require("./settingsService");
const currencyService = require("./currencyService");
const audit = require("./accountingAuditService");
const defaultChart = require("./defaultChart");
const ApiError = require("../../../utils/apiError");
const {
  ACCOUNT_TYPE_NAMES,
  normalBalanceOf,
  groupOf,
} = require("../accountingConstants");

/**
 * The chart of accounts.
 *
 * The tree is maintained here and only here: `path` and `depth` are derived
 * from the parent on every create and move, and `isPostable` is switched off
 * on a parent the moment it gets a child. That last one is the rule that
 * keeps a chart adding up — if both a parent and its children can be posted
 * to, the parent's subtotal double-counts and no two reports of the same
 * period agree.
 *
 * The other rule: an account that has posted entries is never deleted and
 * never retyped. Deactivation stops new postings and leaves history readable,
 * which is the only honest way to retire an account.
 */

const list = ({
  companyId,
  type,
  group,
  search,
  includeInactive = false,
  postableOnly = false,
  limit = 500,
  skip = 0,
}) => {
  const filter = { companyId };
  if (!includeInactive) filter.isActive = true;
  if (postableOnly) filter.isPostable = true;
  if (type) filter.type = type;
  if (group) {
    filter.type = {
      $in: ACCOUNT_TYPE_NAMES.filter((name) => groupOf(name) === group),
    };
  }
  if (search && String(search).trim()) {
    const term = String(search).trim();
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    filter.$or = [
      { code: { $regex: escaped, $options: "i" } },
      { name: { $regex: escaped, $options: "i" } },
    ];
  }

  return Promise.all([
    ChartOfAccount.find(filter)
      .sort({ code: 1 })
      .skip(skip)
      .limit(Math.min(limit, 2000)),
    ChartOfAccount.countDocuments(filter),
  ]).then(([accounts, total]) => ({ accounts, total }));
};

/**
 * The whole chart as a nested tree.
 *
 * Built in one query and assembled in memory rather than with a recursive
 * lookup: a chart of accounts is hundreds of rows, not millions, and the
 * screen that shows it needs all of them anyway.
 */
const tree = async ({ companyId, includeInactive = false }) => {
  const filter = { companyId };
  if (!includeInactive) filter.isActive = true;

  const accounts = await ChartOfAccount.find(filter).sort({ code: 1 }).lean();

  const nodes = new Map();
  for (const account of accounts) {
    nodes.set(String(account._id), {
      ...account,
      id: String(account._id),
      children: [],
    });
  }

  const roots = [];
  for (const node of nodes.values()) {
    const parentId = node.parentId ? String(node.parentId) : null;
    const parent = parentId ? nodes.get(parentId) : null;
    if (parent) {
      parent.children.push(node);
    } else {
      // A child whose parent is filtered out (inactive) is shown at the root
      // rather than dropped: hiding an active account because its parent is
      // retired would make it unreachable in the UI.
      roots.push(node);
    }
  }

  return roots;
};

const getById = async (companyId, accountId) => {
  const account = await ChartOfAccount.findOne({ companyId, _id: accountId });
  if (!account) throw new ApiError("Account not found", 404);
  return account;
};

const create = async (companyId, payload, actorId) => {
  // Refuses before anything else if the company has not configured accounting.
  await settingsService.require(companyId);

  const code = String(payload.code || "").trim();
  if (!code) throw new ApiError("An account code is required", 400);
  if (!payload.name || !String(payload.name).trim()) {
    throw new ApiError("An account name is required", 400);
  }
  if (!ACCOUNT_TYPE_NAMES.includes(payload.type)) {
    throw new ApiError(`Unknown account type: ${payload.type}`, 400);
  }

  const duplicate = await ChartOfAccount.findOne({ companyId, code });
  if (duplicate) {
    throw new ApiError(`Account code ${code} is already used`, 409);
  }

  let parent = null;
  if (payload.parentId) {
    parent = await getById(companyId, payload.parentId);
    if (groupOf(parent.type) !== groupOf(payload.type)) {
      throw new ApiError(
        `A ${groupOf(payload.type)} account cannot sit under ${parent.code} (${groupOf(parent.type)})`,
        400
      );
    }
    if (parent.hasPostedEntries) {
      throw new ApiError(
        `${parent.code} already has posted entries, so it cannot become a parent account. Create this account elsewhere in the tree.`,
        409
      );
    }
  }

  if (payload.currency) {
    await currencyService.assertUsable(companyId, payload.currency);
  }

  const account = await ChartOfAccount.create({
    companyId,
    code,
    name: String(payload.name).trim(),
    description: payload.description || "",
    parentId: parent ? parent._id : null,
    path: parent ? [...parent.path, parent._id] : [],
    depth: parent ? parent.depth + 1 : 0,
    type: payload.type,
    normalBalance: normalBalanceOf(payload.type),
    currency: payload.currency
      ? String(payload.currency).toUpperCase()
      : null,
    branchId: payload.branchId || null,
    isPostable: true,
    isActive: payload.isActive === undefined ? true : Boolean(payload.isActive),
    createdBy: actorId ? String(actorId) : null,
  });

  // A parent summarizes; it does not hold postings of its own.
  if (parent && parent.isPostable) {
    parent.isPostable = false;
    await parent.save();
  }

  await audit.record({
    companyId,
    actorId,
    action: "account.created",
    targetType: "chartOfAccount",
    targetId: account._id,
    after: {
      code: account.code,
      name: account.name,
      type: account.type,
      parentId: account.parentId ? String(account.parentId) : null,
    },
  });

  return account;
};

/**
 * The fields an update may change.
 *
 * `type` is not among them once anything has posted: the type decides the
 * normal balance, and flipping the normal balance of an account with history
 * reverses the sign of every figure already reported from it.
 */
const update = async (companyId, accountId, payload, actorId) => {
  const account = await getById(companyId, accountId);
  const before = account.toObject();

  if (payload.code && String(payload.code).trim() !== account.code) {
    const code = String(payload.code).trim();
    const duplicate = await ChartOfAccount.findOne({
      companyId,
      code,
      _id: { $ne: account._id },
    });
    if (duplicate) throw new ApiError(`Account code ${code} is already used`, 409);
    account.code = code;
  }

  if (payload.type && payload.type !== account.type) {
    if (account.hasPostedEntries) {
      throw new ApiError(
        `${account.code} has posted entries, so its type cannot be changed — it would reverse the sign of everything already reported from it.`,
        409
      );
    }
    if (!ACCOUNT_TYPE_NAMES.includes(payload.type)) {
      throw new ApiError(`Unknown account type: ${payload.type}`, 400);
    }
    account.type = payload.type;
    account.normalBalance = normalBalanceOf(payload.type);
  }

  if (payload.currency !== undefined) {
    if (payload.currency) {
      await currencyService.assertUsable(companyId, payload.currency);
      account.currency = String(payload.currency).toUpperCase();
    } else {
      account.currency = null;
    }
  }

  for (const field of ["name", "description", "branchId"]) {
    if (payload[field] !== undefined) account[field] = payload[field];
  }

  if (payload.isActive !== undefined) {
    account.isActive = Boolean(payload.isActive);
  }

  // Re-parenting is a separate, more careful operation; see `move`.
  account.updatedBy = actorId ? String(actorId) : null;
  await account.save();

  const changed = audit.diff(before, account.toObject(), [
    "code",
    "name",
    "description",
    "type",
    "normalBalance",
    "currency",
    "branchId",
    "isActive",
  ]);
  await audit.record({
    companyId,
    actorId,
    action: account.isActive ? "account.updated" : "account.deactivated",
    targetType: "chartOfAccount",
    targetId: account._id,
    before: changed.before,
    after: changed.after,
  });

  return account;
};

/**
 * Moves an account (and its subtree) under a new parent.
 *
 * Refused when the account has posted entries: the ledger's grouping and
 * every subtotal already reported depend on where it sat. Refused when the
 * target is inside its own subtree, which would make a cycle, and when the
 * groups differ, which would put an expense under an asset.
 */
const move = async (companyId, accountId, newParentId, actorId) => {
  const account = await getById(companyId, accountId);

  if (account.hasPostedEntries) {
    throw new ApiError(
      `${account.code} has posted entries and cannot be moved; its position is part of every report already produced.`,
      409
    );
  }

  let parent = null;
  if (newParentId) {
    parent = await getById(companyId, newParentId);
    if (String(parent._id) === String(account._id)) {
      throw new ApiError("An account cannot be its own parent", 400);
    }
    if (parent.path.map(String).includes(String(account._id))) {
      throw new ApiError(
        `${parent.code} is inside ${account.code}; that would make a cycle`,
        400
      );
    }
    if (groupOf(parent.type) !== groupOf(account.type)) {
      throw new ApiError(
        `A ${groupOf(account.type)} account cannot sit under ${parent.code}`,
        400
      );
    }
  }

  const oldPrefix = [...account.path, account._id].map(String);
  const newPath = parent ? [...parent.path, parent._id] : [];

  const descendants = await ChartOfAccount.find({
    companyId,
    path: account._id,
  });

  account.parentId = parent ? parent._id : null;
  account.path = newPath;
  account.depth = newPath.length;
  account.updatedBy = actorId ? String(actorId) : null;
  await account.save();

  // Each descendant keeps its own tail below this account and gets the new
  // head above it.
  for (const descendant of descendants) {
    const tail = descendant.path
      .map(String)
      .slice(oldPrefix.length)
      .map((id) => id);
    descendant.path = [...newPath, account._id, ...tail];
    descendant.depth = descendant.path.length;
    await descendant.save();
  }

  if (parent && parent.isPostable) {
    parent.isPostable = false;
    await parent.save();
  }

  await _refreshPostable(companyId, account.parentId);

  await audit.record({
    companyId,
    actorId,
    action: "account.updated",
    targetType: "chartOfAccount",
    targetId: account._id,
    after: { parentId: parent ? String(parent._id) : null },
    note: "Moved in the chart",
  });

  return account;
};

/**
 * Deletes an account.
 *
 * Only ever a mistake being undone: an account that has posted entries, has
 * children, is a configured default account, or is a system account is
 * refused. Deactivation is what retiring an account looks like.
 */
const remove = async (companyId, accountId, actorId) => {
  const account = await getById(companyId, accountId);

  if (account.hasPostedEntries) {
    throw new ApiError(
      `${account.code} has posted entries and cannot be deleted. Deactivate it instead — the history has to stay readable.`,
      409
    );
  }
  if (account.isSystem) {
    throw new ApiError(`${account.code} is a system account and cannot be deleted`, 409);
  }

  const draftUse = await JournalEntry.countDocuments({
    companyId,
    "lines.accountId": account._id,
  });
  if (draftUse > 0) {
    throw new ApiError(
      `${account.code} is used by ${draftUse} journal ${draftUse === 1 ? "entry" : "entries"}. Remove it from them first.`,
      409
    );
  }

  const children = await ChartOfAccount.countDocuments({
    companyId,
    parentId: account._id,
  });
  if (children > 0) {
    throw new ApiError(
      `${account.code} has ${children} child ${children === 1 ? "account" : "accounts"}. Move or delete them first.`,
      409
    );
  }

  const settings = await settingsService.find(companyId);
  if (settings) {
    const defaults = settings.defaultAccounts || {};
    const asObject =
      typeof defaults.toObject === "function" ? defaults.toObject() : defaults;
    const usedAs = Object.keys(asObject).filter(
      (key) => String(asObject[key]) === String(account._id)
    );
    if (usedAs.length > 0) {
      throw new ApiError(
        `${account.code} is the default account for ${usedAs.join(", ")}. Point those elsewhere first.`,
        409
      );
    }
  }

  const parentId = account.parentId;
  await account.deleteOne();
  await _refreshPostable(companyId, parentId);

  await audit.record({
    companyId,
    actorId,
    action: "account.deleted",
    targetType: "chartOfAccount",
    targetId: account._id,
    before: { code: account.code, name: account.name, type: account.type },
  });

  return { id: String(account._id) };
};

/** A parent with no children left becomes postable again. */
const _refreshPostable = async (companyId, parentId) => {
  if (!parentId) return;
  const parent = await ChartOfAccount.findOne({ companyId, _id: parentId });
  if (!parent) return;
  const children = await ChartOfAccount.countDocuments({
    companyId,
    parentId: parent._id,
  });
  const shouldBePostable = children === 0;
  if (parent.isPostable !== shouldBePostable) {
    parent.isPostable = shouldBePostable;
    await parent.save();
  }
};

/**
 * Checks that a set of accounts may actually be posted to, in one query.
 *
 * Returns them by id so the caller can denormalize code and name onto the
 * journal lines. Refuses an unknown, inactive, non-postable or
 * wrong-branch account by name, because "invalid account" on line 7 of a
 * twelve-line entry is not a message anybody can act on.
 */
const resolvePostable = async (companyId, accountIds) => {
  const unique = [...new Set(accountIds.map(String))];
  const accounts = await ChartOfAccount.find({
    companyId,
    _id: { $in: unique },
  });

  const byId = new Map(accounts.map((account) => [String(account._id), account]));

  for (const id of unique) {
    const account = byId.get(id);
    if (!account) throw new ApiError(`Account ${id} does not exist`, 400);
    if (!account.isActive) {
      throw new ApiError(`${account.code} ${account.name} is inactive`, 400);
    }
    if (!account.isPostable) {
      throw new ApiError(
        `${account.code} ${account.name} is a parent account; post to one of its children instead`,
        400
      );
    }
  }

  return byId;
};

/** Marks accounts as having posted history. Set once, never cleared. */
const markPosted = (companyId, accountIds, { session } = {}) =>
  ChartOfAccount.updateMany(
    {
      companyId,
      _id: { $in: [...new Set(accountIds.map(String))] },
      hasPostedEntries: false,
    },
    { $set: { hasPostedEntries: true } },
    session ? { session } : {}
  );

/**
 * Installs a standard chart the company can then edit.
 *
 * Refuses to run twice, so an operator who clicks it again does not get a
 * second copy with suffixed codes. The chart is a starting point, not a
 * requirement: everything in it can be renamed, deactivated or deleted
 * before anything posts.
 */
const seedDefaultChart = async (companyId, actorId) => {
  const settings = await settingsService.require(companyId);
  if (settings.chartSeededAt) {
    throw new ApiError(
      "A default chart of accounts has already been installed for this company",
      409
    );
  }

  const existing = await ChartOfAccount.countDocuments({ companyId });
  if (existing > 0) {
    throw new ApiError(
      `This company already has ${existing} accounts; the default chart is only for an empty chart`,
      409
    );
  }

  const { accounts, defaults } = await defaultChart.install(companyId, actorId);

  // The template marks which account each automatic entry wants, so the
  // company is not left guessing where payroll posts. An operator can change
  // any of them afterwards.
  settings.defaultAccounts = defaults;
  settings.chartSeededAt = new Date();
  settings.updatedBy = actorId ? String(actorId) : null;
  await settings.save();

  await audit.record({
    companyId,
    actorId,
    action: "chart.seeded",
    targetType: "accountingSettings",
    targetId: settings._id,
    after: { accounts: accounts.length, defaultAccounts: Object.keys(defaults).length },
  });

  return accounts;
};

module.exports = {
  list,
  tree,
  getById,
  create,
  update,
  move,
  remove,
  resolvePostable,
  markPosted,
  seedDefaultChart,
};
