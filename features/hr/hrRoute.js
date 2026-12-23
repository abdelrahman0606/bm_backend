const express = require("express");

const router = express.Router();
const controller = require("./hrController");
const validator = require("./hrValidator");
const { validatorMiddleware } = require("../../middlewares/validatorMiddleware");
const { verifyAuthToken } = require("../../middlewares/authMiddleware");
const {
  attachActor,
  actorOf,
  requirePermission,
} = require("../../core/access/accessMiddleware");
const { scopeEnforced } = require("../../core/access/accessConfig");
const engine = require("../../core/access/permissionEngine");
const ApiError = require("../../utils/apiError");
const { RESOURCES } = require("./hrConstants");

/**
 * The HR API.
 *
 * Mounted at `/api/v1/hr`, one router per feature, exactly as `/accounting`
 * and `/device-control` are.
 *
 * Authorization has two layers and both matter:
 *
 *  1. `verifyAuthToken` — nothing here is reachable without a session.
 *  2. `gate(resource, action)` — the resource-level check, below.
 *
 * The Flutter client mirrors these gates so it does not offer buttons the
 * server will refuse, but the mirror is a courtesy. The refusal comes from
 * here, because a client can be modified and a client cannot be the boundary.
 */
router.use(verifyAuthToken);
router.use(attachActor);

/**
 * The resource gate, with a role floor for the period before grants exist.
 *
 * Copied in shape from `accountingRoute`, and for the same reason: the rest of
 * the API stages entity-scope enforcement behind `ACCESS_ENFORCE` and falls
 * through to `next()` while it is off. HR cannot do that. Falling through
 * would mean every authenticated employee could read every colleague's
 * contract, salary and passport scan — a far worse failure than a locked-out
 * administrator.
 *
 * The floor is per action, not per feature:
 *
 *  - reading: `manager` and above, because a department head who cannot see
 *    their team's contracts cannot plan around them;
 *  - changing: `admin` and above.
 *
 * Once `ACCESS_ENFORCE` is on, the explicit grants decide and these floors
 * stop applying, exactly like every other resource.
 */
const gate = (resource, action, options) => (req, res, next) => {
  if (scopeEnforced()) {
    return requirePermission(resource, action, options)(req, res, next);
  }

  const actor = actorOf(req);
  if (!actor.isAuthenticated) {
    return next(new ApiError("Authentication required", 401));
  }

  const floor = action === "view" ? "manager" : "admin";
  if (!engine.isAtLeast(actor.role, floor)) {
    return next(
      new ApiError(
        action === "view"
          ? "Only managers and above can view the company's HR records"
          : "Only administrators can change the company's HR records",
        403
      )
    );
  }
  return next();
};

// ─────────────────────────────── Self-service ───────────────────────────────

/**
 * Deliberately **before** the gated routes and deliberately ungated.
 *
 * It answers only for the caller — `req.userId`, from the verified token —
 * so there is nothing here for a permission to protect. Requiring `manager`
 * to read your own contract would mean most employees could not see the
 * document they signed, which is the opposite of what this feature is for.
 */
router.get("/me", controller.myEmployment);

// ─────────────────────────────── The workforce ──────────────────────────────

/**
 * The roster, and one person's record.
 *
 * Gated on the contract permission rather than on a roster permission of its
 * own. Reading who works here together with what is filed about them **is**
 * reading their engagements, and a separate grant would be a way to see the
 * same thing without the permission that governs it.
 *
 * `/employees/summary` is registered before `/employees/:userId` so that
 * "summary" is not read as a user id — Express matches in order.
 */
router.get(
  "/employees",
  gate(RESOURCES.CONTRACT, "view"),
  validator.validateEmployeeListing,
  validatorMiddleware,
  controller.listEmployees
);

router.get(
  "/employees/summary",
  gate(RESOURCES.CONTRACT, "view"),
  validator.validateExpiryWindow,
  validatorMiddleware,
  controller.workforceSummary
);

// ──────────────────────────────── Contracts ─────────────────────────────────

router.get(
  "/contracts",
  gate(RESOURCES.CONTRACT, "view"),
  validator.validateContractListing,
  validatorMiddleware,
  controller.listContracts
);

/**
 * Registered before `/contracts/:id` so that `expiring` is not read as an id.
 * Express matches in order, and `:id` would happily swallow it.
 */
