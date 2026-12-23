const { defineTool, ToolOutcome, PARAM_TYPES } = require("../../../core/ai_agent/agentTool");
const engine = require("../../../core/access/permissionEngine");
const { scopeEnforced } = require("../../../core/access/accessConfig");
const { resolveCompanyForUser } = require("../../../core/access/companyResolver");
const { RESOURCES, CONTRACT_KINDS, CONTRACT_STATUSES, POSTING_STATUSES } =
  require("../../hr/hrConstants");

const contractService = require("../../hr/services/contractService");
const documentService = require("../../hr/services/documentService");
const postingService = require("../../hr/services/postingService");
const applicationService = require("../../hr/services/applicationService");

/**
 * What the assistant can do with HR.
 *
 * Read-only, with one exception. Writing a contract, ending one, or hiring
 * somebody each need dates, a reason and a wage laid out where a person can
 * read them before they commit — a confirmation card in a chat is a poor
 * place for that. Those stay on their screens, and the assistant answers
 * about them and says where to go.
 *
 * The exception is `move_application`, which is genuinely one fact ("move
 * Sara to Interview"), is reversible, and goes through the same confirmation
 * the other writes in this registry do.
 *
 * Every tool resolves the company from the caller and gates on the same
 * resource the HR routes gate on, so the chat can reach exactly what the
 * screens can reach and nothing else.
 */

const CATEGORY = "hr";

/** The caller's company, the same way `hrController` resolves it. */
const _company = (userId) => resolveCompanyForUser(userId, null);

const _gate = (actor, resource, action) => () =>
  !scopeEnforced() || engine.canAny(actor, resource, action);

/**
 * A contract as the model is shown it.
 *
 * Both statuses, and labelled. The derived one is what is true today; the
 * stored one is what somebody decided. A model told only "expired" cannot
 * tell a contract that lapsed from one that was terminated.
 */
const _contract = (row) => ({
  id: String(row.id || row._id),
  employee: row.employee ? row.employee.fullName || row.employee.email : String(row.userId),
  employee_id: String(row.employee ? row.employee.id || row.employee._id : row.userId),
  job_title: row.jobTitle || "",
  kind: row.kind,
  start_date: row.startDate || null,
  end_date: row.endDate || null,
  status: row.status,
  stored_status: row.storedStatus ?? row.status,
  ...(row.daysRemaining === null || row.daysRemaining === undefined
    ? {}
    : { days_remaining: row.daysRemaining }),
});

const _document = (row) => ({
  id: String(row.id || row._id),
  employee: row.employee ? row.employee.fullName || row.employee.email : String(row.userId),
  employee_id: String(row.employee ? row.employee.id || row.employee._id : row.userId),
  title: row.title,
  kind: row.kind,
  expires_at: row.expiresAt || null,
  status: row.status,
  ...(row.daysRemaining === null || row.daysRemaining === undefined
    ? {}
    : { days_remaining: row.daysRemaining }),
  verified: Boolean(row.verifiedAt),
});

const _posting = (row) => ({
  id: String(row.id || row._id),
  title: row.title,
  status: row.status,
  is_public: Boolean(row.isPublic),
  employment_kind: row.employmentKind,
  work_mode: row.workMode,
  place: [row.city, row.country].filter(Boolean).join(", "),
  openings: row.openings,
  filled: row.filledCount || 0,
});

const listContracts = ({ userId, actor }) =>
  defineTool({
    name: "list_contracts",
    category: CATEGORY,
    description:
      "List or search employment contracts. Use this for 'show me the " +
      "contracts', 'what kind of contract does someone have', and to find a " +
      "contract id. Contracts are also called agreements or employment terms.",
    parameters: [
      { name: "search", description: "Match an employee's name or a job title." },
      {
        name: "status",
        description:
          "Only contracts in this state. 'expiring' and 'expired' are worked " +
          "out from the dates, not set by anyone.",
        allowed: [...CONTRACT_STATUSES],
      },
      { name: "kind", description: "Only this kind.", allowed: [...CONTRACT_KINDS] },
      { name: "limit", type: PARAM_TYPES.INTEGER, description: "Defaults to 20, maximum 50." },
    ],
    gate: _gate(actor, RESOURCES.CONTRACT, "view"),
    deniedReason: "You cannot view employment contracts.",
    handler: async (call) => {
      const companyId = await _company(userId);
      const result = await contractService.listContracts(companyId, {
        search: call.getString("search"),
        status: call.getString("status"),
        kind: call.getString("kind"),
        limit: call.getIntInRange("limit", { min: 1, max: 50, fallback: 20 }),
      });

      return ToolOutcome.success({
        summary: `${result.contracts.length} of ${result.total} contracts`,
        data: { total: result.total, contracts: result.contracts.map(_contract) },
      });
    },
  });

