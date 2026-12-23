const { defineTool, ToolOutcome, PARAM_TYPES } = require("../../../core/ai_agent/agentTool");
const { RISK } = require("../../../core/ai_agent/agentPolicy");
const engine = require("../../../core/access/permissionEngine");
const { scopeEnforced } = require("../../../core/access/accessConfig");
const { ALL_ENTITIES } = require("../../../core/access/permissionModel");
const userService = require("../../users/userService");

/**
 * What the assistant can do with users.
 *
 * Reading, editing, and two different ways of taking somebody out.
 *
 * Everything goes through `userService`, so the company scope a caller is
 * restricted to is the one the routes apply, and `userWriteGuard` refuses a
 * role or a grant above the actor's own level whichever door the write came
 * in by. Nothing here reimplements any of that.
 *
 * Two things are *added* on top of the service, because reaching a member
 * through a sentence is not the same as reaching them through a form:
 *
 *  - **Rank.** The service enforces this too — `assertMayOutrank` in
 *    `userWriteGuard`, on deleting, demoting and locking out alike — so this
 *    is not the only thing standing between a junior with a `member:delete`
 *    grant and a master. It is checked here as well so the refusal arrives as
 *    a sentence the person reads in the chat, naming who outranks whom,
 *    rather than as a 403 surfacing as a failed step. Were this check removed
 *    the write would still be refused.
 *  - **Yourself.** `assertMemberWriteAllowed` lets anybody write to their own
 *    record, which is right for a profile edit and wrong for "delete the
 *    user": a person asking an assistant to delete somebody is not usually
 *    asking it to delete themselves, and an account that removes its own
 *    owner mid-conversation cannot even report what it did.
 *
 * Grants are not editable here. A permission list is the one thing that
 * genuinely does not fit in a sentence a person skims before tapping yes.
 */

const CATEGORY = "users";

const ROLES = [
  "master",
  "admin",
  "manager",
  "supervisor",
  "departmentHead",
  "senior",
  "midLevel",
  "junior",
  "trainer",
];

const EMPLOYEE_TYPES = [
  "internalEmployee",
  "remotelyPartTime",
  "remotelyFullTime",
  "freelancer",
  "visitor",
];

const STATUSES = ["active", "inactive", "blocked", "pending"];

/**
 * The fields `update_user` may change, and what to call them in a sentence.
 *
 * A list rather than a run of `if`s so the parameters, the confirmation and
 * the update are written once: a field added to one and forgotten in another
 * is the kind of bug that reads as the model ignoring an instruction.
 */
const FIELDS = [
  { param: "full_name", key: "fullName", label: "name" },
  { param: "email", key: "email", label: "email" },
  { param: "phone", key: "phone", label: "phone" },
  { param: "address", key: "address", label: "address" },
  { param: "bio", key: "bio", label: "bio" },
  { param: "employee_type", key: "employeeType", label: "employee type" },
];

/** What somebody does, from the schema's own list. */
const JOBS = [
  "owner",
  "projectManager",
  "programmer",
  "designer",
  "backend",
  "callCenter",
  "accountant",
  "appraiser",
  "officeBoy",
  "seller",
  "marketing",
];

/**
 * A user as the model is shown them. Tokens, device tokens, files and the
 * grant list are left out: they are long, and none of them answers a question
 * anybody asks in a chat. `get_user_permissions` returns the grants when they
 * are what was asked for.
 */
const _brief = (user) => ({
  id: String(user.id || user._id),
  full_name: user.fullName,
  email: user.email,
  ...(user.phone ? { phone: user.phone } : {}),
  role: user.role,
  ...(user.employeeType ? { employee_type: user.employeeType } : {}),
  status: user.status,
  ...(user.jobs && user.jobs.length ? { jobs: user.jobs } : {}),
});

const _gate = (actor, action) => () => !scopeEnforced() || engine.canAny(actor, "member", action);

/**
 * Whether `actor` may act on this member at all, by rank.
 *
 * Strictly more senior, the same ceiling promotion carries: somebody who
 * cannot make a manager cannot remove one either. Unknown roles fall through
 * to false rather than being treated as junior — a record whose role nobody
 * recognises is the last one to remove on a guess.
 */
