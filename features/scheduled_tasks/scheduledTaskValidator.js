const { body, param, query } = require("express-validator");
const { STATUS, ACTION_TYPES } = require("./scheduledTaskConstants");

/** Shapes only. What an action needs is checked by the action itself. */

const timing = [
  body("runAt").optional({ nullable: true }).isString().isLength({ max: 40 }),
  body("delaySeconds").optional({ nullable: true }).isFloat({ min: 1 }).withMessage("delaySeconds must be at least 1"),
  body("timeZone").optional({ nullable: true }).isString().isLength({ max: 60 }),
  body("repeat").optional({ nullable: true }).isObject().withMessage("repeat must be an object"),
  body("title").optional({ nullable: true }).isString().isLength({ min: 1, max: 300 }),
];

const validateCreate = [
  body("action").isObject().withMessage("action is required"),
  body("action.type").isIn(Object.values(ACTION_TYPES))
    .withMessage(`action.type must be one of: ${Object.values(ACTION_TYPES).join(", ")}`),
  body("companyId").optional({ nullable: true }).isMongoId(),
  ...timing,
];

const validateId = [param("id").isMongoId().withMessage("id is not a task id")];

const validateList = [
  query("status").optional().customSanitizer((value) => String(value).split(",").map((s) => s.trim()))
    .custom((value) => value.every((s) => Object.values(STATUS).includes(s)))
    .withMessage(`status must be one of: ${Object.values(STATUS).join(", ")}`),
  query("page").optional().isInt({ min: 1 }).toInt(),
  query("limit").optional().isInt({ min: 1, max: 100 }).toInt(),
];

module.exports = { validateCreate, validateUpdate: [...validateId, ...timing], validateId, validateList };
