const ApiError = require("../../utils/apiError");
const engine = require("./permissionEngine");
const { scopeEnforced } = require("./accessConfig");

/**
 * The ceiling on what a user write may contain.
 *
 * Three different questions live here and they are enforced differently:
 *
 *  - *Scope* — may this actor touch this member at all? Staged behind
 *    `ACCESS_ENFORCE`, because no account carries grants yet.
 *  - *Escalation* — may this actor hand out this role or these permissions?
 *    Always enforced. It can only ever refuse an attempt to rise above the
 *    actor's own level, so it cannot interfere with ordinary work, and it is
 *    the check that makes the stored role and permission list trustworthy.
 *  - *Rank* — may this actor act on **this particular member**? Also always
 *    enforced. Scope asks whether they may write to members; it never asks
 *    who the member is. Without rank, a junior holding a `member:delete`
 *    grant could remove a master, and anybody at all could block one — which
 *    is escalation by removal rather than by promotion, and the escalation
 *    check above does not see it because nothing is being granted.
 *
 * Both are judged against what is *changing*. The client sends a whole user
 * object on every edit, so re-sending a role or a grant that is already
 * stored is not an escalation attempt and must not be refused — otherwise a
 * manager could not correct a colleague's phone number without also being
 * entitled to every grant that colleague already holds.
 */

/** The grant shape, normalized so two of them can be compared. */
const _grantKey = (permission) => {
  if (!permission || typeof permission !== "object") return "";
  const type = String(permission.resourceType ?? "").trim();
  const id = String(permission.resourceId ?? "").trim();
  const actions = (Array.isArray(permission.actions) ? permission.actions : [])
    .map((action) => String(action ?? "").trim())
    .filter(Boolean)
    .sort();
  // resourceName is a label, not authority, so it is left out of the key.
  return `${type}|${id}|${actions.join(",")}`;
};

const _grantKeys = (permissions) =>
  new Set((Array.isArray(permissions) ? permissions : []).map(_grantKey));

/**
 * Refuses a write that would raise the target above what the actor may give.
 *
 * `current` is the stored user being edited, or null for a create. Returns
 * the payload to persist, with fields the actor may not set removed.
 */
const sanitizeUserWrite = (actor, payload = {}, { current = null } = {}) => {
  if (!actor || !actor.isAuthenticated) {
    throw new ApiError("Authentication required", 401);
  }

  const next = { ...payload };
  const currentRole = current ? String(current.role ?? "").trim() : null;
  const currentGrantKeys = _grantKeys(current ? current.permissions : []);

  // A role is only ever accepted from someone who may assign it. A role that
  // is already stored is being re-sent, not granted.
  if (next.role !== undefined && next.role !== null) {
    const requested = String(next.role).trim();
    const unchanged = currentRole !== null && requested === currentRole;
    if (!unchanged && !engine.canAssignRole(actor, requested)) {
      throw new ApiError(`You may not assign the role "${requested}"`, 403);
    }
  }

  // Permissions are only ever accepted from someone who holds them. This is
  // what stops a user rewriting their own grants: an actor with no grants
  // satisfies canGrant for nothing, so they can only re-send what is stored.
  if (next.permissions !== undefined && next.permissions !== null) {
    if (!Array.isArray(next.permissions)) {
      throw new ApiError("permissions must be a list", 400);
    }
    const added = next.permissions.filter(
      (permission) => !currentGrantKeys.has(_grantKey(permission))
    );
    const beyond = added.filter(
      (permission) => !engine.canGrant(actor, permission)
    );
    if (beyond.length > 0) {
      throw new ApiError(
        "You may only grant access that you hold yourself",
        403
      );
    }
  }

  // The legacy `access` string list is the old, unvalidated form of the same
  // thing. Nobody but master may set it, so it cannot be a side door around
  // the checks above.
  if ("access" in next && !actor.isMaster) {
    delete next.access;
  }

  return next;
};

/**
 * Whether the actor may write to the member `targetId` at all.
 *
 * Editing yourself is always allowed — the privileged fields are handled by
 * [sanitizeUserWrite], so this governs the profile, not the authority.
 * Editing somebody else needs the grant, once scope enforcement is on.
 */
const assertMemberWriteAllowed = (actor, targetId, action = "update") => {
  if (!actor || !actor.isAuthenticated) {
    throw new ApiError("Authentication required", 401);
  }
  if (targetId !== null && String(targetId) === String(actor.id)) return;
  if (!scopeEnforced()) return;
  if (!engine.can(actor, "member", action, targetId)) {
    throw new ApiError(`You do not have ${action} access to this member`, 403);
  }
};

/**
 * Whether the actor may act on this member at all, by rank.
 *
 * Strictly more senior, the same ceiling `canAssignRole` puts on promotion:
 * somebody who cannot make a manager cannot remove, demote or lock one out
 * either. Equal rank is not below it — being able to remove your own level is
 * being able to remove whoever disagrees with you.
 *
 * Takes the stored member, not an id, so the caller has already established
 * that they exist and owes the 404 rather than this.
 *
 * Three deliberate passes:
 *
 *  - **Master** outranks everybody, including a role off the chain.
 *  - **Yourself** is not an escalation. Leaving your own account, or stepping
 *    down from your own role, is a thing people do; the privileged fields are
 *    handled by [sanitizeUserWrite] either way.
 *  - Nothing else. A role that is not on `ROLE_CHAIN` — `trainer` is one
 *    today, since the user model's enum lists it and the chain does not — can
 *    be acted on by a master and nobody else. That is the safe direction to
 *    fail in: a record whose seniority nobody can read is the last one to
 *    remove on a guess, and a refusal is visible where a silent "treat it as
 *    junior" would not be.
 */
const assertMayOutrank = (actor, target, action = "delete") => {
  if (!actor || !actor.isAuthenticated) {
    throw new ApiError("Authentication required", 401);
  }
  if (actor.isMaster) return;
  if (target && String(target._id ?? target.id) === String(actor.id)) return;

  const targetRole = String((target && target.role) ?? "").trim();
  if (engine.canManageRole(actor.role, targetRole)) return;

  throw new ApiError(
    `You may not ${action} a member whose role is "${targetRole || "unknown"}": ` +
      "it is not below your own.",
    403,
  );
};

module.exports = {
  sanitizeUserWrite,
  assertMemberWriteAllowed,
  assertMayOutrank,
  _grantKey,
};
