const engine = require("./permissionEngine");
const { sanitizeUserWrite } = require("./userWriteGuard");
const { scopeEnforced } = require("./accessConfig");
const ApiError = require("../../utils/apiError");

/**
 * What an invitation may be written with.
 *
 * An invitation is a user write with a delay on it. `authService.registerUser`
 * copies `role`, `permissions`, `jobs` and `employeeType` from the invitation
 * straight onto the account it creates, so whatever an invitation says, the
 * account that registers from it becomes.
 *
 * Nothing checked that. The routes required a token and no more, which meant
 * any authenticated user could write themselves an invitation with
 * `role: "master"` and every grant, register a second account with the code,
 * and come back as a master. The ceiling was on changing a role
 * (`sanitizeUserWrite`) and not on handing one out, and an invitation is how
 * you hand one out.
 *
 * So the same ceiling applies here: you may invite somebody into a role below
 * your own, with access you hold yourself, and no further.
 */

/** Which fields of an invitation decide the account it will create. */
const AUTHORITY_FIELDS = ["role", "permissions"];

/**
 * Checks an invitation's authority against the actor's, and returns it.
 *
 * `current` is the stored invitation when one is being edited: re-sending the
 * role it already has is not granting it, the same way re-sending a user's
 * own role is not a promotion. Without that, nobody could renew an invitation
 * they were not senior enough to have written.
 */
const sanitizeInvitationWrite = (actor, payload = {}, { current = null } = {}) => {
  if (!actor || !actor.isAuthenticated) {
    throw new ApiError("Authentication required", 401);
  }

  // Only the fields that carry authority go through the user guard; the rest
  // of an invitation — the company, the expiry, the jobs — is not authority
  // and is left exactly as it arrived.
  const authority = {};
  AUTHORITY_FIELDS.forEach((field) => {
    if (payload[field] !== undefined) authority[field] = payload[field];
  });

  // An invitation's `permissions` default to `{}` in the schema and arrive as
  // a list from the clients. The user guard wants a list or nothing; an empty
  // object is "no grants", which is nothing.
  if (
    authority.permissions !== undefined &&
    !Array.isArray(authority.permissions) &&
    authority.permissions !== null
  ) {
    const asObject = authority.permissions;
    const empty = asObject && typeof asObject === "object" && Object.keys(asObject).length === 0;
    if (empty) delete authority.permissions;
  }

  const checked = sanitizeUserWrite(actor, authority, {
    current: current
      ? { role: current.role, permissions: current.permissions }
      : null,
  });

  return { ...payload, ...checked };
};

/**
 * Whether the actor may invite anybody into `companyId` at all.
 *
 * Behind scope enforcement, like every other scope check in this codebase:
 * with `ACCESS_ENFORCE` off most accounts carry no grants, and refusing them
 * here would stop the app's own invitation form working. The ceiling above is
 * not behind it, because a role ceiling is not scope — it is the difference
 * between inviting a junior and minting a master.
 */
const assertMayInviteInto = (actor, companyId) => {
  if (!actor || !actor.isAuthenticated) {
    throw new ApiError("Authentication required", 401);
  }
  if (actor.isMaster) return;
  if (!scopeEnforced()) return;

  if (!engine.can(actor, "company", "view", companyId)) {
    throw new ApiError(
      "You may not invite anybody into a company you cannot see.",
      403
    );
  }
};

/**
 * Whether the actor may touch an invitation that already exists.
 *
 * The ceiling above governs what an invitation may be written *with*. This
 * governs the invitation as it stands, and it closes the gap between the two:
 * renewing an invitation sends only a new expiry date, so a junior extending
 * a master invitation somebody else wrote passes every role check there is —
 * it grants no role, it merely keeps one alive.
 *
 * An invitation whose role is not below your own is not yours to extend, to
 * retarget or to revoke.
 */
const assertMayTouchInvitation = (actor, invitation, action = "change") => {
  if (!actor || !actor.isAuthenticated) {
    throw new ApiError("Authentication required", 401);
  }
  if (actor.isMaster) return;

  const role = invitation ? String(invitation.role ?? "").trim() : "";
  if (engine.canManageRole(actor.role, role)) return;

  throw new ApiError(
    `You may not ${action} an invitation for the role "${role || "unknown"}": ` +
      "it is not below your own.",
    403
  );
};

module.exports = {
  AUTHORITY_FIELDS,
  sanitizeInvitationWrite,
  assertMayInviteInto,
  assertMayTouchInvitation,
};
