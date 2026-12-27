const express = require("express");
const router = express.Router();
const invitationController = require("./invitationController");
const {
  validateCreateInvitation,
  validateUpdateInvitation,
  validateRegiCode,
} = require("./invitationValidator");
const {
  validatorMiddleware,
} = require("../../middlewares/validatorMiddleware");
const { verifyAuthToken } = require("../../middlewares/authMiddleware");
const {
  attachActor,
  requirePermission,
} = require("../../core/access/accessMiddleware");
const { scopeEnforced } = require("../../core/access/accessConfig");

// Validate registration code route (does not require auth usually since user is registering)
router.post(
  "/validate",
  validateRegiCode,
  validatorMiddleware,
  invitationController.validateRegiCode
);

// All CRUD routes require authentication, and carry the caller's own role
// and grants: an invitation decides what the account registering from it
// becomes, so the service has to know who is writing it.
router.use(verifyAuthToken, attachActor);

/// Applies a permission gate only while scope enforcement is staged on.
///
/// The role ceiling in core/access/invitationGuard.js is *not* behind this
/// switch. Scope is about which company you may touch; the ceiling is about
/// whether you may mint a master, and that was never meant to be optional.
const gate = (resource, action, options) => (req, res, next) =>
  scopeEnforced()
    ? requirePermission(resource, action, options)(req, res, next)
    : next();

// Create a new invitation
router.post(
  "/",
  gate("member", "create"),
  validateCreateInvitation,
  validatorMiddleware,
  invitationController.createInvitation
);

// Get all invitations
router.get("/", invitationController.getInvitations);

// Get invitation by ID
router.get("/:id", invitationController.getInvitationById);

// Update invitation
router.put(
  "/:id",
  gate("member", "update"),
  validateUpdateInvitation,
  validatorMiddleware,
  invitationController.updateInvitation
);

// Delete invitation
router.delete(
  "/:id",
  gate("member", "delete"),
  invitationController.deleteInvitation
);

module.exports = router;