router.get(
  "/contracts/expiring",
  gate(RESOURCES.CONTRACT, "view"),
  validator.validateExpiryWindow,
  validatorMiddleware,
  controller.expiringContracts
);

router.get(
  "/contracts/:id",
  gate(RESOURCES.CONTRACT, "view"),
  controller.getContract
);

router.post(
  "/contracts",
  gate(RESOURCES.CONTRACT, "create"),
  validator.validateContractCreate,
  validatorMiddleware,
  controller.createContract
);

router.put(
  "/contracts/:id",
  gate(RESOURCES.CONTRACT, "update"),
  validator.validateContractUpdate,
  validatorMiddleware,
  controller.updateContract
);

/**
 * Renewal is `create`, not `update`: it writes a new contract. Somebody who
 * may correct a typo in a contract is not thereby somebody who may commit the
 * company to another year of employment.
 */
router.post(
  "/contracts/:id/renew",
  gate(RESOURCES.CONTRACT, "create"),
  validator.validateContractRenew,
  validatorMiddleware,
  controller.renewContract
);

/**
 * Termination is `delete`. It does not remove the contract — nothing here
 * does — but it ends an employment, and that is the gravest action in the
 * feature. It belongs behind the gravest grant.
 */
router.post(
  "/contracts/:id/terminate",
  gate(RESOURCES.CONTRACT, "delete"),
  validator.validateContractTerminate,
  validatorMiddleware,
  controller.terminateContract
);

router.get(
  "/employees/:userId/contract",
  gate(RESOURCES.CONTRACT, "view"),
  controller.employeeContract
);

/**
 * One employee's whole record: contract, its history, documents and leave.
 *
 * Last of the `/employees` routes, so the more specific ones above are
 * matched first. One call rather than four, because a profile tab that needed
 * four would make four every time somebody opened it.
 */
router.get(
  "/employees/:userId",
  gate(RESOURCES.CONTRACT, "view"),
  validator.validateEmployeeFile,
  validatorMiddleware,
  controller.employeeFile
);

// ──────────────────────────────── Documents ─────────────────────────────────

/**
 * The company's documents.
 *
 * This route did not exist. The feature shipped with a listing for one
 * employee and one for what is expiring, and the Documents screen — which
 * opens on everybody — asked for `GET /documents` and got "can't find this
 * route". Registered before `/documents/:id` all the same, since a bare
 * collection and an id are different paths.
 */
router.get(
  "/documents",
  gate(RESOURCES.DOCUMENT, "view"),
  validator.validateDocumentListing,
  validatorMiddleware,
  controller.listDocuments
);

/** Registered before `/documents/:id` so "expiring" is not read as an id. */
router.get(
  "/documents/expiring",
  gate(RESOURCES.DOCUMENT, "view"),
  validator.validateExpiryWindow,
  validatorMiddleware,
  controller.expiringDocuments
);

router.get(
  "/employees/:userId/documents",
  gate(RESOURCES.DOCUMENT, "view"),
  validator.validateEmployeeDocuments,
  validatorMiddleware,
  controller.employeeDocuments
);

router.post(
  "/documents",
  gate(RESOURCES.DOCUMENT, "create"),
  validator.validateDocumentCreate,
  validatorMiddleware,
  controller.createDocument
);

router.put(
  "/documents/:id",
  gate(RESOURCES.DOCUMENT, "update"),
  validator.validateDocumentUpdate,
  validatorMiddleware,
  controller.updateDocument
);

router.post(
  "/documents/:id/verify",
  gate(RESOURCES.DOCUMENT, "update"),
  controller.verifyDocument
);

router.delete(
  "/documents/:id",
  gate(RESOURCES.DOCUMENT, "delete"),
  controller.deleteDocument
);

// ───────────────────────────── Recruitment: stages ──────────────────────────

/**
 * The pipeline columns.
 *
 * Reading them is gated on `jobApplication`, not `jobPosting`: the stages are
 * the board, and somebody who may work a pipeline needs to see its columns
 * whether or not they may write a posting.
 */
router.get(
  "/application-stages",
  gate(RESOURCES.JOB_APPLICATION, "view"),
  controller.listStages
);

router.post(
  "/application-stages",
  gate(RESOURCES.JOB_APPLICATION, "create"),
  validator.validateStageCreate,
  validatorMiddleware,
  controller.createStage
);

router.put(
  "/application-stages/reorder",
  gate(RESOURCES.JOB_APPLICATION, "update"),
  validator.validateStageReorder,
  validatorMiddleware,
  controller.reorderStages
);

