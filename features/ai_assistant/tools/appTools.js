const { defineTool, ToolOutcome, PARAM_TYPES } = require("../../../core/ai_agent/agentTool");
const engine = require("../../../core/access/permissionEngine");
const {
  RESOURCE_TYPES,
  PERMISSION_ACTIONS,
  ALL_ENTITIES,
} = require("../../../core/access/permissionModel");
const userService = require("../../users/userService");

/**
 * What the assistant can tell the user about themselves.
 *
 * These answer the questions that come before every other one — who am I,
 * what am I allowed to do — so the model does not have to ask the person for
 * facts the request already carries.
 */

const CATEGORY = "application";

const _brief = (user) => ({
  id: String(user.id || user._id),
  full_name: user.fullName,
  email: user.email,
  role: user.role,
  employee_type: user.employeeType,
  status: user.status,
  ...(user.phone ? { phone: user.phone } : {}),
});

const whoAmI = ({ userId, actor }) =>
  defineTool({
    name: "who_am_i",
    category: CATEGORY,
    description:
      "The signed-in user: their name, email, role and employee type. Use " +
      'this for "who am I", and whenever the user says "me", "my" or "mine" ' +
      "and you need their id.",
    handler: async () => {
      const user = await userService.getUserById(userId);
      if (!user) {
        return ToolOutcome.failure("The signed-in user could not be read.");
      }
      return ToolOutcome.success({
        summary: user.fullName || user.email || String(userId),
        data: {
          user: _brief(user),
          // The role is the actor's, loaded from the database by the token —
          // the same value every permission check uses.
          role: actor.role,
          is_master: actor.isMaster,
          permission_count: (actor.permissions || []).length,
        },
      });
    },
  });

const checkMyPermission = ({ actor }) =>
  defineTool({
    name: "check_my_permission",
    category: CATEGORY,
    description:
      "Whether the signed-in user is allowed to do something. Use this " +
      "before telling the user they cannot do an operation, and to answer " +
      '"can I delete companies".',
    parameters: [
      {
        name: "resource_type",
        required: true,
        description: "The kind of thing the action is on.",
        allowed: RESOURCE_TYPES,
      },
      {
        name: "action",
        required: true,
        description: "The operation.",
        allowed: PERMISSION_ACTIONS,
      },
      {
        name: "entity_id",
        description:
          "The id of the one entity to check. Leave it out to ask whether " +
          "they may do this to any entity of that type at all.",
      },
    ],
    handler: async (call) => {
      const resource = call.getString("resource_type");
      const action = call.getString("action");
      const entityId = call.getString("entity_id");

      const allowed = entityId
        ? engine.can(actor, resource, action, entityId)
        : engine.canAny(actor, resource, action);

      return ToolOutcome.success({
        summary: allowed ? `Allowed: ${action} ${resource}` : `Not allowed: ${action} ${resource}`,
        data: {
          resource_type: resource,
          action,
          ...(entityId ? { entity_id: entityId } : { scope: "any" }),
          allowed,
        },
      });
    },
  });

const listMyPermissions = ({ actor }) =>
  defineTool({
    name: "list_my_permissions",
    category: CATEGORY,
    description:
      "Every grant the signed-in user holds, as resource type, entity and " +
      "actions. Use this to explain what they can and cannot reach.",
    parameters: [
      {
        name: "resource_type",
        description: "Only grants on this kind of thing. Leave out for all of them.",
        allowed: RESOURCE_TYPES,
      },
      {
        name: "limit",
        type: PARAM_TYPES.INTEGER,
        description: "How many to return. Defaults to 50, maximum 200.",
        example: 50,
      },
    ],
    handler: async (call) => {
      const resource = call.getString("resource_type");
      const limit = call.getIntInRange("limit", { min: 1, max: 200, fallback: 50 });

      const all = (actor.permissions || []).filter(
        (grant) => !resource || grant.resourceType === resource,
      );

      return ToolOutcome.success({
        summary: actor.isMaster
          ? "master: everything"
          : `${all.length} grant${all.length === 1 ? "" : "s"}`,
        data: {
          role: actor.role,
          // A master holds no stored grants and needs none, which would read
          // as "no access" if it were not said.
          is_master: actor.isMaster,
          ...(actor.isMaster
            ? { note: "A master may do anything; stored grants are not consulted." }
            : {}),
          total: all.length,
          grants: all.slice(0, limit).map((grant) => ({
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
 * @param {object} context `{ userId, actor }` — closed over by the handlers,
 *   so a tool can only ever reach what this request's caller may reach.
 */
const buildAppTools = (context) => [
  whoAmI(context),
  checkMyPermission(context),
  listMyPermissions(context),
];

module.exports = { buildAppTools };