const employeeContract = ({ userId, actor }) =>
  defineTool({
    name: "get_employee_contract",
    category: CATEGORY,
    description:
      "One person's contract and their earlier ones. Use this for 'what is " +
      "Ahmed's contract', 'when does their contract end', 'how long have " +
      "they been here'. Get the employee id from list_users first.",
    parameters: [
      {
        name: "employee_id",
        required: true,
        description: "The person, from list_users or find_user_by_name.",
      },
    ],
    gate: _gate(actor, RESOURCES.CONTRACT, "view"),
    deniedReason: "You cannot view employment contracts.",
    handler: async (call) => {
      const employeeId = call.getString("employee_id");
      if (!employeeId) return ToolOutcome.failure("An employee id is required.");

      const companyId = await _company(userId);
      const [current, all] = await Promise.all([
        contractService.currentContractFor(companyId, employeeId),
        contractService.listContracts(companyId, { userId: employeeId, limit: 50 }),
      ]);

      return ToolOutcome.success({
        summary: current
          ? `${current.jobTitle || current.kind} · ${current.status}`
          : "no contract in force",
        data: {
          current: current ? _contract(current) : null,
          history: all.contracts.map(_contract),
        },
      });
    },
  });

const contractsExpiring = ({ userId, actor }) =>
  defineTool({
    name: "contracts_expiring",
    category: CATEGORY,
    description:
      "Contracts ending soon, and ones that already ended. Use this for " +
      "'what needs renewing', 'whose contract is about to expire', 'is " +
      "anything overdue'.",
    parameters: [
      {
        name: "days",
        type: PARAM_TYPES.INTEGER,
        description: "How far ahead to look, in days. Defaults to 60.",
      },
    ],
    gate: _gate(actor, RESOURCES.CONTRACT, "view"),
    deniedReason: "You cannot view employment contracts.",
    handler: async (call) => {
      const companyId = await _company(userId);
      const days = call.getInt("days");
      const result = await contractService.expiringContracts(companyId, {
        // The service's own default when none was given, rather than a second
        // copy of the number here.
        ...(days === null ? {} : { withinDays: Math.min(Math.max(days, 1), 365) }),
      });

      return ToolOutcome.success({
        summary: `${result.contracts.length} due, ${result.expiredCount} already expired`,
        data: {
          window_days: result.withinDays,
          expired_count: result.expiredCount,
          contracts: result.contracts.map(_contract),
        },
      });
    },
  });

const documentsExpiring = ({ userId, actor }) =>
  defineTool({
    name: "documents_expiring",
    category: CATEGORY,
    description:
      "Employee documents expiring soon or already expired — passports, work " +
      "permits, visas, licences, certificates. Use this for 'whose papers " +
      "are expiring', 'which permits need renewing'.",
    parameters: [
      {
        name: "days",
        type: PARAM_TYPES.INTEGER,
        description: "How far ahead to look, in days. Defaults to 30.",
      },
    ],
    gate: _gate(actor, RESOURCES.DOCUMENT, "view"),
    deniedReason: "You cannot view employee documents.",
    handler: async (call) => {
      const companyId = await _company(userId);
      const days = call.getInt("days");
      const result = await documentService.expiringDocuments(companyId, {
        ...(days === null ? {} : { withinDays: Math.min(Math.max(days, 1), 365) }),
      });

      return ToolOutcome.success({
        summary: `${result.documents.length} due, ${result.expiredCount} already expired`,
        data: {
          window_days: result.withinDays,
          expired_count: result.expiredCount,
          documents: result.documents.map(_document),
        },
      });
    },
  });

