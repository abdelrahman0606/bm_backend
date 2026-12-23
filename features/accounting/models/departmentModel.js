const mongoose = require("mongoose");

const { accountingSchemaOptions, companyField } = require("./schemaHelpers");

/**
 * A department, as a record rather than an enum value.
 *
 * The client already had four departments — `operations`, `management`,
 * `external-activities`, `marketing` — as a hard-coded `DepartmentType` with
 * no backend model and no per-company list. Those four are seeded here with
 * exactly those codes, so nothing that already navigates by department
 * changes meaning, and `isSystem` marks them: a company may rename them and
 * add its own, but cannot delete one the client's navigation depends on.
 *
 * `parentId` allows a department inside a department (a team inside
 * operations). `path` is maintained by the service so a subtree can be read
 * in one query, the same arrangement the chart of accounts uses.
 */
const departmentSchema = new mongoose.Schema(
  {
    companyId: companyField(),

    code: {
      type: String,
      required: true,
      trim: true,
      maxlength: 32,
    },

    name: { type: String, required: true, trim: true },
    alternateName: { type: String, default: "", trim: true },

    parentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingDepartment",
      default: null,
    },

    /** Every ancestor id, root first. Maintained on create and on move. */
    path: {
      type: [mongoose.Schema.Types.ObjectId],
      default: [],
    },

    /** The branch this department sits in, when a company works that way. */
    branchId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingBranch",
      default: null,
    },

    /**
     * The employee who heads it. A `User` id — this project has no separate
     * employee record and Phase 2 does not create one.
     */
    headUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    /** One of the four the client's navigation knows. Renameable, not deletable. */
    isSystem: { type: Boolean, default: false },

    isActive: { type: Boolean, default: true },
    isReferenced: { type: Boolean, default: false },

    createdBy: { type: String, default: null },
    updatedBy: { type: String, default: null },
  },
  accountingSchemaOptions()
);

departmentSchema.index({ companyId: 1, code: 1 }, { unique: true });
departmentSchema.index({ companyId: 1, parentId: 1 });
departmentSchema.index({ companyId: 1, path: 1 });

module.exports = mongoose.model("AccountingDepartment", departmentSchema);
