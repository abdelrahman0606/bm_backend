const { body, param, query } = require("express-validator");

const {
  CONFIRM_MODE_VALUES,
  CONFIRM_ANSWERS,
} = require("../../core/ai_agent/agentPolicy");
const { MAX_ATTACHMENTS, KEY_PATTERN } = require("../../core/ai_agent/agentAttachment");
const { MEMORY_KINDS } = require("../../core/ai_agent/agentMemory");

/**
 * How many device steps one answer may carry.
 *
 * A call asks for one or two — scan this, then stand here. The cap is not
 * about load; it is so a malformed client cannot turn one answer into a
 * sweep of every parameter name it can think of.
 */
const MAX_COLLECT_STEPS = 8;

const CONFIRM_ANSWER_VALUES = Object.values(CONFIRM_ANSWERS);

/**
 * What a request to the assistant has to carry.
 *
 * Deliberately thin: the message itself is free text, and everything the
 * model may then do is checked by the tool catalogue and the permission
 * engine, not here. What is checked is the shape — a message that is present
 * and not an essay, an id that is an id, a confirmation that says yes or no.
 */

/** A question costs a model call per step, so an unbounded body is refused. */
const MAX_MESSAGE_LENGTH = 4000;

const validateSendMessage = [
  body("message")
    .exists({ checkFalsy: true })
    .withMessage("message is required")
    .bail()
    .isString()
    .withMessage("message must be a string")
    .bail()
    .trim()
    .isLength({ min: 1, max: MAX_MESSAGE_LENGTH })
    .withMessage(`message must be between 1 and ${MAX_MESSAGE_LENGTH} characters`),

  // The client's own name for the field, kept because the app already sends
  // it: this endpoint replaces one that took exactly this body.
  body("chatId").optional({ nullable: true }).isMongoId().withMessage("chatId is not a chat id"),

  body("locale").optional({ nullable: true }).isString().isLength({ max: 20 }),
  // "Africa/Cairo" or "+02:00". One that means nothing falls back to the server's.
  body("timeZone").optional({ nullable: true }).isString().isLength({ max: 60 }),
  body("platform").optional({ nullable: true }).isString().isLength({ max: 20 }),

  body("companyId")
    .optional({ nullable: true })
    .isMongoId()
    .withMessage("companyId is not a company id"),

  // Descriptions of files, never the files. The bytes stay on the device
  // until there is something to do with them — see
  // core/ai_agent/agentAttachment.js — so there is no upload on this route
  // and nothing here is large.
  body("attachments")
    .optional({ nullable: true })
    .isArray({ max: MAX_ATTACHMENTS })
    .withMessage(`attachments must be a list of at most ${MAX_ATTACHMENTS} files`),

  body("attachments.*.key")
    .exists({ checkFalsy: true })
    .withMessage("every attachment needs a key")
    .bail()
    .matches(KEY_PATTERN)
    .withMessage('an attachment key may hold letters, digits, "_" and "-" only'),

  body("attachments.*.name").optional({ nullable: true }).isString().isLength({ max: 260 }),
  body("attachments.*.mime").optional({ nullable: true }).isString().isLength({ max: 150 }),
  body("attachments.*.sizeBytes").optional({ nullable: true }).isInt({ min: 0 }),

  body("confirmMode")
    .optional({ nullable: true })
    .isIn(CONFIRM_MODE_VALUES)
    .withMessage(`confirmMode must be one of: ${CONFIRM_MODE_VALUES.join(", ")}`),
];