const _mayActOn = (actor, target) => {
  if (!actor || !target) return false;
  if (actor.isMaster) return true;
  return engine.canManageRole(actor.role, String(target.role || "").trim());
};

/** The one sentence a refusal by rank should say. */
const _outranksMessage = (target) =>
  `${target.fullName || target.email} is ${target.role}, which is not below ` +
  "the signed-in user's own level. Someone more senior has to do this.";

/** The user being acted on, or a failure saying so. */
const _load = async (id) => {
  const user = await userService.getUserById(id);
  if (!user) return { failure: ToolOutcome.failure("No user with that id.") };
  return { user };
};

const listUsers = ({ actor }) =>
  defineTool({
    name: "list_users",
    category: CATEGORY,
    description:
      "List the users the signed-in user can see — employees, staff, members, " +
      "people: the same thing. Use this to answer who works somewhere and to " +
      "find a user id by name.",
    parameters: [
      {
        name: "search",
        description: "Match a name or an email. Leave out to list all of them.",
      },
      { name: "role", description: "Only this role.", allowed: ROLES },
      {
        name: "employee_type",
        description: "Only this employee type.",
        allowed: EMPLOYEE_TYPES,
      },
      { name: "status", description: "Only this account status.", allowed: STATUSES },
      {
        name: "company_id",
        description:
          "Only the members of this company. Look the id up with " +
          "find_company_by_name first.",
      },
      {
        name: "limit",
        type: PARAM_TYPES.INTEGER,
        description: "How many to return. Defaults to 20, maximum 50.",
        example: 20,
      },
      {
        name: "page",
        type: PARAM_TYPES.INTEGER,
        description: "Page number, starting at 1. Defaults to 1.",
      },
    ],
    gate: _gate(actor, "view"),
    deniedReason: "The signed-in user cannot view members.",
    handler: async (call) => {
      const limit = call.getIntInRange("limit", { min: 1, max: 50, fallback: 20 });
      const page = call.getIntInRange("page", { min: 1, max: 1000, fallback: 1 });

      const result = await userService.getAllUsers(
        {
          page: page - 1,
          limit,
          ...(call.has("search") ? { search: call.getString("search") } : {}),
          ...(call.has("role") ? { role: call.getString("role") } : {}),
          ...(call.has("status") ? { status: call.getString("status") } : {}),
          ...(call.has("company_id") ? { companyId: call.getString("company_id") } : {}),
        },
        actor,
      );

      // `employeeType` is not a filter the service takes, so it is applied
      // here rather than quietly ignored — which is what sending it as a
      // query parameter would do.
      const employeeType = call.getString("employee_type");
      const users = employeeType
        ? result.users.filter((user) => user.employeeType === employeeType)
        : result.users;

      return ToolOutcome.success({
        summary: `${users.length} of ${result.pagination.total} users`,
        data: {
          count: users.length,
          total: result.pagination.total,
          page,
          ...(employeeType
            ? { note: "employee_type was filtered within this page only." }
            : {}),
          users: users.map(_brief),
        },
      });
    },
  });

const findUserByName = ({ actor }) =>
  defineTool({
    name: "find_user_by_name",
    category: CATEGORY,
    description:
      "Find a user by name or email, when the user named a person and you " +
      "need their id.",
    parameters: [
      {
        name: "name",
        required: true,
        description: "The name or email as the user said it.",
      },
    ],
    gate: _gate(actor, "view"),
    deniedReason: "The signed-in user cannot view members.",
    handler: async (call) => {
      const name = call.getString("name");
      const result = await userService.getAllUsers({ page: 0, limit: 10, search: name }, actor);

      if (result.users.length === 0) {
        return ToolOutcome.success({
          summary: `No user matching "${name}"`,
          data: {
            found: false,
            searched_for: name,
            hint: "Nobody by that name. Say so; do not guess an id.",
          },
        });
      }

      return ToolOutcome.success({
        summary:
          result.users.length === 1
            ? result.users[0].fullName
            : `${result.users.length} users match "${name}"`,
        data: {
          found: true,
          searched_for: name,
          matches: result.users.map(_brief),
          ...(result.users.length > 1
            ? { hint: "Several matched. Ask the user which one they mean." }
            : {}),
        },
      });
    },
  });

