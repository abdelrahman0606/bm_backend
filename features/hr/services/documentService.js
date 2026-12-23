const mongoose = require("mongoose");

const EmployeeDocument = require("../models/employeeDocumentModel");
const ApiError = require("../../../utils/apiError");
const { asDay, today, addDays } = require("./hrDates");
const { documentStatusOn, documentDaysRemaining } = require("./contractStatus");
const { isCompanyMember } = require("./contractService");
const {
  DOCUMENT_KINDS,
  DEFAULT_EXPIRY_WINDOW_DAYS,
} = require("../hrConstants");

/**
 * Employee paperwork.
 *
 * Holds the metadata only: what a document is, whose it is, and when it stops
 * counting. The bytes stay in the project's existing file store, which is why
 * nothing in here uploads, streams or deletes a file — removing a document
 * record removes the company's claim that the paperwork exists, and a file
 * the employee also attached to a leave request has no business disappearing
 * because HR tidied a list.
 */

const _trimmed = (value) =>
  String(value === undefined || value === null ? "" : value).trim();

const _objectId = (value) => {
  const raw = _trimmed(value);
  return mongoose.Types.ObjectId.isValid(raw) ? raw : null;
};

const _requiredId = (value, field) => {
  const id = _objectId(value);
  if (!id) throw new ApiError(`${field} is not a valid id`, 400);
  return id;
};

const _USER_FIELDS = "fullName email phone photo role";

/** A document plus the status and countdown computed from its expiry. */
const present = (document, asOf = today(), windowDays = DEFAULT_EXPIRY_WINDOW_DAYS) => {
  if (!document) return null;
  const plain =
    typeof document.toJSON === "function" ? document.toJSON() : { ...document };
  return {
    ...plain,
    status: documentStatusOn(plain, asOf, windowDays),
    daysRemaining: documentDaysRemaining(plain, asOf),
  };
};

const _readWritable = (payload = {}, { partial = false } = {}) => {
  const data = {};
  const has = (key) => Object.prototype.hasOwnProperty.call(payload, key);

  if (!partial || has("kind")) {
    const kind = _trimmed(payload.kind);
    if (!DOCUMENT_KINDS.includes(kind)) {
      throw new ApiError(`kind must be one of: ${DOCUMENT_KINDS.join(", ")}`, 400);
    }
    data.kind = kind;
  }

  if (!partial || has("title")) {
    const title = _trimmed(payload.title);
    if (title === "") throw new ApiError("title is required", 400);
    data.title = title;
  }

  for (const field of ["number", "issuingAuthority", "issuingCountry", "notes", "fileName"]) {
    if (has(field)) data[field] = _trimmed(payload[field]);
  }

  if (has("fileId")) data.fileId = _trimmed(payload.fileId) || null;
  if (has("fileSize")) {
    data.fileSize = Number(payload.fileSize) > 0 ? Number(payload.fileSize) : 0;
  }

  if (has("issuedAt")) data.issuedAt = asDay(payload.issuedAt, "issuedAt");
  if (has("expiresAt")) data.expiresAt = asDay(payload.expiresAt, "expiresAt");

  if (has("isVisibleToEmployee")) {
    data.isVisibleToEmployee = Boolean(payload.isVisibleToEmployee);
  }

  return data;
};

/** Issue and expiry have to agree, whichever of them this request moved. */
const _validateShape = (document) => {
  const issuedAt = document.issuedAt ? new Date(document.issuedAt) : null;
  const expiresAt = document.expiresAt ? new Date(document.expiresAt) : null;
  if (issuedAt && expiresAt && expiresAt <= issuedAt) {
    throw new ApiError("expiresAt must be after issuedAt", 400);
  }
};

const createDocument = async (companyId, payload, userId) => {
  const company = _requiredId(companyId, "companyId");
  const employeeId = _requiredId(payload?.userId, "userId");

  if (!(await isCompanyMember(company, employeeId))) {
    throw new ApiError(
      "that user is not a member of this company, so no document can be filed for them",
      400
    );
  }

  const data = _readWritable(payload);
  _validateShape(data);

  const document = await EmployeeDocument.create({
    ...data,
    companyId: company,
    userId: employeeId,
    createdBy: userId ? String(userId) : null,
    updatedBy: userId ? String(userId) : null,
  });

  return present(document);
};

const updateDocument = async (companyId, documentId, payload, userId) => {
  const company = _requiredId(companyId, "companyId");
  const id = _requiredId(documentId, "id");

  const document = await EmployeeDocument.findOne({ _id: id, companyId: company });
  if (!document) throw new ApiError("Document not found", 404);

  const data = _readWritable(payload, { partial: true });
  _validateShape({
    issuedAt: Object.prototype.hasOwnProperty.call(data, "issuedAt")
      ? data.issuedAt
      : document.issuedAt,
    expiresAt: Object.prototype.hasOwnProperty.call(data, "expiresAt")
      ? data.expiresAt
      : document.expiresAt,
  });

  Object.assign(document, data);
  document.updatedBy = userId ? String(userId) : null;
  await document.save();

  return present(document);
};

/**
 * Records that somebody checked this document against the original.
 *
 * A separate operation rather than two writable fields, because "verified" is
 * a statement by a named person at a known time, and letting a client set
 * `verifiedBy` to whatever it likes would make the field worth nothing.
 */
