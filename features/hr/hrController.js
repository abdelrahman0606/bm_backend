const { resolveCompanyForUser } = require("../../core/access/companyResolver");

const contractService = require("./services/contractService");
const documentService = require("./services/documentService");
const selfService = require("./services/selfServiceService");
const rosterService = require("./services/rosterService");
const postingService = require("./services/postingService");
const applicationService = require("./services/applicationService");
const stageService = require("./services/stageService");
const careersService = require("./services/careersService");
const careersExportService = require("./services/careersExportService");
const { actorOf } = require("../../core/access/accessMiddleware");
const { scopeEnforced } = require("../../core/access/accessConfig");
const engine = require("../../core/access/permissionEngine");
const {
  RESOURCES: ACCOUNTING_RESOURCES,
} = require("../accounting/accountingConstants");

/**
 * The HR endpoints.
 *
 * Every handler resolves the company through the same resolver the rest of the
 * API uses, from the authenticated user **and** the company the caller names.
 *
 * Naming one is not a way around anything: `resolveCompanyForUser` answers a
 * company the caller does not belong to with a 403 rather than with their own,
 * which is the check every other feature relies on. Refusing to read it at all
 * was the stricter-looking choice and the wrong one — it left HR pinned to the
 * first of the caller's companies, so somebody in two of them opened company
 * B's HR and was shown company A's roster, and a document filed from that
 * screen was refused for a person the screen had just listed.
 *
 * The response envelope is the project's: `{success, data, pagination?,
 * message}`.
 */

/** The company the caller named, from wherever this request carries it. */
const _claimedCompany = (req) => {
  const sources = [req.query, req.body, req.params];
  for (const source of sources) {
    const claimed = source && source.companyId;
    if (claimed !== undefined && claimed !== null && String(claimed).trim() !== "") {
      return String(claimed).trim();
    }
  }
  return null;
};

const _company = (req) => resolveCompanyForUser(req.userId, _claimedCompany(req));

/**
 * Whether this caller may read what employees are paid.
 *
 * The HR routes are gated on `employmentContract` and `employeeDocument`.
 * Salary is not either of those — it is `employeeFinance`, the accounting
 * resource — so a reader who holds the contract permission and nothing else
 * sees the engagement without the pay.
 *
 * Decided exactly as `accountingRoute` decides it, deliberately: the same
 * figure is already readable at `GET /accounting/employees/:id`, and a second
 * rule here would be a second way to reach it. While entity scope is off the
 * role floor applies, which is `manager` for a read, as it is there.
 */
const _maySeePay = (req) => {
  const actor = actorOf(req);
  if (!actor || !actor.isAuthenticated) return false;
  if (scopeEnforced()) {
    return engine.canAny(actor, ACCOUNTING_RESOURCES.employeeFinance, "view");
  }
  return engine.isAtLeast(actor.role, "manager");
};

const ok = (res, data, message, extra = {}) =>
  res.status(200).json({ success: true, data, message, ...extra });

const created = (res, data, message) =>
  res.status(201).json({ success: true, data, message });

/** Wraps a handler so each one does not repeat the same try/catch. */
const handler = (fn) => async (req, res, next) => {
  try {
    await fn(req, res, next);
  } catch (error) {
    next(error);
  }
};

// ── Contracts ───────────────────────────────────────────────────────────────

exports.listContracts = handler(async (req, res) => {
  const companyId = await _company(req);
  const { contracts, total, limit, skip } = await contractService.listContracts(
    companyId,
    req.query
  );
  return ok(res, contracts, "Contracts fetched", {
    pagination: { total, limit, skip },
  });
});

exports.getContract = handler(async (req, res) => {
  const companyId = await _company(req);
  const contract = await contractService.getContract(companyId, req.params.id);
  return ok(res, contract, "Contract fetched");
});

exports.createContract = handler(async (req, res) => {
  const companyId = await _company(req);
  const contract = await contractService.createContract(
    companyId,
    req.body,
    req.userId
  );
  return created(res, contract, "Contract created");
});

