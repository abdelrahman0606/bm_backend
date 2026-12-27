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
 * and the id it needs to act on it.
 *
 * The logo is reported as a yes or a no and never as itself. A file record
 * carries replicas, a checksum and a storage path — nothing the model can use
 * and nothing it can say out loud — but *whether there is one* decides what
 * it answers when somebody asks for the logo, and it had no way to know.
 * `get_company_logo` is how the picture itself reaches the screen.
 */
const _brief = (company) => ({
  id: String(company.id || company._id),
  title: company.title,
  ...(company.description ? { description: company.description } : {}),
  is_primary: Boolean(company.isPrimary),
  has_logo: Boolean(_logoOf(company)),
  created_at: company.createdAt,
});

/**
 * The company's logo as a file record, or null.
 *
 * A company saved before the field existed has no `logo` at all, and one
 * whose logo was removed has `{}` — both mean there is no picture, and only
 * a record with something to fetch by counts as one.
 */
const _logoOf = (company) => {
  const logo = company?.logo;
  if (!logo || typeof logo !== "object") return null;
  const hasSomething =
    Boolean(logo.id) || Boolean(logo.fileName) || (Array.isArray(logo.replicas) && logo.replicas.length > 0);
  return hasSomething ? logo : null;
};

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
      "List the companies the signed-in user can see. Use this only to answer " +
      '"what companies do we have". ' +
      "Do NOT use it to find one company by name — find_company_by_name and " +
      "get_company_logo both take a name and search for it themselves. " +
      "Listing everything to pick one out is the slow way round.",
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
      "Find a company by name — a word or two of it is enough, in any order. " +
      "Returns the company's details in full, so there is no need to call " +
      "get_company afterwards: answer from what this gives you.",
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

      // Best first: the search ranks what it matched, so the row somebody
      // actually named comes before one that merely mentions it.
      const [best, next] = result.companies;
      const named = (company) => String(company.title).trim().toLowerCase();
      const asked = String(name).trim().toLowerCase();

      // One row, or one that is plainly the one: answer with it, in full.
      // Making the model call get_company next would cost a round trip to
      // learn what this already knows — and a round trip is seconds, not
      // milliseconds, because it is a question put to a model.
      const decisive =
        result.companies.length === 1 || (named(best) === asked && named(next) !== asked);

      if (decisive) {
        return ToolOutcome.success({
          summary: best.title,
          data: {
            found: true,
            searched_for: name,
            company: _brief(best),
            ...(result.companies.length > 1
              ? {
                  also_matched: result.companies.slice(1, 4).map((c) => c.title),
                  hint:
                    "Others matched the words, but this one is the name they " +
                    "said. Use it unless they say otherwise.",
                }
              : {}),
          },
        });
      }

      return ToolOutcome.success({
        summary: `${result.companies.length} companies match "${name}"`,
        data: {
          found: true,
          searched_for: name,
          matches: result.companies.map(_brief),
          hint: "Several matched and none is plainly the one. Ask which they mean.",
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
        description:
          "The company id. If you only have a name, call find_company_by_name " +
          "instead of this — it searches by name and returns the same details.",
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

/**
 * The company's logo, as a picture on the screen.
 *
 * The model gets a yes or a no and the file's name; the client gets the
 * record it needs to fetch the image. Those go down different channels on
 * purpose — see `ToolOutcome`.
 *
 * It takes a name as readily as an id, because "show me Acme's logo" is one
 * request and should not cost two round trips to the model to answer: looking
 * the name up here is a database query, and asking the model to look it up
 * first is a question put to a service across the network.
 */
const getCompanyLogo = ({ userId, actor }) =>
  defineTool({
    name: "get_company_logo",
    category: CATEGORY,
    description:
      "Show the user a company's logo. Takes the company id, or its name if " +
      'you do not have the id. Use this for "show me the logo", "what is ' +
      'their logo" and anything else that asks to see it — the picture is ' +
      'put on the screen for them, so say something short like "here it is" ' +
      'in "reply" and do not describe the image, which you cannot see.',
    parameters: [
      {
        name: "id",
        description: "The company id, if you have it.",
      },
      {
        name: "name",
        description: "The company name, if you do not have the id.",
      },
    ],
    gate: _gate(actor, "view"),
    deniedReason: "The signed-in user cannot view companies.",
    handler: async (call) => {
      const id = call.getString("id");
      const name = call.getString("name");

      if (!id && !name) {
        return ToolOutcome.failure("Give either the company id or its name.");
      }

      let company = null;
      if (id) {
        company = await companyService.getCompanyById(id, userId, actor);
      } else {
        const result = await companyService.getCompanies(
          { page: 0, limit: 5, search: name },
          userId,
          actor,
        );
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
        // The list comes back best-first, so the first row is the one meant
        // — unless two of them are equally good a match, which is a question
        // for the user and not a guess for this.
        if (result.companies.length > 1) {
          const [first, second] = result.companies;
          if (String(first.title).toLowerCase() !== String(name).toLowerCase() &&
              String(second.title).toLowerCase() !== String(name).toLowerCase()) {
            return ToolOutcome.success({
              summary: `${result.companies.length} companies match "${name}"`,
              data: {
                found: true,
                searched_for: name,
                matches: result.companies.map(_brief),
                hint: "Several matched. Ask the user which one they mean.",
              },
            });
          }
        }
        [company] = result.companies;
      }

      const logo = _logoOf(company);
      const title = company.title;

      if (!logo) {
        return ToolOutcome.success({
          summary: `${title} has no logo`,
          data: {
            company: { id: String(company.id || company._id), title },
            has_logo: false,
            hint: "There is no logo. Say so, and offer to set one if they attach a picture.",
          },
        });
      }

      return ToolOutcome.success({
        summary: `${title} — ${logo.fileName || "logo"}`,
        // What the model is told: that there is one, and what it is called.
        // Not the record — see the note on `show` in ToolOutcome.
        data: {
          company: { id: String(company.id || company._id), title },
          has_logo: true,
          file_name: logo.fileName || null,
          mime: logo.mimeType || null,
          hint: "The picture is on the user's screen already. Do not describe it.",
        },
        // What the client is given: the record itself, so it can fetch and
        // render the image the same way every other screen in the app does.
        show: {
          files: [
            {
              ...logo,
              shownFor: { type: "company", id: String(company.id || company._id), title },
            },
          ],
        },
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
        description:
          "The company id. If you only have a name, call find_company_by_name " +
          "instead of this — it searches by name and returns the same details.",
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
  getCompanyLogo(context),
  countCompanies(context),
  createCompany(context),
  updateCompany(context),
  deleteCompany(context),
  deleteCompanies(context),
];

module.exports = { buildCompanyTools };
