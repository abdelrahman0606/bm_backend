const { defineTool, ToolOutcome, PARAM_TYPES } = require("../../../core/ai_agent/agentTool");
const { RISK } = require("../../../core/ai_agent/agentPolicy");
const engine = require("../../../core/access/permissionEngine");
const { scopeEnforced } = require("../../../core/access/accessConfig");
const invitationService = require("../../invitations/invitationService");
const companyService = require("../../companies/companyService");
const { rankByRelevance, foldForCompare } = require("../../../core/search/textSearch");

/**
 * What the assistant can do with invitations.
 *
 * An invitation is how somebody joins: it carries a role, an employee type,
 * jobs and an expiry, and registration copies all of that onto the account
 * created from it. So these tools are the assistant writing a future user
 * account, and every one of them goes through `invitationService` — the same
 * path the routes take, with the same ceiling on what may be handed out.
 * See core/access/invitationGuard.js for why that ceiling exists.
 */

const CATEGORY = "invitations";

/** Roles an invitation may name, most senior first. */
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

/** How somebody is employed. Kept in step with the invitation model's enum. */
const EMPLOYEE_TYPES = [
  "internalEmployee",
  "remotelyPartTime",
  "remotelyFullTime",
  "freelancer",
  "visitor",
];

/** The jobs an invitation can name, matching Flutter's `UserJob`. */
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

/** How long an invitation lasts when nobody says. */
const DEFAULT_DAYS = 7;

/** The longest an invitation may be written for. */
const MAX_DAYS = 90;

/**
 * An invitation as the model is shown it.
 *
 * The code and the link are both here because both are the answer: somebody
 * asking for an invitation wants the link to send and the code to read out
 * over the phone when the link does not survive the trip.
 */
const _brief = (invitation) => ({
  id: String(invitation.id || invitation._id),
  code: invitation.regiCode,
  link: invitation.registrationLink ?? null,
  role: invitation.role,
  employee_type: invitation.employeeType,
  jobs: Array.isArray(invitation.jobs) ? invitation.jobs : [],
  status: invitation.status,
  company_id: String(invitation.companyId ?? ""),
  expires_at: invitation.expiredAt,
  // Said plainly, because "expired" is the question somebody actually has
  // about an invitation and a date is work to compare.
  has_expired:
    invitation.status === "pending" &&
    Boolean(invitation.expiredAt) &&
    new Date(invitation.expiredAt) < new Date(),
});

/** Whether the caller may do `action` to members at all. */
const _gate = (actor, action) => () =>
  !scopeEnforced() || engine.canAny(actor, "member", action);

/**
 * The company an invitation is for, resolved from whatever was given.
 *
 * A name is resolved here rather than by making the model look it up first:
 * "invite a designer to Acme" is one request, and a lookup here is a database
 * query while a lookup by the model is a question put to a service across the
 * network. See the same reasoning on `get_company_logo`.
 */
const _resolveCompany = async ({ id, name, userId, actor }) => {
  if (id) {
    const company = await companyService.getCompanyById(id, userId, actor);
    return { company, decisive: true };
  }

  if (!name) return { company: null, decisive: false, reason: "no_company" };

  const result = await companyService.getCompanies(
    { page: 0, limit: 20, search: name },
    userId,
    actor
  );
  const ranked = rankByRelevance(result.companies, name, "title");
  if (ranked.length === 0) return { company: null, decisive: false, ranked };

  // A stricter standard than the reads use, and deliberately.
  //
  // `bestMatchOf` calls a prefix match decisive when nothing else starts with
  // the word — which is right for showing a logo, where being wrong costs a
  // glance. Here being wrong puts somebody in the wrong company with a role
  // and a working code. So: the only row there is, or the one actually called
  // that. "Kingdom" with both "Kingdom Touch" and "Achievement Kingdom" on
  // the books is a question, not a best guess.
  const asked = foldForCompare(name);
  const exact = ranked.filter((row) => foldForCompare(row.title) === asked);
  if (exact.length === 1) return { company: exact[0], decisive: true, ranked };
  if (ranked.length === 1) return { company: ranked[0], decisive: true, ranked };

  return { company: ranked[0], decisive: false, ranked };
};

/** The expiry date `days` from now, clamped to something sensible. */
const _expiryFromDays = (days) => {
  const asked = Number.isFinite(days) && days > 0 ? Math.floor(days) : DEFAULT_DAYS;
  const capped = Math.min(asked, MAX_DAYS);
  const at = new Date();
  at.setDate(at.getDate() + capped);
  return { expiredAt: at, days: capped, capped: capped !== asked };
};