exports.updateContract = handler(async (req, res) => {
  const companyId = await _company(req);
  const contract = await contractService.updateContract(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(res, contract, "Contract updated");
});

/**
 * Answers with **both** contracts.
 *
 * The client's list has to replace two rows, not one: the contract that was
 * renewed is no longer the active one. Returning only the successor would
 * leave a screen showing two active contracts for the same person until the
 * next refresh.
 */
exports.renewContract = handler(async (req, res) => {
  const companyId = await _company(req);
  const result = await contractService.renewContract(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return created(res, result, "Contract renewed");
});

exports.terminateContract = handler(async (req, res) => {
  const companyId = await _company(req);
  const contract = await contractService.terminateContract(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(res, contract, "Contract terminated");
});

exports.expiringContracts = handler(async (req, res) => {
  const companyId = await _company(req);
  const result = await contractService.expiringContracts(companyId, {
    withinDays: req.query.withinDays,
  });
  return ok(res, result, "Expiring contracts fetched");
});

exports.employeeContract = handler(async (req, res) => {
  const companyId = await _company(req);
  const contract = await contractService.currentContractFor(
    companyId,
    req.params.userId
  );
  return ok(
    res,
    contract,
    contract ? "Contract fetched" : "This employee has no active contract"
  );
});

// ── Documents ───────────────────────────────────────────────────────────────

/**
 * The company's documents.
 *
 * Named `listDocuments` and reachable at `GET /documents`, which is what the
 * Documents screen asks for. The handler that used to carry this name read
 * `req.params.userId` and so only ever worked under `/employees/:userId` —
 * that one is `employeeDocuments` below.
 */
exports.listDocuments = handler(async (req, res) => {
  const companyId = await _company(req);
  const { documents, total, limit, skip, asOf, withinDays, filteredByDerivedStatus } =
    await documentService.listDocuments(companyId, req.query);

  return ok(
    res,
    documents,
    "Documents fetched",
    {
      pagination: { total, limit, skip },
      meta: { asOf, withinDays, filteredByDerivedStatus },
    }
  );
});

/** One employee's documents. */
exports.employeeDocuments = handler(async (req, res) => {
  const companyId = await _company(req);
  const documents = await documentService.listForEmployee(
    companyId,
    req.params.userId,
    { kind: req.query.kind, windowDays: req.query.withinDays }
  );
  return ok(res, documents, "Documents fetched");
});

exports.createDocument = handler(async (req, res) => {
  const companyId = await _company(req);
  const document = await documentService.createDocument(
    companyId,
    req.body,
    req.userId
  );
  return created(res, document, "Document filed");
});

exports.updateDocument = handler(async (req, res) => {
  const companyId = await _company(req);
  const document = await documentService.updateDocument(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(res, document, "Document updated");
});

exports.verifyDocument = handler(async (req, res) => {
  const companyId = await _company(req);
  const document = await documentService.verifyDocument(
    companyId,
    req.params.id,
    req.userId
  );
  return ok(res, document, "Document verified");
});

/**
 * Removes the record. The file itself is left in the file store, because this
 * feature does not own it — the same upload may be attached to a contract or a
 * leave request.
 */
exports.deleteDocument = handler(async (req, res) => {
  const companyId = await _company(req);
  const result = await documentService.deleteDocument(companyId, req.params.id);
  return ok(res, result, "Document removed");
});

exports.expiringDocuments = handler(async (req, res) => {
  const companyId = await _company(req);
  const result = await documentService.expiringDocuments(companyId, {
    withinDays: req.query.withinDays,
    kind: req.query.kind,
  });
  return ok(res, result, "Expiring documents fetched");
});

// ── Self-service ────────────────────────────────────────────────────────────

/**
 * The caller's own employment.
 *
 * `req.userId` comes from the verified token. There is deliberately no way to
 * ask this endpoint about anybody else: a `userId` parameter here would turn
 * self-service into a staff directory that needs no permission to read.
 */
exports.myEmployment = handler(async (req, res) => {
  const companyId = await _company(req);
  const data = await selfService.myEmployment(companyId, req.userId, {
    year: req.query.year,
  });
  return ok(res, data, "Employment fetched");
});

// ── The workforce ───────────────────────────────────────────────────────────

/**
 * The people, with each one's HR standing.
 *
 * An employee is a user: this starts from the company's members and hangs the
 * HR records off them, so somebody with nothing filed yet still appears — and
 * is the row HR most needs to see.
 */
exports.listEmployees = handler(async (req, res) => {
  const companyId = await _company(req);
  const { employees, total, limit, skip, asOf, year, filteredByDerivedStatus } =
    // The resolved company last, so it wins. Spread the other way round the
    // query could put its own `companyId` back over it — including a blank
    // one, which `_claimedCompany` deliberately reads as "none".
    await rosterService.listEmployees({ ...req.query, companyId });

  return ok(
    res,
    { employees, asOf, year, filteredByDerivedStatus },
    "Employees fetched",
    { pagination: { total, limit, skip } }
  );
});

/** The headline numbers, counted across the company rather than the page. */
exports.workforceSummary = handler(async (req, res) => {
  const companyId = await _company(req);
  const data = await rosterService.workforceSummary({
    companyId,
    withinDays: req.query.withinDays,
  });
  return ok(res, data, "Workforce summary fetched");
});

/**
 * One employee's whole record, for HR.
 *
 * The same assembly as `/me` with the employee's own view lifted — their
 * contract, its history, their documents and their leave in one call, because
 * a profile tab that needed four would make four.
 */
exports.employeeFile = handler(async (req, res) => {
  const companyId = await _company(req);
  const data = await selfService.employeeFile(companyId, req.params.userId, {
    year: req.query.year,
    includeSalary: _maySeePay(req),
  });
  return ok(res, data, "Employee record fetched");
});

// ── Recruitment: postings ───────────────────────────────────────────────────

exports.listPostings = handler(async (req, res) => {
  const companyId = await _company(req);
  const { postings, total, limit, skip } = await postingService.listPostings(
    companyId,
    req.query
  );
  return ok(res, postings, "Job postings fetched", {
    pagination: { total, limit, skip },
  });
});

exports.getPosting = handler(async (req, res) => {
  const companyId = await _company(req);
  const posting = await postingService.getPosting(companyId, req.params.id);
  return ok(res, posting, "Job posting fetched");
});

exports.createPosting = handler(async (req, res) => {
  const companyId = await _company(req);
  const posting = await postingService.createPosting(companyId, req.body, req.userId);
  return created(res, posting, "Job posting created");
});

exports.updatePosting = handler(async (req, res) => {
  const companyId = await _company(req);
  const posting = await postingService.updatePosting(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(res, posting, "Job posting updated");
});

/**
 * Publishing answers with the public path the posting is now reachable at, so
 * the client can show a link the recruiter can copy rather than making them
 * work out the URL.
 */
exports.publishPosting = handler(async (req, res) => {
  const companyId = await _company(req);
  const posting = await postingService.publishPosting(companyId, req.params.id, req.userId, {
    isPublic: req.body?.isPublic !== false,
  });
  const { site } = await careersService.getSite(companyId, req.userId);
  return ok(
    res,
    { posting, publicPath: `/careers/${site.slug}/${posting.slug}` },
    "Job posting published"
  );
});

exports.pausePosting = handler(async (req, res) => {
  const companyId = await _company(req);
  const posting = await postingService.pausePosting(companyId, req.params.id, req.userId);
  return ok(res, posting, "Job posting paused");
});

exports.closePosting = handler(async (req, res) => {
  const companyId = await _company(req);
  const posting = await postingService.closePosting(companyId, req.params.id, req.userId, {
    filled: Boolean(req.body?.filled),
  });
  return ok(res, posting, posting.status === "filled" ? "Job posting filled" : "Job posting closed");
});

// ── Recruitment: stages ─────────────────────────────────────────────────────

exports.listStages = handler(async (req, res) => {
  const companyId = await _company(req);
  const stages = await stageService.listStages(companyId, { postingId: req.query.postingId });
  return ok(res, stages, "Stages fetched");
});

exports.createStage = handler(async (req, res) => {
  const companyId = await _company(req);
  const stage = await stageService.createStage(companyId, req.body, req.userId);
  return created(res, stage, "Stage created");
});

exports.updateStage = handler(async (req, res) => {
  const companyId = await _company(req);
  const stage = await stageService.updateStage(companyId, req.params.id, req.body, req.userId);
  return ok(res, stage, "Stage updated");
});

exports.deleteStage = handler(async (req, res) => {
  const companyId = await _company(req);
  const result = await stageService.deleteStage(companyId, req.params.id);
  return ok(res, result, "Stage removed");
});

exports.reorderStages = handler(async (req, res) => {
  const companyId = await _company(req);
  const stages = await stageService.reorderStages(companyId, req.body?.order, req.userId);
  return ok(res, stages, "Stages reordered");
});

// ── Recruitment: applications ───────────────────────────────────────────────

exports.listApplications = handler(async (req, res) => {
  const companyId = await _company(req);
  const { applications, total, limit, skip } = await applicationService.listApplications(
    companyId,
    req.query
  );
  return ok(res, applications, "Applications fetched", {
    pagination: { total, limit, skip },
  });
});

/** The kanban, in one round trip. Seven columns would otherwise be seven requests. */
exports.applicationBoard = handler(async (req, res) => {
  const companyId = await _company(req);
  const board = await applicationService.board(companyId, {
    postingId: req.query.postingId,
  });
  return ok(res, board, "Pipeline fetched");
});

exports.getApplication = handler(async (req, res) => {
  const companyId = await _company(req);
  const application = await applicationService.getApplication(companyId, req.params.id);
  return ok(res, application, "Application fetched");
});

/** An HR user adding a candidate by hand: trusted, so it may name the source. */
exports.createApplication = handler(async (req, res) => {
  const companyId = await _company(req);
  const { application, wasExisting } = await applicationService.createApplication(
    companyId,
    req.body,
    req.userId,
    { trusted: true }
  );
  return wasExisting
    ? ok(res, application, "This candidate had already applied; their application was updated")
    : created(res, application, "Application created");
});

exports.moveApplication = handler(async (req, res) => {
  const companyId = await _company(req);
  const application = await applicationService.moveApplication(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(res, application, "Application moved");
});

exports.refuseApplication = handler(async (req, res) => {
  const companyId = await _company(req);
  const application = await applicationService.refuseApplication(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(res, application, "Application refused");
});

/**
 * Marks a candidate hired and answers with what an account and a contract
 * would need. It creates neither — see `applicationService.hireApplication`.
 */
exports.hireApplication = handler(async (req, res) => {
  const companyId = await _company(req);
  const result = await applicationService.hireApplication(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(res, result, "Candidate marked hired");
});

exports.annotateApplication = handler(async (req, res) => {
  const companyId = await _company(req);
  const application = await applicationService.annotateApplication(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(res, application, "Application updated");
});

// ── Careers site ────────────────────────────────────────────────────────────

exports.getCareersSite = handler(async (req, res) => {
  const companyId = await _company(req);
  const { site, resolved } = await careersService.getSite(companyId, req.userId);
  return ok(
    res,
    { site, resolved, publicPath: `/careers/${site.slug}` },
    "Careers site fetched"
  );
});

/**
 * The careers site as a bundle the company can host on their own domain.
 *
 * Answers with the zip itself rather than a link, because a link to a
 * generated file is a second thing to clean up and a second way to leak one.
 *
 * The origin passed down is **how this request arrived**, not a configured
 * public host: in a deployment behind a proxy, `req.get("host")` is the name
 * the caller actually used, which is a better starting point than anything
 * this process could guess. It is a starting point either way — the README in
 * the bundle tells the company to check it, because an address that works from
 * the office may not work from the internet.
 */
exports.exportCareersSite = handler(async (req, res) => {
  const companyId = await _company(req);
  const origin = `${req.protocol}://${req.get("host")}`;
  const { filename, buffer } = await careersExportService.exportSite(companyId, {
    origin,
  });

  return res
    .status(200)
    .set("Content-Type", "application/zip")
    .set("Content-Disposition", `attachment; filename="${filename}"`)
    .set("Content-Length", String(buffer.length))
    .send(buffer);
});

exports.updateCareersSite = handler(async (req, res) => {
  const companyId = await _company(req);
  const site = await careersService.updateSite(companyId, req.body, req.userId);
  const resolved = await careersService.resolve(site);
  return ok(
    res,
    { site, resolved, publicPath: `/careers/${site.slug}` },
    "Careers site updated"
  );
});
