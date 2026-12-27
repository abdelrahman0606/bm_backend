const { ToolRegistry } = require("../../../core/ai_agent/toolRegistry");
const { buildAppTools } = require("./appTools");
const { buildAttendanceTools } = require("./attendanceTools");
const { buildCompanyTools } = require("./companyTools");
const { buildHrTools } = require("./hrTools");
const { buildInvitationTools } = require("./invitationTools");
const { buildMemoryTools } = require("./memoryTools");
const { buildNavigationTools } = require("./navigationTools");
const { buildScheduleTools } = require("./scheduleTools");
const { buildUserTools } = require("./userTools");
const { buildWhatsappTools } = require("./whatsappTools");

/**
 * Everything the assistant can do, assembled in one place.
 *
 * New capabilities are added here and nowhere else: a tool that is in the
 * registry is in the prompt, is callable, and is checked — there is no second
 * list to keep in step. A feature that wants to be reachable from the chat
 * contributes its own `build*Tools(context)` and one line below.
 *
 * The registry is built per request rather than once at boot, because every
 * tool closes over the caller: `actor` is the one `attachActor` loaded from
 * the database for this request, so a handler can only ever reach what this
 * caller may reach. A shared registry would have to take the caller as an
 * argument on every call, and one tool forgetting to would be a hole.
 */

/**
 * @param {object} context
 * @param {string} context.userId  The authenticated user's id.
 * @param {object} context.actor   The permission engine's actor for them.
 * @param {string} [context.authorization]  Their `Authorization` header, for a
 *   tool whose work is done by another service that must know who is asking.
 * @param {string} [context.timeZone]  Theirs, for reading "at nine".
 * @param {string} [context.companyId]  The company they have open.
 * @param {string} [context.platform]  What they are on: "android", "windows"...
 */
const buildToolRegistry = (context) => {
  if (!context || !context.userId || !context.actor) {
    throw new Error("buildToolRegistry needs { userId, actor }.");
  }

  return new ToolRegistry()
    .registerAll(buildAppTools(context))
    .registerAll(buildCompanyTools(context))
    .registerAll(buildUserTools(context))
    .registerAll(buildInvitationTools(context))
    .registerAll(buildAttendanceTools(context))
    .registerAll(buildHrTools(context))
    .registerAll(buildWhatsappTools(context))
    .registerAll(buildScheduleTools(context))
    .registerAll(buildMemoryTools(context))
    .registerAll(buildNavigationTools(context));
};

module.exports = { buildToolRegistry };