router.put(
  "/application-stages/:id",
  gate(RESOURCES.JOB_APPLICATION, "update"),
  validator.validateStageUpdate,
  validatorMiddleware,
  controller.updateStage
);

router.delete(
  "/application-stages/:id",
  gate(RESOURCES.JOB_APPLICATION, "delete"),
  controller.deleteStage
);

// ──────────────────────────── Recruitment: postings ─────────────────────────

router.get(
  "/job-postings",
  gate(RESOURCES.JOB_POSTING, "view"),
  validator.validatePostingListing,
  validatorMiddleware,
  controller.listPostings
);

router.get(
  "/job-postings/:id",
  gate(RESOURCES.JOB_POSTING, "view"),
  controller.getPosting
);

router.post(
  "/job-postings",
  gate(RESOURCES.JOB_POSTING, "create"),
  validator.validatePostingCreate,
  validatorMiddleware,
  controller.createPosting
);

router.put(
  "/job-postings/:id",
  gate(RESOURCES.JOB_POSTING, "update"),
  validator.validatePostingUpdate,
  validatorMiddleware,
  controller.updatePosting
);

/**
 * Publishing is gated on `careersSite`, not on `jobPosting`.
 *
 * It is the one action in the feature that puts something in front of the
 * public, and that is a different decision from writing the text. A recruiter
 * may draft every posting; deciding what the company says to the world belongs
 * with whoever owns the careers site.
 */
router.post(
  "/job-postings/:id/publish",
  gate(RESOURCES.CAREERS_SITE, "update"),
  controller.publishPosting
);

router.post(
  "/job-postings/:id/pause",
  gate(RESOURCES.JOB_POSTING, "update"),
  controller.pausePosting
);

router.post(
  "/job-postings/:id/close",
  gate(RESOURCES.JOB_POSTING, "update"),
  controller.closePosting
);

// ────────────────────────── Recruitment: applications ───────────────────────

/** Registered before `/applications/:id` so `board` is not read as an id. */
router.get(
  "/applications/board",
  gate(RESOURCES.JOB_APPLICATION, "view"),
  controller.applicationBoard
);

router.get(
  "/applications",
  gate(RESOURCES.JOB_APPLICATION, "view"),
  validator.validateApplicationListing,
  validatorMiddleware,
  controller.listApplications
);

router.get(
  "/applications/:id",
  gate(RESOURCES.JOB_APPLICATION, "view"),
  controller.getApplication
);

router.post(
  "/applications",
  gate(RESOURCES.JOB_APPLICATION, "create"),
  validator.validateApplicationCreate,
  validatorMiddleware,
  controller.createApplication
);

router.post(
  "/applications/:id/move",
  gate(RESOURCES.JOB_APPLICATION, "update"),
  validator.validateApplicationMove,
  validatorMiddleware,
  controller.moveApplication
);

router.post(
  "/applications/:id/refuse",
  gate(RESOURCES.JOB_APPLICATION, "update"),
  validator.validateApplicationRefuse,
  validatorMiddleware,
  controller.refuseApplication
);

/**
 * Hiring is gated on `employmentContract`, not on `jobApplication`.
 *
 * Marking somebody hired is the moment a candidate becomes an employee, and
 * what follows is an account and a contract. Whoever may do that is whoever may
 * write a contract — not everybody who may drag a card across a board.
 */
router.post(
  "/applications/:id/hire",
  gate(RESOURCES.CONTRACT, "create"),
  controller.hireApplication
);

router.post(
  "/applications/:id/notes",
  gate(RESOURCES.JOB_APPLICATION, "update"),
  controller.annotateApplication
);

// ──────────────────────────────── Careers site ──────────────────────────────

router.get(
  "/careers-site",
  gate(RESOURCES.CAREERS_SITE, "view"),
  controller.getCareersSite
);

/**
 * The downloadable bundle. Registered before nothing in particular — it is a
 * literal path and `/careers-site` has no parameter to swallow it — but gated
 * on `view`, not `update`: exporting reads the site, it does not change it.
 */
router.get(
  "/careers-site/export",
  gate(RESOURCES.CAREERS_SITE, "view"),
  controller.exportCareersSite
);

router.put(
  "/careers-site",
  gate(RESOURCES.CAREERS_SITE, "update"),
  validator.validateCareersSite,
  validatorMiddleware,
  controller.updateCareersSite
);

module.exports = router;