const createInvitation = ({ userId, actor }) =>
  defineTool({
    name: "create_invitation",
    category: CATEGORY,
    description:
      "Create an invitation and return its registration code and link, to " +
      "send to somebody joining. Takes the company by name or id — there is " +
      "no need to look the company up first. The role must be below the " +
      "signed-in user's own.",
    writes: true,
    // It takes nothing away, but it hands out a role and a link that works
    // for anybody holding it, which is a thing other people will see and act
    // on. That is the line between low and high.
    risk: RISK.HIGH,
    parameters: [
      {
        name: "role",
        required: true,
        description: `The role the invited person gets. One of: ${ROLES.join(", ")}.`,
      },
      {
        name: "company",
        description:
          "The company's name, or part of it. Give this or company_id.",
      },
      {
        name: "company_id",
        description: "The company id, when it is already known.",
      },
      {
        name: "employee_type",
        description: `How they are employed. One of: ${EMPLOYEE_TYPES.join(", ")}. Defaults to internalEmployee.`,
      },
      {
        name: "jobs",
        type: PARAM_TYPES.STRING_LIST,
        description: `What they will do. Any of: ${JOBS.join(", ")}.`,
      },
      {
        name: "days",
        type: PARAM_TYPES.INTEGER,
        description: `How many days the invitation lasts. Defaults to ${DEFAULT_DAYS}, at most ${MAX_DAYS}.`,
      },
    ],
    confirmation: (call) => {
      const role = call.getString("role");
      const where = call.getString("company") || call.getString("company_id") || "the company";
      const { days } = _expiryFromDays(call.getInt("days"));
      const jobs = call.getStringList("jobs");
      const doing = jobs.length > 0 ? ` (${jobs.join(", ")})` : "";
      return (
        `Create an invitation to ${where} as "${role}"${doing}, valid for ` +
        `${days} days? Anybody holding the code can register with this role.`
      );
    },
    gate: _gate(actor, "create"),
    deniedReason: "The signed-in user cannot invite members.",
    handler: async (call) => {
      const role = call.getString("role").trim();
      if (!ROLES.includes(role)) {
        return ToolOutcome.failure(
          `"${role}" is not a role. Use one of: ${ROLES.join(", ")}.`
        );
      }

      const employeeType = (call.getString("employee_type") || "internalEmployee").trim();
      if (!EMPLOYEE_TYPES.includes(employeeType)) {
        return ToolOutcome.failure(
          `"${employeeType}" is not an employee type. ` +
            `Use one of: ${EMPLOYEE_TYPES.join(", ")}.`
        );
      }

      const jobs = call.getStringList("jobs").map((job) => String(job).trim());
      const unknownJobs = jobs.filter((job) => !JOBS.includes(job));
      if (unknownJobs.length > 0) {
        return ToolOutcome.failure(
          `Not a job: ${unknownJobs.join(", ")}. Use any of: ${JOBS.join(", ")}.`
        );
      }

      const { company, decisive, ranked, reason } = await _resolveCompany({
        id: call.getString("company_id"),
        name: call.getString("company"),
        userId,
        actor,
      });

      if (reason === "no_company") {
        return ToolOutcome.failure(
          "An invitation needs a company. Give its name or its id."
        );
      }
      if (!company) {
        return ToolOutcome.success({
          summary: "No such company",
          data: {
            created: false,
            hint:
              "No company matched that name. Ask which company they mean, or " +
              "offer to list them.",
          },
        });
      }
      if (!decisive) {
        return ToolOutcome.success({
          summary: "Several companies matched",
          data: {
            created: false,
            matched: (ranked || []).slice(0, 5).map((c) => ({
              id: String(c.id || c._id),
              title: c.title,
            })),
            hint: "Ask the user which company they mean before inviting anybody.",
          },
        });
      }

      const { expiredAt, days, capped } = _expiryFromDays(call.getInt("days"));

      const invitation = await invitationService.createInvitation(
        {
          companyId: String(company.id || company._id),
          // What the app's own form sends. The type describes the account
          // being created, not the invitation, and every invited account is
          // a personal one.
          type: "personal",
          role,
          employeeType,
          jobs,
          expiredAt,
        },
        actor
      );

      const brief = _brief(invitation);
      const link = brief.link ? `\n${brief.link}` : "";
      return ToolOutcome.success({
        summary: `${brief.code} · ${role} · ${company.title}`,
        report: {
          en: `The invitation to ${company.title} as ${role} is ready. Code: ${brief.code}. It expires in ${days} days.${link}`,
          ar: `الدعوة لشركة ${company.title} بدور ${role} جاهزة. الكود: ${brief.code}. صالحة لمدة ${days} يوم.${link}`,
        },
        data: {
          created: true,
          invitation: brief,
          company: { id: String(company.id || company._id), title: company.title },
          ...(capped
            ? { note: `Shortened to the ${MAX_DAYS}-day maximum.` }
            : {}),
          hint:
            "Give the user both the link and the code: a link does not always " +
            `survive being forwarded. It expires in ${days} days.`,
        },
      });
    },
  });

