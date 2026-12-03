const { body, param } = require("express-validator");
const { GRANTABLE_LEVELS } = require("./boxModel");

/**
 * Request validation for the boxes API.
 *
 * What is checked here and what is not, on purpose — the same split
 * `gmailValidator` documents:
 *
 * **Here:** shapes. Is there an id, is the title a non-empty string, is
 * `permission` one of the grantable levels, is `userId` a Mongo id at all.
 * These produce a 400 naming the field, which is something a client can act
 * on.
 *
 * **Not here:** ownership and access. Whether *this* box is visible to *this*
 * caller, and whether their grant covers the operation, are database
 * questions answered by `boxService.requireBox` — in the service, where
 * every path reaches them. A check in a validator protects only the routes
 * somebody remembered to attach it to.
 *
 * One rejection is deliberate rather than permissive: an `ownerId`,
 * `createdBy` or `accessLevel` anywhere in a body is refused outright instead
 * of ignored. Those are the server's to decide, and a client that sends one
 * has misunderstood something — answering 400 says so, where silently
 * dropping it would leave it believing the value took effect.
 */

/** Fields a client must never try to set. */
const serverOwnedFields = ["ownerId", "createdBy", "owner", "accessLevel"];

const rejectServerOwnedFields = serverOwnedFields.map((field) =>
  body(field)
    .not()
    .exists()
    .withMessage(
      `${field} is decided by the server from your session and cannot be sent.`,
    ),
);

const boxIdParam = param("id")
  .isString()
  .trim()
  .notEmpty()
  .withMessage("A box id is required");

exports.createBox = [
  body("id")
    .isString()
    .trim()
    .notEmpty()
    .withMessage("A box id is required")
    .isLength({ max: 128 })
    .withMessage("That box id is too long"),
  body("title")
    .isString()
    .trim()
    .notEmpty()
    .withMessage("A box title is required")
    .isLength({ max: 200 })
    .withMessage("That title is too long"),
  body("slug").optional().isString().trim().isLength({ max: 200 }),
  body("createdAt").optional().isISO8601().withMessage("createdAt must be a date"),
  body("updatedAt").optional().isISO8601().withMessage("updatedAt must be a date"),
  ...rejectServerOwnedFields,
];

exports.updateBox = [
  boxIdParam,
  body("title")
    .optional()
    .isString()
    .trim()
    .notEmpty()
    .withMessage("A box title cannot be empty")
    .isLength({ max: 200 }),
  body("slug").optional().isString().trim().isLength({ max: 200 }),
  body("updatedAt").optional().isISO8601(),
  ...rejectServerOwnedFields,
];

exports.boxId = [boxIdParam];

exports.syncBoxes = [
  body("boxes")
    .optional()
    .isArray()
    .withMessage("boxes must be an array")
    .bail()
    .isLength({ max: 2000 })
    .withMessage("Too many boxes in one sync; page them"),
  body("boxes.*.id")
    .isString()
    .trim()
    .notEmpty()
    .withMessage("Every box in a sync needs an id"),
  body("boxes.*.title").optional().isString(),
  body("boxes.*.slug").optional().isString(),
  body("boxes.*.updatedAt").optional().isISO8601(),
  body("boxes.*.isLocalOnly").optional().isBoolean(),
  body("deletedIds").optional().isArray(),
  body("deletedIds.*").optional().isString().trim().notEmpty(),
];

exports.shareBox = [
  boxIdParam,
  body("userId")
    .isMongoId()
    .withMessage("userId must be the id of a user on this deployment"),
  body("permission")
    .isIn(GRANTABLE_LEVELS)
    .withMessage(`permission must be one of: ${GRANTABLE_LEVELS.join(", ")}`),
  // Display fields only. They are cached so the member list renders in one
  // request; nothing is authorized from them.
  body("name").optional().isString().trim().isLength({ max: 200 }),
  body("email").optional().isString().trim().isLength({ max: 200 }),
  body("photo").optional().isString().trim().isLength({ max: 1000 }),
];

exports.updateShare = [
  boxIdParam,
  param("userId").isMongoId().withMessage("userId must be a user id"),
  body("permission")
    .isIn(GRANTABLE_LEVELS)
    .withMessage(`permission must be one of: ${GRANTABLE_LEVELS.join(", ")}`),
];

exports.removeShare = [
  boxIdParam,
  param("userId").isMongoId().withMessage("userId must be a user id"),
];
