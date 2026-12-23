const { defineTool, ToolOutcome, PARAM_TYPES } = require("../../../core/ai_agent/agentTool");
const { RISK } = require("../../../core/ai_agent/agentPolicy");
const engine = require("../../../core/access/permissionEngine");
const { scopeEnforced } = require("../../../core/access/accessConfig");
const companyService = require("../../companies/companyService");

/**
 * What the assistant can do with companies.
 *
 * Every tool goes through `companyService`, the same path the routes take, so
 * the permission checks, the access scope and the failure handling are the
 * ones the application already enforces. Nothing here touches the Company
 * model — an assistant that queried it directly would be a second set of
 * rules to keep in step with the first.
 */

const CATEGORY = "companies";

/**
 * A company as the model is shown it: the fields someone would ask about,
 * and the id it needs to act on it. The logo and the audit stamps are left
 * out — they cost context and answer nothing.
 */
const _brief = (company) => ({
  id: String(company.id || company._id),
  title: company.title,
  ...(company.description ? { description: company.description } : {}),
  is_primary: Boolean(company.isPrimary),
  created_at: company.createdAt,
});

/**
 * Whether the caller may do `action` to companies at all.
 *
 * Mirrors `companyRoute`: the check only bites while entity-scope
 * enforcement is staged on, so the assistant refuses exactly what the routes
 * refuse and nothing more.
 */
const _gate = (actor, action) => () =>
  !scopeEnforced() || engine.canAny(actor, "company", action);