const listInvitations = ({ actor }) =>
  defineTool({
    name: "list_invitations",
    category: CATEGORY,
    description:
      "Invitations that have been sent out, newest first, with their codes " +
      "and links. Use it to answer who has been invited, or to find one to " +
      "renew or revoke.",
    parameters: [
      {
        name: "search",
        description: "Part of a code, a role or a job.",
      },
      {
        name: "status",
        description:
          "pending, accepted, rejected, expired, cancelled or revoked. " +
          "Accepted ones are left out unless asked for.",
      },
      {
        name: "role",
        description: "Only invitations for this role.",
      },
      {
        name: "limit",
        type: PARAM_TYPES.INTEGER,
        description: "How many to return. Defaults to 10.",
      },
    ],
    gate: _gate(actor, "view"),
    deniedReason: "The signed-in user cannot view invitations.",
    handler: async (call) => {
      const result = await invitationService.getInvitations({
        page: 0,
        limit: call.getInt("limit") || 10,
        ...(call.getString("search") ? { search: call.getString("search") } : {}),
        ...(call.getString("status") ? { status: call.getString("status") } : {}),
        ...(call.getString("role") ? { role: call.getString("role") } : {}),
      });

      return ToolOutcome.success({
        summary: `${result.pagination.total} invitation(s)`,
        data: {
          invitations: result.invitations.map(_brief),
          total: result.pagination.total,
        },
      });
    },
  });

const renewInvitation = ({ actor }) =>
  defineTool({
    name: "renew_invitation",
    category: CATEGORY,
    description:
      "Push an invitation's expiry date further out, so a code that has run " +
      "out can be used. The code itself does not change.",
    writes: true,
    risk: RISK.LOW,
    parameters: [
      {
        name: "code",
        required: true,
        description: "The registration code of the invitation to renew.",
      },
      {
        name: "days",
        type: PARAM_TYPES.INTEGER,
        description: `How many more days from now. Defaults to ${DEFAULT_DAYS}, at most ${MAX_DAYS}.`,
      },
    ],
    confirmation: (call) => {
      const { days } = _expiryFromDays(call.getInt("days"));
      return `Renew invitation ${call.getString("code")} for another ${days} days?`;
    },
    gate: _gate(actor, "update"),
    deniedReason: "The signed-in user cannot change invitations.",
    handler: async (call) => {
      const code = call.getString("code").trim().toUpperCase();
      const found = await invitationService.getInvitations({
        page: 0,
        limit: 1,
        search: code,
      });
      const invitation = found.invitations[0];
      if (!invitation) {
        return ToolOutcome.failure(`No invitation has the code "${code}".`);
      }
      if (invitation.status === "accepted") {
        return ToolOutcome.failure(
          "That invitation has already been used, so renewing it would do " +
            "nothing. Create a new one instead."
        );
      }

      const { expiredAt, days } = _expiryFromDays(call.getInt("days"));
      const updated = await invitationService.updateInvitation(
        String(invitation.id),
        { expiredAt, status: "pending" },
        actor
      );

      return ToolOutcome.success({
        summary: `${code} · ${days} more days`,
        data: { renewed: true, invitation: _brief(updated) },
      });
    },
  });

const revokeInvitation = ({ actor }) =>
  defineTool({
    name: "revoke_invitation",
    category: CATEGORY,
    description:
      "Stop an invitation being used, by its code. The invitation stays on " +
      "record as revoked; it is not deleted.",
    writes: true,
    risk: RISK.HIGH,
    parameters: [
      {
        name: "code",
        required: true,
        description: "The registration code of the invitation to revoke.",
      },
    ],
    confirmation: (call) =>
      `Revoke invitation ${call.getString("code")}? Anybody holding that code ` +
      "will no longer be able to register with it.",
    gate: _gate(actor, "update"),
    deniedReason: "The signed-in user cannot change invitations.",
    handler: async (call) => {
      const code = call.getString("code").trim().toUpperCase();
      const found = await invitationService.getInvitations({
        page: 0,
        limit: 1,
        search: code,
      });
      const invitation = found.invitations[0];
      if (!invitation) {
        return ToolOutcome.failure(`No invitation has the code "${code}".`);
      }
      if (invitation.status === "accepted") {
        return ToolOutcome.failure(
          "That invitation has already been used: somebody registered with it, " +
            "and the record is what links their account to its company. " +
            "Revoking it would cut them off. Block or remove the account instead."
        );
      }

      // Revoked, not deleted. The assistant has no business destroying a
      // record of who was invited and by whom — and `status` is what stops a
      // code working, so revoking does the whole job.
      const updated = await invitationService.updateInvitation(
        String(invitation.id),
        { status: "revoked" },
        actor
      );

      return ToolOutcome.success({
        summary: `${code} revoked`,
        data: { revoked: true, invitation: _brief(updated) },
      });
    },
  });

const buildInvitationTools = (context) => [
  createInvitation(context),
  listInvitations(context),
  renewInvitation(context),
  revokeInvitation(context),
];

module.exports = {
  buildInvitationTools,
  ROLES,
  EMPLOYEE_TYPES,
  JOBS,
  DEFAULT_DAYS,
  MAX_DAYS,
};