const validateConfirmation = [
  body("chatId")
    .exists({ checkFalsy: true })
    .withMessage("chatId is required")
    .bail()
    .isMongoId()
    .withMessage("chatId is not a chat id"),

  body("confirmationId").optional({ nullable: true }).isString(),
  body("timeZone").optional({ nullable: true }).isString().isLength({ max: 60 }),
  body("platform").optional({ nullable: true }).isString().isLength({ max: 20 }),

  // Two ways to answer, because there are now three answers. `approved` is
  // the original yes/no and still works; `answer` adds "always" to it.
  body("approved").optional({ nullable: true }).isBoolean()
    .withMessage("approved must be true or false"),

  body("answer")
    .optional({ nullable: true })
    .isIn(CONFIRM_ANSWER_VALUES)
    .withMessage(`answer must be one of: ${CONFIRM_ANSWER_VALUES.join(", ")}`),

  body().custom((_value, { req }) => {
    if (
      req.body.answer === undefined &&
      req.body.approved === undefined &&
      // A `values` answer is its own approval: scanning the office code is
      // not a step somebody takes and then declines. Requiring a boolean
      // beside it would be a second yes for one act.
      !(req.body.values && typeof req.body.values === "object")
    ) {
      throw new Error("send answer, approved, or values");
    }
    return true;
  }),

  // The uploaded files behind the keys the confirmation asked about, as
  // `{ "<key>": <file> }`. What each file looks like is the storage layer's
  // business, not this route's, so the shape is checked and the contents are
  // not — and a key nobody asked about is dropped by the service rather than
  // refused here, because a stale client retrying is not an error worth
  // failing a user's approval over.
  body("uploads")
    .optional({ nullable: true })
    .isObject()
    .withMessage("uploads must be an object keyed by attachment key")
    .bail()
    .custom((uploads) => {
      const keys = Object.keys(uploads || {});
      if (keys.length > MAX_ATTACHMENTS) {
        throw new Error(`uploads may name at most ${MAX_ATTACHMENTS} files`);
      }
      const bad = keys.find((key) => !KEY_PATTERN.test(key));
      if (bad !== undefined) {
        throw new Error(`"${bad}" is not an attachment key`);
      }
      return true;
    }),

  // What the device produced for a `collect_request`, keyed by parameter
  // name. Only the shape is checked here. What counts as a usable scanned
  // code, face scan or location fix belongs to the step kind that asked for
  // it — one place, next to the kind's own definition — and the service
  // reads each value through it before anything receives one. See
  // core/ai_agent/agentDeviceStep.js.
  body("values")
    .optional({ nullable: true })
    .isObject()
    .withMessage("values must be an object keyed by parameter name")
    .bail()
    .custom((values) => {
      const keys = Object.keys(values || {});
      if (keys.length > MAX_COLLECT_STEPS) {
        throw new Error(`values may answer at most ${MAX_COLLECT_STEPS} steps`);
      }
      const bad = keys.find((key) => !/^[a-z][a-z0-9_]{0,39}$/.test(key));
      if (bad !== undefined) {
        throw new Error(`"${bad}" is not a parameter name`);
      }
      return true;
    }),
];

/** Changing when a conversation stops to ask. */
const validateConfirmMode = [
  param("id").isMongoId().withMessage("Chat not found"),
  body("mode")
    .exists({ checkFalsy: true })
    .withMessage("mode is required")
    .bail()
    .isIn(CONFIRM_MODE_VALUES)
    .withMessage(`mode must be one of: ${CONFIRM_MODE_VALUES.join(", ")}`),
];

/** Taking back a standing allowance; no tool means all of them. */
const validateRevokeAllowance = [
  param("id").isMongoId().withMessage("Chat not found"),
  body("tool").optional({ nullable: true }).isString().isLength({ max: 80 }),
];

const validateChatId = [param("id").isMongoId().withMessage("Chat not found")];

const validateRenameChat = [
  param("id").isMongoId().withMessage("Chat not found"),
  body("title")
    .exists({ checkFalsy: true })
    .withMessage("title is required")
    .bail()
    .isString()
    .trim()
    .isLength({ min: 1, max: 120 }),
];

const validateListChats = [
  query("page").optional().isInt({ min: 0 }),
  query("limit").optional().isInt({ min: 1, max: 100 }),
];

const validateListMemory = [
  query("kind")
    .optional()
    .isIn(Object.values(MEMORY_KINDS))
    .withMessage(`kind must be one of: ${Object.values(MEMORY_KINDS).join(", ")}`),
];

module.exports = {
  MAX_MESSAGE_LENGTH,
  validateSendMessage,
  validateConfirmation,
  validateConfirmMode,
  validateRevokeAllowance,
  validateChatId,
  validateRenameChat,
  validateListChats,
  validateListMemory,
};