const listCompanies = ({ userId, actor }) =>
  defineTool({
    name: "list_companies",
    category: CATEGORY,
    description:
      "List the companies the signed-in user can see. Use this to answer " +
      '"what companies do we have" and to find a company id by name.',
    parameters: [
      {
        name: "search",
        description: "Filter by name. Leave out to list all of them.",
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
    deniedReason: "The signed-in user cannot view companies.",
    handler: async (call) => {
      const limit = call.getIntInRange("limit", { min: 1, max: 50, fallback: 20 });
      const page = call.getIntInRange("page", { min: 1, max: 1000, fallback: 1 });
      const search = call.getString("search");

      const result = await companyService.getCompanies(
        // The service pages from zero; the model is told pages start at one,
        // because that is what a person means by "the second page".
        { page: page - 1, limit, ...(search ? { search } : {}) },
        userId,
        actor,
      );

      return ToolOutcome.success({
        summary: `${result.companies.length} of ${result.pagination.total} companies`,
        data: {
          count: result.companies.length,
          total: result.pagination.total,
          page,
          companies: result.companies.map(_brief),
        },
      });
    },
  });

const findCompanyByName = ({ userId, actor }) =>
  defineTool({
    name: "find_company_by_name",
    category: CATEGORY,
    description:
      "Find a company by its exact or near name, when the user named it and " +
      "you need its id.",
    parameters: [
      {
        name: "name",
        required: true,
        description: "The company name as the user said it.",
      },
    ],
    gate: _gate(actor, "view"),
    deniedReason: "The signed-in user cannot view companies.",
    handler: async (call) => {
      const name = call.getString("name");
      const result = await companyService.getCompanies(
        { page: 0, limit: 10, search: name },
        userId,
        actor,
      );

      // Not found is an answer, not a breakage: the model should say so and
      // offer to list them, which is what the hint asks for.
      if (result.companies.length === 0) {
        return ToolOutcome.success({
          summary: `No company matching "${name}"`,
          data: {
            found: false,
            searched_for: name,
            hint: "No company by that name. Offer to list the companies instead.",
          },
        });
      }

      return ToolOutcome.success({
        summary:
          result.companies.length === 1
            ? result.companies[0].title
            : `${result.companies.length} companies match "${name}"`,
        data: {
          found: true,
          searched_for: name,
          matches: result.companies.map(_brief),
          ...(result.companies.length > 1
            ? { hint: "Several matched. Ask the user which one they mean." }
            : {}),
        },
      });
    },
  });

const getCompany = ({ userId, actor }) =>
  defineTool({
    name: "get_company",
    category: CATEGORY,
    description: "One company by its id, with its details.",
    parameters: [
      {
        name: "id",
        required: true,
        description: "The company id. Look it up with find_company_by_name first.",
      },
    ],
    gate: _gate(actor, "view"),
    deniedReason: "The signed-in user cannot view companies.",
    handler: async (call) => {
      const company = await companyService.getCompanyById(call.getString("id"), userId, actor);
      return ToolOutcome.success({
        summary: company.title,
        data: { company: _brief(company) },
      });
    },
  });

const countCompanies = ({ userId, actor }) =>
  defineTool({
    name: "count_companies",
    category: CATEGORY,
    description:
      'How many companies the signed-in user can see. Use this for "how many ' +
      'companies do we have" rather than listing them and counting.',
    parameters: [
      {
        name: "search",
        description: "Count only those whose name matches. Leave out for all of them.",
      },
    ],
    gate: _gate(actor, "view"),
    deniedReason: "The signed-in user cannot view companies.",
    handler: async (call) => {
      const search = call.getString("search");
      const result = await companyService.getCompanies(
        // One row, because the count comes from the pagination, not the page.
        { page: 0, limit: 1, ...(search ? { search } : {}) },
        userId,
        actor,
      );
      return ToolOutcome.success({
        summary: `${result.pagination.total} companies`,
        data: { count: result.pagination.total, ...(search ? { search } : {}) },
      });
    },
  });

const createCompany = ({ userId, actor }) =>
  defineTool({
    name: "create_company",
    category: CATEGORY,
    description:
      'Create a company. Say which company was created in "reply" afterwards.',
    writes: true,
    // Adding a company takes nothing away and the user sees the result at
    // once, so in smart mode this goes through without a question. What
    // would a confirmation here even ask — "create the company you just
    // asked me to create?"
    risk: RISK.LOW,
    parameters: [
      {
        name: "title",
        required: true,
        description: "The company name.",
      },
      {
        name: "description",
        description: "A short description. Optional.",
      },
      {
        name: "is_primary",
        type: PARAM_TYPES.BOOLEAN,
        description: "Whether this is the primary company. Defaults to false.",
      },
      {
        name: "logo",
        type: PARAM_TYPES.ATTACHMENT,
        description:
          "The company logo, as the key of a file the user attached. Use " +
          "this when they attached a picture and said it is the logo.",
      },
    ],
    confirmation: (call) => `Create a company called "${call.getString("title")}"?`,
    gate: _gate(actor, "create"),
    deniedReason: "The signed-in user cannot create companies.",
    handler: async (call) => {
      const title = call.getString("title");
      const description = call.getString("description");
      const isPrimary = call.getBool("is_primary");

      // By the time a handler runs, an attachment parameter holds the file
      // the client uploaded, not the key the model wrote: the runner swapped
      // it. So this is an object or nothing — never a key, and never
      // anything the model composed.
      const logo = call.getObject("logo");

      const company = await companyService.createCompany(
        {
          title,
          ...(description ? { description } : {}),
          ...(isPrimary === null ? {} : { isPrimary }),
          ...(logo ? { logo } : {}),
          // Required by the model, and the caller has no list to count from.
          index: await companyService.nextCompanyIndex(),
        },
        userId,
      );

      return ToolOutcome.success({
        summary: `Created "${company.title}"`,
        data: { created: true, company: _brief(company) },
      });
    },
  });

const updateCompany = ({ userId, actor }) =>
  defineTool({
    name: "update_company",
    category: CATEGORY,
    description:
      "Change a company's name, description, logo or primary flag. Only the " +
      "parameters you send are changed.",
    writes: true,
    // An edit to one company, visible immediately and undoable by making the
    // opposite edit. The field that is not undoable that way is isDeleted,
    // and this tool cannot set it: retiring goes through delete_company.
    risk: RISK.LOW,
    parameters: [
      {
        name: "id",
        required: true,
        description: "The company id. Look it up with find_company_by_name first.",
      },
      { name: "title", description: "The new name." },
      { name: "description", description: "The new description." },
      {
        name: "is_primary",
        type: PARAM_TYPES.BOOLEAN,
        description: "Whether this becomes the primary company.",
      },
      {
        name: "logo",
        type: PARAM_TYPES.ATTACHMENT,
        description:
          "A new logo, as the key of a file the user attached. Use this when " +
          "they attached a picture and said to use it as the logo.",
      },
    ],
    confirmation: (call) => {
      const changes = ["title", "description", "is_primary"]
        .filter((key) => call.has(key))
        .map((key) => `${key} = ${call.getString(key)}`);
      // Named, not printed: the value here is a whole uploaded file, and a
      // confirmation is a sentence a person reads.
      if (call.has("logo") || call.getObject("logo")) changes.push("a new logo");
      return `Update this company (${changes.join(", ") || "no change"})?`;
    },
    gate: _gate(actor, "update"),
    deniedReason: "The signed-in user cannot update companies.",
    handler: async (call) => {
      const update = {};
      if (call.has("title")) update.title = call.getString("title");
      if (call.has("description")) update.description = call.getString("description");
      if (call.getBool("is_primary") !== null) update.isPrimary = call.getBool("is_primary");

      // Already the uploaded file by now, not the key: see create_company.
      const logo = call.getObject("logo");
      if (logo) update.logo = logo;

      if (Object.keys(update).length === 0) {
        return ToolOutcome.failure(
          "Nothing to change: send at least one of title, description, " +
            "is_primary or logo.",
        );
      }

      const company = await companyService.updateCompany(
        call.getString("id"),
        update,
        userId,
        actor,
      );

      return ToolOutcome.success({
        summary: `Updated "${company.title}"`,
        data: { updated: true, company: _brief(company) },
      });
    },
  });

const deleteCompany = ({ userId, actor }) =>
  defineTool({
    name: "delete_company",
    category: CATEGORY,
    description:
      "Delete one company: it stops being listed, and its data stays. Look " +
      "the company up first so the user is asked about the right one. To " +
      "delete several, use delete_companies instead of calling this in a row.",
    writes: true,
    // Takes something out of circulation. Reversible by an administrator,
    // which is not the same as reversible by the person clicking, so this
    // asks even in smart mode.
    risk: RISK.HIGH,
    parameters: [
      {
        name: "id",
        required: true,
        description: "The company id.",
      },
      {
        name: "title",
        description:
          "The company's name, so the user is asked about a name rather than an id.",
      },
    ],
    confirmation: (call) =>
      `Delete the company "${call.getString("title") || call.getString("id")}"? ` +
      "It stops appearing in companies. Nothing is erased: an administrator " +
      "can bring it back.",
    gate: _gate(actor, "delete"),
    deniedReason: "The signed-in user cannot delete companies.",
    handler: async (call) => {
      // The retirement the app performs, not the hard delete behind it: one
      // word should not mean two different things depending on whether the
      // user clicked Delete or asked for it in a sentence. updateCompany
      // gates the flag on the delete permission, which is what _gate asked
      // for here anyway.
      const company = await companyService.updateCompany(
        call.getString("id"),
        { isDeleted: true },
        userId,
        actor,
      );
      return ToolOutcome.success({
        summary: `Deleted "${company.title}"`,
        data: { deleted: true, company: _brief(company) },
      });
    },
  });

/**
 * Retiring a set of companies on one decision.
 *
 * This exists because the single-company tool, used in a row, is not the same
 * thing: the user says "delete companies 5 to 10", which is one decision, and
 * gets asked six questions — so they either answer six times for one choice,
 * or they stop reading by the third. And the loop has a step limit, so a long
 * enough list never reaches its own end. One call, one question, one answer.
 */
const deleteCompanies = ({ userId, actor }) =>
  defineTool({
    name: "delete_companies",
    category: CATEGORY,
    description:
      "Delete several companies at once: they stop being listed, and their " +
      "data stays. Use this whenever the user asks for more than one company " +
      "to go, so they are asked once instead of once per company. List the " +
      "companies first to turn names or positions into ids.",
    writes: true,
    // Always high, whatever the length. One is already a retirement, and the
    // reading that makes this tool worth having — a range the user named
    // loosely — is exactly the reading worth showing back to them before it
    // happens.
    risk: RISK.HIGH,
    parameters: [
      {
        name: "ids",
        type: PARAM_TYPES.STRING_LIST,
        required: true,
        description:
          "The ids of the companies to delete. Every one of them, in a " +
          "single call — do not split a list across several calls.",
      },
      {
        name: "titles",
        type: PARAM_TYPES.STRING_LIST,
        description:
          "Their names, in the same order, so the user is asked about names " +
          "rather than ids.",
      },
    ],
    confirmation: (call) => {
      const ids = call.getStringList("ids");
      const titles = call.getStringList("titles");

      // Named individually up to four, counted beyond that: a confirmation is
      // read in a chat bubble, and forty names in it is a wall nobody reads —
      // which is the failure this tool was written to fix, reappearing one
      // layer up.
      const named =
        titles.length > 0 && titles.length <= 4
          ? titles.map((title) => `"${title}"`).join(", ")
          : null;

      const what =
        named !== null
          ? `${ids.length === 1 ? "the company" : "these companies"}: ${named}`
          : `${ids.length} companies`;

      return (
        `Delete ${what}? They stop appearing in companies. Nothing is ` +
        "erased: an administrator can bring them back."
      );
    },
    gate: _gate(actor, "delete"),
    deniedReason: "The signed-in user cannot delete companies.",
    handler: async (call) => {
      const ids = call.getStringList("ids");
      if (ids.length === 0) {
        return ToolOutcome.failure(
          "No ids to delete. List the companies first and pass their ids.",
        );
      }

      // The retirement, not the hard delete: softDeleteCompanies sets
      // isDeleted and checks the delete permission per company, so a caller
      // who may retire thirty of forty retires thirty and is told about the
      // other ten.
      const result = await companyService.softDeleteCompanies(ids, userId, actor);

      const summary =
        result.skipped.length === 0
          ? `Deleted ${result.deleted.length} ${result.deleted.length === 1 ? "company" : "companies"}`
          : `Deleted ${result.deleted.length} of ${result.requested}`;

      // A batch where nothing could be deleted is a failure, not a success
      // with an empty list: the model would otherwise report "done" for a
      // request that changed nothing at all.
      if (result.deleted.length === 0) {
        return ToolOutcome.failure(
          `None of the ${result.requested} companies could be deleted. ` +
            `${result.skipped.map((entry) => `${entry.title || entry.id}: ${entry.reason}`).join("; ")}`,
        );
      }

      return ToolOutcome.success({
        summary,
        data: {
          deleted: result.deleted.map(_brief),
          deleted_count: result.deleted.length,
          requested: result.requested,
          // Reported, never dropped. The user asked for these too, and a
          // reply that says "done" while three were refused is a lie the
          // model has no way to know it told.
          skipped: result.skipped,
        },
      });
    },
  });

const buildCompanyTools = (context) => [
  listCompanies(context),
  findCompanyByName(context),
  getCompany(context),
  countCompanies(context),
  createCompany(context),
  updateCompany(context),
  deleteCompany(context),
  deleteCompanies(context),
];

module.exports = { buildCompanyTools };
