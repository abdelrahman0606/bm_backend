const { body } = require("express-validator");

const { MAX_BULK_IDS } = require("./companyService");

/**
 * A null that means "this field is empty", not "this field is wrong".
 *
 * The client saves a company by sending the whole company back, and both
 * `description` and `logo` are nullable in the schema — so a company with no
 * description round-trips `description: null`. Plain `.optional()` skips only
 * `undefined`, so that null was validated as a string and every save of such
 * a company was refused with "Invalid value", edits and deletes alike.
 *
 * The same mistake, and the same fix, as in the user validator.
 */
const NULLABLE = { values: "null" };

const validateCompanyCreate = [
  body("id").notEmpty().withMessage("id is required"),
  body("title").notEmpty().withMessage("title is required").isString(),
  body("description").optional(NULLABLE).isString(),
  body("logo").optional(NULLABLE).isObject(),
  body("isPrimary").optional().isBoolean(),
  body("index").notEmpty().withMessage("index is required").isNumeric(),
];

const validateCompanyUpdate = [
  body("title").optional().isString(),
  body("description").optional(NULLABLE).isString(),
  body("logo").optional(NULLABLE).isObject(),
  body("isPrimary").optional().isBoolean(),
  body("isDeleted").optional().isBoolean(),
  body("index").optional().isNumeric(),
];

/**
 * Retiring several companies in one request.
 *
 * The shape is checked here so the service is never handed a list it has to
 * guess about, and so a client sending `{"ids": "a,b,c"}` is told what is
 * wrong rather than having its string read as three ids or as one.
 *
 * Whether each id names a company the caller may retire is not checked here:
 * that is the service's to answer per id, and it reports it per id.
 */
const validateCompanyBulkDelete = [
  body("ids")
    .isArray({ min: 1, max: MAX_BULK_IDS })
    .withMessage(`ids must be a list of 1 to ${MAX_BULK_IDS} company ids`),
  body("ids.*")
    .isMongoId()
    .withMessage("every id in ids must be a company id"),
];

module.exports = {
  validateCompanyCreate,
  validateCompanyUpdate,
  validateCompanyBulkDelete,
};