const getUser = ({ actor }) =>
  defineTool({
    name: "get_user",
    category: CATEGORY,
    description: "One user by their id, with their details.",
    parameters: [
      {
        name: "id",
        required: true,
        description: "The user id. Look it up with find_user_by_name first.",
      },
    ],
    gate: _gate(actor, "view"),
    deniedReason: "The signed-in user cannot view members.",
    handler: async (call) => {
      const user = await userService.getUserById(call.getString("id"));
      if (!user) return ToolOutcome.failure("No user with that id.");
      return ToolOutcome.success({
        summary: user.fullName || user.email,
        data: { user: _brief(user) },
      });
    },
  });

const countUsers = ({ actor }) =>
  defineTool({
    name: "count_users",
    category: CATEGORY,
    description:
      'How many users the signed-in user can see. Use this for "how many ' +
      'employees do we have" rather than listing them and counting.',
    parameters: [
      { name: "search", description: "Count only those matching a name or email." },
      { name: "role", description: "Count only this role.", allowed: ROLES },
      {
        name: "company_id",
        description: "Count only the members of this company.",
      },
    ],
    gate: _gate(actor, "view"),
    deniedReason: "The signed-in user cannot view members.",
    handler: async (call) => {
      const result = await userService.getAllUsers(
        {
          page: 0,
          limit: 1,
          ...(call.has("search") ? { search: call.getString("search") } : {}),
          ...(call.has("role") ? { role: call.getString("role") } : {}),
          ...(call.has("company_id") ? { companyId: call.getString("company_id") } : {}),
        },
        actor,
      );
      return ToolOutcome.success({
        summary: `${result.pagination.total} users`,
        data: { count: result.pagination.total },
      });
    },
  });

const getUserPermissions = ({ actor }) =>
  defineTool({
    name: "get_user_permissions",
    category: CATEGORY,
    description:
      "What one user is allowed to reach: their role and every grant they " +
      "hold. Use this to answer what somebody can and cannot do.",
    parameters: [
      {
        name: "id",
        required: true,
        description: "The user id.",
      },
    ],
    gate: _gate(actor, "view"),
    deniedReason: "The signed-in user cannot view members.",
    handler: async (call) => {
      const user = await userService.getUserById(call.getString("id"));
      if (!user) return ToolOutcome.failure("No user with that id.");

      const grants = user.permissions || [];
      return ToolOutcome.success({
        summary: `${user.fullName || user.email}: ${user.role}, ${grants.length} grants`,
        data: {
          user: { id: String(user.id || user._id), full_name: user.fullName, role: user.role },
          is_master: user.role === "master",
          ...(user.role === "master"
            ? { note: "A master may do anything; stored grants are not consulted." }
            : {}),
          grants: grants.map((grant) => ({
            resource_type: grant.resourceType,
            entity: grant.resourceId === ALL_ENTITIES ? "all" : grant.resourceId,
            ...(grant.resourceName ? { entity_name: grant.resourceName } : {}),
            actions: [...(grant.actions || [])],
          })),
        },
      });
    },
  });

/**
 * Editing a member's own details.
 *
 * Profile fields only. Role goes through `change_user_role` and status
 * through `set_user_status`, each with its own sentence, because "update the
 * user" covering a phone number and a promotion equally would make the
 * confirmation say the same bland thing for both.
 */
