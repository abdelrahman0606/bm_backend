const express = require("express");
const router = express.Router();
const companyService = require("./companyService");
const {
  validateCompanyCreate,
  validateCompanyUpdate,
  validateCompanyBulkDelete,
} = require("./companyValidator");
const {
  validatorMiddleware,
} = require("../../middlewares/validatorMiddleware");
const { verifyAuthToken } = require("../../middlewares/authMiddleware");
const {
  attachActor,
  actorOf,
  requirePermission,
} = require("../../core/access/accessMiddleware");
const { scopeEnforced } = require("../../core/access/accessConfig");

// All routes require authentication, and carry the caller's own role and
// grants so the service can decide what they may reach.
router.use(verifyAuthToken, attachActor);

/// Applies a permission gate only while scope enforcement is staged on.
const gate = (resource, action, options) => (req, res, next) =>
  scopeEnforced()
    ? requirePermission(resource, action, options)(req, res, next)
    : next();

// Create a new company
router.post(
  "/",
  gate("company", "create"),
  validateCompanyCreate,
  validatorMiddleware,
  async (req, res, next) => {
    try {
      const company = await companyService.createCompany(req.body, req.userId);
      res.status(201).json({
        success: true,
        data: company,
        message: "Company created successfully",
      });
    } catch (error) {
      next(error);
    }
  }
);

// Get all companies
router.get("/", async (req, res, next) => {
  try {
    const result = await companyService.getCompanies(
      req.query,
      req.userId,
      actorOf(req),
    );
    res.status(200).json({
      success: true,
      data: result.companies,
      pagination: result.pagination,
      message: "Companies fetched successfully",
    });
  } catch (error) {
    next(error);
  }
});

// Get company by ID
router.get("/:id", async (req, res, next) => {
  try {
    const company = await companyService.getCompanyById(
      req.params.id,
      req.userId,
      actorOf(req),
    );
    res.status(200).json({
      success: true,
      data: company,
      message: "Company fetched successfully",
    });
  } catch (error) {
    next(error);
  }
});

// Update company
router.put(
  "/:id",
  validateCompanyUpdate,
  validatorMiddleware,
  async (req, res, next) => {
    try {
      const company = await companyService.updateCompany(
        req.params.id,
        req.body,
        req.userId,
        actorOf(req),
      );
      res.status(200).json({
        success: true,
        data: company,
        message: "Company updated successfully",
      });
    } catch (error) {
      next(error);
    }
  }
);

// Retire several companies at once.
//
// Mounted before "/:id" has nothing to do with it — the paths do not collide —
// but POST rather than DELETE does: a DELETE carrying a body is permitted and
// widely mishandled, and the list of ids is the whole request. The name says
// what it does, so nobody reads this as the hard delete below.
router.post(
  "/bulk-delete",
  gate("company", "delete"),
  validateCompanyBulkDelete,
  validatorMiddleware,
  async (req, res, next) => {
    try {
      const result = await companyService.softDeleteCompanies(
        req.body.ids,
        req.userId,
        actorOf(req),
      );

      // 200 even when nothing was retired. Every id is answered for, in
      // `skipped`, and a status code cannot say "37 of 40" — a client that
      // branched on the code would still have to read the body to learn
      // which 3, so the code says only that the request was understood.
      res.status(200).json({
        success: true,
        data: result,
        message:
          result.deleted.length === result.requested
            ? `${result.deleted.length} companies deleted successfully`
            : `${result.deleted.length} of ${result.requested} companies deleted`,
      });
    } catch (error) {
      next(error);
    }
  },
);

// Delete company — permanently. Not what the assistant uses: see
// softDeleteCompanies, which retires instead.
router.delete("/:id", async (req, res, next) => {
  try {
    await companyService.deleteCompany(
      req.params.id,
      req.userId,
      actorOf(req),
    );
    res.status(200).json({
      success: true,
      message: "Company deleted successfully",
    });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
