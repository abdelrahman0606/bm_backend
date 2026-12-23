const { defineTool, ToolOutcome } = require("../../../core/ai_agent/agentTool");
const engine = require("../../../core/access/permissionEngine");
const { scopeEnforced } = require("../../../core/access/accessConfig");

/**
 * Taking the person to a screen.
 *
 * This is the one thing the assistant does that this process cannot carry out
 * itself: the screens are in the Flutter client. So `open_screen` does not
 * navigate — it *names* a destination, and the answer carries that name back
 * as `navigate` for the client to act on.
 *
 * Keys, not routes. A route is the client's business and changes when the
 * client's router changes; a key is a name both sides agreed on. The client
 * maps the key to its own route and is free to re-organise its routing
 * without a backend release.
 *
 * Each destination names the permission it needs, so the model is shown only
 * the screens this caller could actually open — offering to take somebody to
 * a screen that will bounce them is worse than saying it cannot.
 */

const CATEGORY = "application";

/**
 * Where the assistant can send somebody.
 *
 * `resource` null means "any signed-in user". Everything else is checked
 * against the same permission engine the routes use.
 */
const DESTINATIONS = [
  { key: "companies", resource: "company", description: "The list of companies." },
  { key: "departments", resource: "department", description: "Departments of the active company." },
  { key: "employees", resource: "member", description: "Employees and HR." },
  { key: "hr", resource: "member", description: "Human resources: contracts, documents, hiring." },
  { key: "contracts", resource: "employmentContract", description: "Employment contracts." },
  { key: "employee_documents", resource: "employeeDocument", description: "Employee documents and their expiry dates." },
  { key: "hiring", resource: "jobPosting", description: "Job postings and the candidates applying." },
  { key: "careers_site", resource: "careersSite", description: "The public careers page and its settings." },
  { key: "all_users", resource: "member", description: "Every user of the deployment." },
  { key: "attendance", resource: "attendance", description: "Attendance." },
  { key: "attendance_list", resource: "attendance", description: "Recorded attendance." },
  { key: "my_day", resource: null, description: "The signed-in user's day." },
  { key: "time_management", resource: null, description: "Tracked time." },
  { key: "accounting", resource: "financialDocument", description: "Accounting." },
  { key: "social_media", resource: null, description: "Social media publishing." },
  { key: "my_devices", resource: null, description: "This user's devices." },
  { key: "device_policy", resource: "device", description: "Device control policies." },
  { key: "notifications", resource: null, description: "Notifications." },
  { key: "settings", resource: null, description: "Application settings." },
  { key: "profile", resource: null, description: "The user's own profile." },
  { key: "assistant", resource: null, description: "This chat." },
];

const _mayOpen = (actor, destination) => {
  if (destination.resource === null) return true;
  if (!scopeEnforced()) return true;
  return engine.canAny(actor, destination.resource, "view");
};

const listScreens = ({ actor }) =>
  defineTool({
    name: "list_screens",
    category: CATEGORY,
    description:
      "The screens this user can be taken to. Call this before open_screen " +
      "when you are not sure a screen exists or what it is called.",
    handler: async () => {
      const open = DESTINATIONS.filter((destination) => _mayOpen(actor, destination));
      return ToolOutcome.success({
        summary: `${open.length} screens`,
        data: {
          screens: open.map(({ key, description }) => ({ key, description })),
        },
      });
    },
  });

const openScreen = ({ actor }) =>
  defineTool({
    name: "open_screen",
    category: CATEGORY,
    description:
      "Take the user to a screen of the application. Use this when they ask " +
      "to go, open, show or navigate somewhere. The answer should still say " +
      "in words where they are being taken.",
    parameters: [
      {
        name: "screen",
        required: true,
        description: "The destination key, from list_screens.",
        allowed: DESTINATIONS.map((destination) => destination.key),
      },
    ],
    // Not a write: nothing changes, and asking "may I open a screen?" for
    // something the person just asked for is a confirmation nobody wants.
    handler: async (call) => {
      const key = call.getString("screen");
      const destination = DESTINATIONS.find((item) => item.key === key);

      if (!destination) {
        return ToolOutcome.failure(
          `There is no screen called "${key}". Call list_screens to see them.`
        );
      }

      if (!_mayOpen(actor, destination)) {
        return ToolOutcome.failure(
          `This user cannot open ${destination.key}.`
        );
      }

      return ToolOutcome.success({
        summary: `opening ${destination.key}`,
        // `navigate` is what the service lifts into the answer. The client
        // watches for it and does the routing.
        data: { navigate: destination.key, description: destination.description },
      });
    },
  });

const buildNavigationTools = (context) => [listScreens(context), openScreen(context)];

module.exports = { buildNavigationTools, DESTINATIONS };