const updateUser = ({ actor }) =>
  defineTool({
    name: "update_user",
    category: CATEGORY,
    description:
      "Change a user's own details: name, email, phone, address, bio, what " +
      "they do, or their employment type. Only the parameters you send are " +
      "changed. Look the user " +
      "up first with find_user_by_name. To change what somebody is allowed to " +
      "do, use change_user_role; to lock or unlock an account, use " +
      "set_user_status.",
    writes: true,
    // An edit to one record, visible immediately and undone by the opposite
    // edit. Nothing here changes what the person may reach.
    risk: RISK.LOW,
    parameters: [
      {
        name: "id",
        required: true,
        description: "The user id. Look it up with find_user_by_name first.",
      },
      { name: "full_name", description: "Their new name." },
      { name: "email", description: "Their new email address." },
      { name: "phone", description: "Their new phone number." },
      { name: "address", description: "Their new address." },
      { name: "bio", description: "Their new short description." },
      {
        name: "employee_type",
        description: "Their new employment type.",
        allowed: EMPLOYEE_TYPES,
      },
      {
        name: "jobs",
        type: PARAM_TYPES.STRING_LIST,
        description:
          `What they do. Replaces the whole list, so send every one that ` +
          `applies. One or more of: ${JOBS.join(", ")}.`,
      },
    ],
    confirmation: (call) => {
      const changes = FIELDS.filter((field) => call.has(field.param)).map(
        (field) => `${field.label} = ${call.getString(field.param)}`,
      );
      const jobs = call.getStringList("jobs");
      if (jobs.length > 0) changes.push(`jobs = ${jobs.join(", ")}`);
      return `Update this user (${changes.join(", ") || "no change"})?`;
    },
    gate: _gate(actor, "update"),
    deniedReason: "The signed-in user cannot update members.",
    handler: async (call) => {
      const { user, failure } = await _load(call.getString("id"));
      if (failure) return failure;

      const update = {};
      for (const field of FIELDS) {
        if (call.has(field.param)) update[field.key] = call.getString(field.param);
      }

      // Checked here rather than left to the schema: a bad value would come
      // back as a Mongoose validation sentence, which is not something to put
      // in front of somebody who asked for a job title in their own words.
      const jobs = call.getStringList("jobs");
      if (jobs.length > 0) {
        const unknown = jobs.filter((job) => !JOBS.includes(job));
        if (unknown.length > 0) {
          return ToolOutcome.failure(
            `"${unknown[0]}" is not one of the jobs on record. Use one of: ${JOBS.join(", ")}.`,
          );
        }
        update.jobs = jobs;
      }

      if (Object.keys(update).length === 0) {
        return ToolOutcome.failure(
          `Nothing to change: send at least one of ${FIELDS.map((f) => f.param).join(", ")} or jobs.`,
        );
      }

      const updated = await userService.updateUser(String(user.id || user._id), update, actor);
      return ToolOutcome.success({
        summary: `Updated ${updated.fullName || updated.email}`,
        data: { updated: true, changed: Object.keys(update), user: _brief(updated) },
      });
    },
  });

/**
 * Promotion and demotion, on its own.
 *
 * The service refuses a role the actor may not assign, so this cannot be used
 * to climb. What it adds is a sentence that says both roles: "junior →
 * manager" is a thing somebody can judge in the second they spend on a
 * confirmation, and "update the user" is not.
 */
const changeUserRole = ({ actor }) =>
  defineTool({
    name: "change_user_role",
    category: CATEGORY,
    description:
      "Change what a user is: their role. You can only assign a role more " +
      "junior than the signed-in user's own. This does not touch the grants " +
      "they hold — read those with get_user_permissions.",
    writes: true,
    // Changes what somebody may reach, for as long as nobody notices.
    risk: RISK.HIGH,
    parameters: [
      { name: "id", required: true, description: "The user id." },
      { name: "role", required: true, description: "The new role.", allowed: ROLES },
    ],
    confirmation: (call) =>
      `Change this user's role to "${call.getString("role")}"? It changes what ` +
      "they can reach everywhere in the app.",
    gate: _gate(actor, "update"),
    deniedReason: "The signed-in user cannot update members.",
    handler: async (call) => {
      const { user, failure } = await _load(call.getString("id"));
      if (failure) return failure;

      const from = user.role;
      const to = call.getString("role");
      if (from === to) {
        return ToolOutcome.failure(`${user.fullName || user.email} is already ${to}.`);
      }

      // Refused here as well as in the service: a demotion of somebody senior
      // is not an escalation, so sanitizeUserWrite would allow it, and
      // "remove the manager's authority" is not something a junior should
      // reach through a sentence either.
      if (!_mayActOn(actor, user)) {
        return ToolOutcome.failure(_outranksMessage(user));
      }

      const updated = await userService.updateUserRole(String(user.id || user._id), to, actor);
      return ToolOutcome.success({
        summary: `${updated.fullName || updated.email}: ${from} → ${updated.role}`,
        data: { updated: true, from, to: updated.role, user: _brief(updated) },
      });
    },
  });

/**
 * Locking an account, and letting it back in.
 *
 * This is the reversible way to take somebody out, and the one the prompt
 * steers towards: `blocked` stops them signing in and keeps every record they
 * are attached to intact. Deleting is the other way, and it is not reversible.
 */