const verifyDocument = async (companyId, documentId, userId) => {
  const company = _requiredId(companyId, "companyId");
  const id = _requiredId(documentId, "id");

  const document = await EmployeeDocument.findOne({ _id: id, companyId: company });
  if (!document) throw new ApiError("Document not found", 404);

  document.verifiedBy = userId ? String(userId) : null;
  document.verifiedAt = new Date();
  document.updatedBy = userId ? String(userId) : null;
  await document.save();

  return present(document);
};

/**
 * Removes the record, not the file.
 *
 * The file id stays valid in the file store on purpose: the same upload may be
 * attached to a leave request or a contract, and this feature does not own it.
 */
const deleteDocument = async (companyId, documentId) => {
  const company = _requiredId(companyId, "companyId");
  const id = _requiredId(documentId, "id");

  const document = await EmployeeDocument.findOneAndDelete({
    _id: id,
    companyId: company,
  });
  if (!document) throw new ApiError("Document not found", 404);

  return { id: String(document._id), fileId: document.fileId };
};

/**
 * One employee's documents.
 *
 * `forEmployee` is the self-service read: it drops anything marked not visible
 * to the employee, which is the whole reason that flag exists.
 */
const listForEmployee = async (
  companyId,
  employeeUserId,
  { windowDays = DEFAULT_EXPIRY_WINDOW_DAYS, forEmployee = false, kind } = {}
) => {
  const company = _requiredId(companyId, "companyId");
  const employee = _requiredId(employeeUserId, "userId");
  const asOf = today();

  const filter = { companyId: company, userId: employee };
  if (forEmployee) filter.isVisibleToEmployee = true;
  if (kind && DOCUMENT_KINDS.includes(_trimmed(kind))) filter.kind = _trimmed(kind);

  const rows = await EmployeeDocument.find(filter).sort({ kind: 1, expiresAt: 1 });
  return rows.map((row) => present(row, asOf, windowDays));
};

/**
 * The company's documents, paged.
 *
 * The listing the Documents screen reads. It did not exist: the feature
 * shipped with `listForEmployee` and `expiringDocuments` and nothing that
 * answered "show me the paperwork", so the screen asked for `GET /documents`
 * and got a 404 from a route that had never been written.
 *
 * Shaped like `contractService.listContracts`, down to the derived-status
 * filter: a document's status is computed from its expiry on every read, so
 * filtering on it happens after the page is presented and the answer says so.
 */
const listDocuments = async (companyId, query = {}) => {
  const company = _requiredId(companyId, "companyId");
  const asOf = today();

  const filter = { companyId: company };

  // A document belongs to an employee. Filtering by one is the main way this
  // screen is used — open somebody's paperwork, not the company's.
  const employeeId = _objectId(query.userId);
  if (employeeId) filter.userId = employeeId;

  if (query.kind && DOCUMENT_KINDS.includes(_trimmed(query.kind))) {
    filter.kind = _trimmed(query.kind);
  }

  const term = _trimmed(query.search);
  if (term !== "") {
    // Escaped: a title with a bracket in it is a title, not a pattern.
    const safe = term.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
    filter.$or = [
      { title: { $regex: safe, $options: "i" } },
      { number: { $regex: safe, $options: "i" } },
    ];
  }

  const windowDays = Number.isFinite(Number(query.withinDays))
    ? Number(query.withinDays)
    : DEFAULT_EXPIRY_WINDOW_DAYS;

  const limit = Number(query.limit) > 0 ? Math.min(Number(query.limit), 200) : 50;
  const skip = Number(query.skip) > 0 ? Number(query.skip) : 0;

  const [rows, total] = await Promise.all([
    EmployeeDocument.find(filter)
      // Expiring first, then the ones with no expiry at all. The screen's
      // whole job is the top of this list.
      .sort({ expiresAt: 1, kind: 1 })
      .skip(skip)
      .limit(limit)
      .populate("userId", _USER_FIELDS),
    EmployeeDocument.countDocuments(filter),
  ]);

  let documents = rows.map((row) => present(row, asOf, windowDays));

  const wanted = _trimmed(query.status);
  if (wanted) {
    documents = documents.filter((document) => document.status === wanted);
  }

  return {
    documents,
    total,
    limit,
    skip,
    asOf,
    withinDays: windowDays,
    filteredByDerivedStatus: Boolean(wanted),
  };
};

/**
 * Everything in the company that is about to stop being valid.
 *
 * The query asks the database only for documents that carry an expiry inside
 * the window — the part an index can answer — and the status is derived on the
 * way out. Already-expired documents are included: a lapsed work permit is the
 * most urgent row on the list, not something to hide because its date has
 * passed.
 */
const expiringDocuments = async (
  companyId,
  { withinDays = DEFAULT_EXPIRY_WINDOW_DAYS, kind } = {}
) => {
  const company = _requiredId(companyId, "companyId");
  const asOf = today();
  const window = Number.isFinite(Number(withinDays))
    ? Number(withinDays)
    : DEFAULT_EXPIRY_WINDOW_DAYS;

  const filter = {
    companyId: company,
    expiresAt: { $ne: null, $lte: addDays(asOf, window) },
  };
  if (kind && DOCUMENT_KINDS.includes(_trimmed(kind))) filter.kind = _trimmed(kind);

  const rows = await EmployeeDocument.find(filter)
    .sort({ expiresAt: 1 })
    .populate("userId", _USER_FIELDS);

  const documents = rows.map((row) => present(row, asOf, window));

  return {
    documents,
    asOf,
    withinDays: window,
    expiredCount: documents.filter((item) => item.status === "expired").length,
  };
};

module.exports = {
  createDocument,
  updateDocument,
  verifyDocument,
  deleteDocument,
  listDocuments,
  listForEmployee,
  expiringDocuments,
  present,
};