const listPostings = ({ userId, actor }) =>
  defineTool({
    name: "list_job_postings",
    category: CATEGORY,
    description:
      "The positions being hired for — also called job postings, openings, " +
      "vacancies or jobs. Use this for 'what are we hiring for', 'which " +
      "positions are open', 'is the job published'.",
    parameters: [
      { name: "status", description: "Only positions in this state.", allowed: [...POSTING_STATUSES] },
      { name: "limit", type: PARAM_TYPES.INTEGER, description: "Defaults to 20, maximum 50." },
    ],
    gate: _gate(actor, RESOURCES.JOB_POSTING, "view"),
    deniedReason: "You cannot view job postings.",
    handler: async (call) => {
      const companyId = await _company(userId);
      const result = await postingService.listPostings(companyId, {
        status: call.getString("status"),
        limit: call.getIntInRange("limit", { min: 1, max: 50, fallback: 20 }),
      });

      return ToolOutcome.success({
        summary: `${result.postings.length} of ${result.total} positions`,
        data: { total: result.total, positions: result.postings.map(_posting) },
      });
    },
  });

const listApplications = ({ userId, actor }) =>
  defineTool({
    name: "list_applications",
    category: CATEGORY,
    description:
      "Who has applied, and what stage each of them is at. Use this for 'who " +
      "applied', 'how many candidates', 'who is in the interview stage', " +
      "'show me the hiring pipeline'.",
    parameters: [
      {
        name: "posting_id",
        description:
          "Only candidates for this position, from list_job_postings. Leave " +
          "it out for all of them.",
      },
    ],
    gate: _gate(actor, RESOURCES.JOB_APPLICATION, "view"),
    deniedReason: "You cannot view job applications.",
    handler: async (call) => {
      const companyId = await _company(userId);
      const pipeline = await applicationService.board(companyId, {
        postingId: call.getString("posting_id") || null,
      });

      return ToolOutcome.success({
        summary: `${pipeline.total} candidates`,
        data: {
          total: pipeline.total,
          stages: (pipeline.columns || []).map((column) => ({
            stage_id: String(column.stage.id || column.stage._id),
            stage: column.stage.name,
            count: column.count,
            candidates: (column.applications || []).map((row) => ({
              id: String(row.id || row._id),
              name: [row.candidate?.firstName, row.candidate?.lastName]
                .filter(Boolean)
                .join(" "),
              position: row.postingTitle || "",
              source: row.source,
              status: row.status,
            })),
          })),
          // Surfaced rather than dropped: these are candidates whose stage
          // was deleted, and leaving them out of the answer is how somebody
          // gets forgotten.
          not_in_any_stage: (pipeline.unassigned || []).map((row) => ({
            id: String(row.id || row._id),
            name: [row.candidate?.firstName, row.candidate?.lastName]
              .filter(Boolean)
              .join(" "),
          })),
        },
      });
    },
  });

const moveApplication = ({ userId, actor }) =>
  defineTool({
    name: "move_application",
    category: CATEGORY,
    // The one HR write the chat does. One fact, reversible, confirmed first.
    writes: true,
    description:
      "Move a candidate to a different stage of the hiring process, for " +
      "example from Screening to Interview. Get both ids from " +
      "list_applications first.",
    parameters: [
      { name: "application_id", required: true, description: "The candidate." },
      {
        name: "stage_id",
        required: true,
        description: "The stage to move them to — the id, not the name.",
      },
    ],
    confirmation: (call) =>
      `Move this candidate to the stage ${call.getString("stage_id")}?`,
    gate: _gate(actor, RESOURCES.JOB_APPLICATION, "update"),
    deniedReason: "You cannot move job applications.",
    handler: async (call) => {
      const applicationId = call.getString("application_id");
      const stageId = call.getString("stage_id");
      if (!applicationId || !stageId) {
        return ToolOutcome.failure("Both an application id and a stage id are required.");
      }

      const companyId = await _company(userId);
      const moved = await applicationService.moveApplication(
        companyId,
        applicationId,
        { stageId },
        userId
      );

      return ToolOutcome.success({
        summary: `${[moved.candidate?.firstName, moved.candidate?.lastName]
          .filter(Boolean)
          .join(" ")} → ${moved.stageName || stageId}`,
        data: {
          id: String(moved.id || moved._id),
          stage: moved.stageName || null,
          status: moved.status,
        },
      });
    },
  });

const buildHrTools = (context) => [
  listContracts(context),
  employeeContract(context),
  contractsExpiring(context),
  documentsExpiring(context),
  listPostings(context),
  listApplications(context),
  moveApplication(context),
];

module.exports = { buildHrTools };