const setUserStatus = ({ actor }) =>
  defineTool({
    name: "set_user_status",
    category: CATEGORY,
    description:
      "Lock or unlock a user's account: active lets them in, blocked and " +
      "inactive keep them out, pending is for an account not finished yet. " +
      "Prefer this to delete_user when somebody is leaving or suspended: it " +
      "can be undone and it keeps their records.",
    writes: true,
    // Locking somebody out of their work is not a small thing, even undone in
    // one call: the hours between are theirs.
    risk: RISK.HIGH,
    parameters: [
      { name: "id", required: true, description: "The user id." },
      { name: "status", required: true, description: "The new status.", allowed: STATUSES },
    ],
    confirmation: (call) => {
      const status = call.getString("status");
      return status === "active"
        ? "Let this user back in (status = active)?"
        : `Set this user's account to "${status}"? They stop being able to sign `
          + "in. Nothing is erased, and setting it back to active undoes it.";
    },
    gate: _gate(actor, "update"),
    deniedReason: "The signed-in user cannot update members.",
    handler: async (call) => {
      const { user, failure } = await _load(call.getString("id"));
      if (failure) return failure;

      const from = user.status;
      const to = call.getString("status");
      if (from === to) {
        return ToolOutcome.failure(`${user.fullName || user.email} is already ${to}.`);
      }
      if (!_mayActOn(actor, user)) {
        return ToolOutcome.failure(_outranksMessage(user));
      }

      const updated = await userService.updateUserStatus(
        String(user.id || user._id),
        to,
        actor,
      );
      return ToolOutcome.success({
        summary: `${updated.fullName || updated.email}: ${from} → ${updated.status}`,
        data: { updated: true, from, to: updated.status, user: _brief(updated) },
      });
    },
  });

/**
 * Removing a user for good.
 *
 * Unlike a company, a user has no retired state to move to — the row goes.
 * So this tool does not pretend otherwise: the confirmation says it cannot be
 * undone and names the reversible alternative, and the description tells the
 * model to offer that alternative first. What it must never do is quietly
 * block the account and report a deletion; a person who asked for one and got
 * the other cannot tell from the answer.
 */
const deleteUser = ({ actor }) =>
  defineTool({
    name: "delete_user",
    category: CATEGORY,
    description:
      "Permanently remove a user. This cannot be undone and there is no " +
      "retired state to fall back on: the record goes, and anything of theirs " +
      "that points at it is left pointing at nothing. If the person is " +
      "leaving, suspended, or might come back, say so and use set_user_status " +
      "with blocked instead. Look the user up first so the right one is named.",
    writes: true,
    risk: RISK.HIGH,
    parameters: [
      { name: "id", required: true, description: "The user id." },
      {
        name: "full_name",
        description: "Their name, so the user is asked about a name rather than an id.",
      },
    ],
    confirmation: (call) =>
      `Permanently delete the user "${call.getString("full_name") || call.getString("id")}"? ` +
      "This cannot be undone: the account and its record are removed, not " +
      "retired. To keep the record and only stop them signing in, cancel and " +
      "ask to block them instead.",
    gate: _gate(actor, "delete"),
    deniedReason: "The signed-in user cannot delete members.",
    handler: async (call) => {
      const { user, failure } = await _load(call.getString("id"));
      if (failure) return failure;

      const id = String(user.id || user._id);
      if (String(actor && actor.id) === id) {
        return ToolOutcome.failure(
          "That is the signed-in user's own account. Deleting it here would " +
            "end this conversation along with it; it has to be done from " +
            "account settings.",
        );
      }
      if (!_mayActOn(actor, user)) {
        return ToolOutcome.failure(_outranksMessage(user));
      }

      const removed = await userService.deleteUser(id, actor);
      return ToolOutcome.success({
        summary: `Deleted ${removed.fullName || removed.email}`,
        data: { deleted: true, permanent: true, user: _brief(removed) },
      });
    },
  });

const buildUserTools = (context) => [
  listUsers(context),
  findUserByName(context),
  getUser(context),
  countUsers(context),
  getUserPermissions(context),
  updateUser(context),
  changeUserRole(context),
  setUserStatus(context),
  deleteUser(context),
];

module.exports = { buildUserTools };
