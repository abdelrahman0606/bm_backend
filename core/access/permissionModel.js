const mongoose = require("mongoose");

/**
 * The resource kinds a permission can name.
 *
 * Kept in lockstep with the Flutter `ResourceType` enum
 * (lib/features/users/access/domain/entities/resource_type.dart). A value the
 * client sends that is not listed here is rejected by validation rather than
 * stored, so an unknown resource can never end up in a grant.
 */
const RESOURCE_TYPES = [
  "company",
  "department",
  "subDepartment",
  "project",
  "task",
  "member",
  "role",
  "attendance",
  "file",
  "settings",
  // Device Control. `device` covers enrollment, status, requests and
  // exceptions; `devicePolicy` covers authoring and assigning the policies
  // themselves, so a help-desk role can approve a request without being able
  // to rewrite the rules everyone is under.
  "device",
  "devicePolicy",
  // Social Media publishing. Three resources rather than one, because the
  // three answer different questions and are held by different people:
  // `socialMedia` is the content, `socialAccount` is which accounts this
  // deployment may publish through -- connecting one grants this application
  // authority over somebody's page -- and `socialPublishing` is actually
  // sending content out, so a copywriter can prepare posts without being able
  // to publish them.
  //
  // These were declared in Flutter's `ResourceType` and never here, which is
  // the failure the note above describes: `sanitizePermissions` dropped every
  // social-media grant on its way in, so the three resources could be handed
  // out in the UI and were silently gone by the time they were saved.
  "socialMedia",
  "socialAccount",
  "socialPublishing",
  // Accounting & Financial Management. Deliberately several resources rather
  // than one, because the work is divided this way in practice: the person
  // who posts entries is not the person who closes a period, and neither is
  // the person who may see everybody's salary. Kept in lockstep with
  // `features/accounting/accountingConstants.js` (RESOURCES) and with
  // Flutter's `ResourceType` -- a value that exists on one side only is
  // silently dropped by `sanitizePermissions` below.
  "accounting",
  "accountingSettings",
  "chartOfAccounts",
  "journalEntry",
  "generalLedger",
  "financialPeriod",
  "financialReport",
  "orgUnit",
  "employeeFinance",
  "employeeTime",
  "employeeTimeApproval",
  "payroll",
  "payrollApproval",
  "invoice",
  "expense",
  "expenseApproval",
  "supplier",
  "customer",
  "cashAccount",
  "bankAccount",
  "budget",
  "financialDocument",
  // Human Resources. Separate from the accounting resources on purpose: a
  // recruiter who may read applications must not thereby be able to read the
  // ledger, and somebody who may renew a contract is not somebody who may see
  // every salary. Kept in lockstep with `features/hr/hrConstants.js`
  // (RESOURCES) and with Flutter's `ResourceType`.
  "employmentContract",
  "employeeDocument",
  "jobPosting",
  "jobApplication",
  "careersSite",
];

/**
 * The actions a permission can carry, matching Flutter's `PermissionAction`.
 */
const PERMISSION_ACTIONS = ["view", "create", "update", "delete", "fullAccess"];

/**
 * The scope sentinel meaning "every entity of this resource type".
 *
 * A grant that names a concrete id keeps meaning that one entity, so existing
 * rows need no migration.
 */
const ALL_ENTITIES = "*";

/**
 * One grant: a resource type, the entity it applies to, and what may be done.
 *
 * `_id: false` because a grant has no identity of its own — it is replaced
 * wholesale when a user's access is rewritten.
 */
const permissionSchema = new mongoose.Schema(
  {
    resourceType: {
      type: String,
      required: true,
      enum: RESOURCE_TYPES,
    },
    resourceId: {
      type: String,
      required: true,
      trim: true,
    },
    resourceName: {
      type: String,
      default: "",
      trim: true,
    },
    actions: {
      type: [String],
      default: [],
      enum: PERMISSION_ACTIONS,
    },
  },
  { _id: false }
);

/**
 * The grants in `raw` that can be stored on a user, normalized.
 *
 * An invitation carries whatever the inviting client sent: the field is
 * `Mixed` and validation only checked that it was an array. A user document
 * is strict, so one malformed grant would make `User.create` throw and cost
 * somebody their registration. Dropping a grant that names a resource or an
 * action we do not recognise loses access no engine could have evaluated
 * anyway; refusing the registration loses the account.
 *
 * An empty `resourceId` means "every entity of this type" to both permission
 * engines, so it becomes `ALL_ENTITIES` rather than being dropped: the schema
 * requires the field, and the meaning has to survive the copy.
 *
 * A grant carrying no valid action grants nothing, so it is not stored.
 */
const sanitizePermissions = (raw) => {
  if (!Array.isArray(raw)) return [];

  return raw.reduce((kept, grant) => {
    if (!grant || typeof grant !== "object") return kept;

    const resourceType = String(grant.resourceType || "").trim();
    if (!RESOURCE_TYPES.includes(resourceType)) return kept;

    const actions = [
      ...new Set(
        (Array.isArray(grant.actions) ? grant.actions : [])
          .map((action) => String(action || "").trim())
          .filter((action) => PERMISSION_ACTIONS.includes(action))
      ),
    ];
    if (actions.length === 0) return kept;

    kept.push({
      resourceType,
      resourceId: String(grant.resourceId || "").trim() || ALL_ENTITIES,
      resourceName: String(grant.resourceName || "").trim(),
      actions,
    });
    return kept;
  }, []);
};

module.exports = {
  permissionSchema,
  RESOURCE_TYPES,
  PERMISSION_ACTIONS,
  ALL_ENTITIES,
  sanitizePermissions,
};
