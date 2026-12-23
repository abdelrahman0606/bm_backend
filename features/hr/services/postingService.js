const mongoose = require("mongoose");

const Posting = require("../models/jobPostingModel");
const ApiError = require("../../../utils/apiError");
const { asDay, today } = require("./hrDates");
const { uniqueSlug } = require("./hrSlug");
const {
  CONTRACT_KINDS,
  WORK_MODES,
  POSTING_STATUSES,
  EDUCATION_LEVELS,
  FORM_FIELD_KINDS,
} = require("../hrConstants");

/**
 * Job postings.
 *
 * The rule that runs through this file: **`status` and `isPublic` are
 * separate, and publishing requires both.** A company often wants a position
 * open internally before it is advertised, or advertised through an agency and
 * not on its own site. Collapsing the two would force "published" to mean both,
 * and the first draft that reached the public would be because the field was
 * overloaded rather than because anybody decided to publish it.
 *
 * So `publish()` sets both, deliberately and in one place, and refuses a
 * posting that is not ready to be read by a stranger.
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

const _count = (value, field) => {
  if (value === undefined || value === null || value === "") return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new ApiError(`${field} cannot be negative`, 400);
  }
  return parsed;
};

const _decimal = (value) =>
  value === undefined || value === null || value === ""
    ? null
    : mongoose.Types.Decimal128.fromString(String(value));

const _lines = (value) =>
  (Array.isArray(value) ? value : [])
    .map((line) => _trimmed(line))
    .filter((line) => line !== "");

/** The extra application questions, normalized and de-duplicated by key. */
const _formFields = (value) => {
  const seen = new Set();
  return (Array.isArray(value) ? value : [])
    .map((field, index) => {
      const kind = _trimmed(field?.kind) || "text";
      return {
        key: _trimmed(field?.key),
        label: _trimmed(field?.label),
        kind: FORM_FIELD_KINDS.includes(kind) ? kind : "text",
        isRequired: Boolean(field?.isRequired),
        options: _lines(field?.options),
        helpText: _trimmed(field?.helpText),
        order: Number.isFinite(Number(field?.order)) ? Number(field.order) : index,
      };
    })
    .filter((field) => {
      // A question with no key cannot have its answer stored against it, and a
      // duplicate key would overwrite the first answer with the second.
      if (field.key === "" || field.label === "") return false;
      if (seen.has(field.key)) return false;
      seen.add(field.key);
      return true;
    });
};

const _readWritable = (payload = {}, { partial = false } = {}) => {
  const data = {};
  const has = (key) => Object.prototype.hasOwnProperty.call(payload, key);

  if (!partial || has("title")) {
    const title = _trimmed(payload.title);
    if (title === "") throw new ApiError("title is required", 400);
    data.title = title;
  }

  for (const field of [
    "summary",
    "description",
    "location",
    "country",
    "city",
    "departmentName",
    "salaryPeriod",
  ]) {
    if (has(field)) data[field] = _trimmed(payload[field]);
  }

  for (const field of ["responsibilities", "requirements", "niceToHave", "benefits"]) {
    if (has(field)) data[field] = _lines(payload[field]);
  }

  for (const field of [
    "departmentId",
    "branchId",
    "recruiterUserId",
    "hiringManagerUserId",
  ]) {
    if (has(field)) data[field] = _objectId(payload[field]);
  }

  if (has("employmentKind")) {
    const kind = _trimmed(payload.employmentKind) || "permanent";
    if (!CONTRACT_KINDS.includes(kind)) {
      throw new ApiError(
        `employmentKind must be one of: ${CONTRACT_KINDS.join(", ")}`,
        400
      );
    }
    data.employmentKind = kind;
  }

  if (has("workMode")) {
    const mode = _trimmed(payload.workMode) || "onsite";
    if (!WORK_MODES.includes(mode)) {
      throw new ApiError(`workMode must be one of: ${WORK_MODES.join(", ")}`, 400);
    }
    data.workMode = mode;
  }

  if (has("educationLevel")) {
    const level = _trimmed(payload.educationLevel) || "none";
    if (!EDUCATION_LEVELS.includes(level)) {
      throw new ApiError(
        `educationLevel must be one of: ${EDUCATION_LEVELS.join(", ")}`,
        400
      );
    }
    data.educationLevel = level;
  }

  if (has("experienceYearsMin")) {
    data.experienceYearsMin = _count(payload.experienceYearsMin, "experienceYearsMin") ?? 0;
  }
  if (has("experienceYearsMax")) {
    data.experienceYearsMax = _count(payload.experienceYearsMax, "experienceYearsMax") ?? 0;
  }
  if (has("openings")) {
    const openings = _count(payload.openings, "openings");
    data.openings = openings && openings > 0 ? openings : 1;
  }

  if (has("salaryRangeMin")) data.salaryRangeMin = _decimal(payload.salaryRangeMin);
  if (has("salaryRangeMax")) data.salaryRangeMax = _decimal(payload.salaryRangeMax);
  if (has("salaryCurrency")) {
    data.salaryCurrency = _trimmed(payload.salaryCurrency).toUpperCase();
  }
  if (has("salaryIsPublic")) data.salaryIsPublic = Boolean(payload.salaryIsPublic);

  if (has("closesAt")) data.closesAt = asDay(payload.closesAt, "closesAt");

  if (has("applicationFormFields")) {
    data.applicationFormFields = _formFields(payload.applicationFormFields);
  }

  // `status` and `isPublic` are only set through publish/close/pause, never
  // through a plain write — see the header. `viewCount` and
  // `applicationCount` are `$inc`-only for the same reason.
  return data;
};

/** The checks that need the whole posting in view. */
const _validateShape = (posting) => {
  const min = Number(posting.experienceYearsMin || 0);
  const max = Number(posting.experienceYearsMax || 0);
  if (max > 0 && max < min) {
    throw new ApiError(
      "experienceYearsMax cannot be below experienceYearsMin (use 0 for no upper bound)",
      400
    );
  }

  const low = posting.salaryRangeMin ? Number(String(posting.salaryRangeMin)) : null;
  const high = posting.salaryRangeMax ? Number(String(posting.salaryRangeMax)) : null;
  if (low !== null && high !== null && high < low) {
    throw new ApiError("salaryRangeMax cannot be below salaryRangeMin", 400);
  }
};

const createPosting = async (companyId, payload, userId) => {
  const company = _requiredId(companyId, "companyId");
  const data = _readWritable(payload);
  _validateShape(data);

  const slug = await uniqueSlug(
    _trimmed(payload?.slug) || data.title,
    async (candidate) =>
      Boolean(await Posting.exists({ companyId: company, slug: candidate })),
    { fallback: "position" }
  );

  return Posting.create({
    ...data,
    companyId: company,
    slug,
    status: "draft",
    isPublic: false,
    createdBy: userId ? String(userId) : null,
    updatedBy: userId ? String(userId) : null,
  });
};

const updatePosting = async (companyId, postingId, payload, userId) => {
  const company = _requiredId(companyId, "companyId");
  const id = _requiredId(postingId, "id");

  const posting = await Posting.findOne({ _id: id, companyId: company });
  if (!posting) throw new ApiError("Job posting not found", 404);

  const data = _readWritable(payload, { partial: true });
  _validateShape({
    experienceYearsMin: data.experienceYearsMin ?? posting.experienceYearsMin,
    experienceYearsMax: data.experienceYearsMax ?? posting.experienceYearsMax,
    salaryRangeMin: Object.prototype.hasOwnProperty.call(data, "salaryRangeMin")
      ? data.salaryRangeMin
      : posting.salaryRangeMin,
    salaryRangeMax: Object.prototype.hasOwnProperty.call(data, "salaryRangeMax")
      ? data.salaryRangeMax
      : posting.salaryRangeMax,
  });

  // A slug change is deliberate and breaks existing links, so it only happens
  // when the caller names one — never as a side effect of renaming the title.
  const wantedSlug = _trimmed(payload?.slug);
  if (wantedSlug && wantedSlug !== posting.slug) {
    posting.slug = await uniqueSlug(
      wantedSlug,
      async (candidate) =>
        Boolean(
          await Posting.exists({
            companyId: company,
            slug: candidate,
            _id: { $ne: posting._id },
          })
        ),
      { fallback: "position" }
    );
  }

  Object.assign(posting, data);
  posting.updatedBy = userId ? String(userId) : null;
  await posting.save();
  return posting;
};

/**
 * Publishes a posting: visible in the company's process **and** on the site.
 *
 * Refuses a posting a stranger could not make sense of. A board full of
 * untitled, undescribed positions is worse for the company than an empty one,
 * and the check costs nothing next to the embarrassment.
 */
const publishPosting = async (companyId, postingId, userId, { isPublic = true } = {}) => {
  const company = _requiredId(companyId, "companyId");
  const id = _requiredId(postingId, "id");

  const posting = await Posting.findOne({ _id: id, companyId: company });
  if (!posting) throw new ApiError("Job posting not found", 404);

  if (_trimmed(posting.description) === "" && _trimmed(posting.summary) === "") {
    throw new ApiError(
      "add a description or a summary before publishing — a candidate has nothing else to go on",
      400
    );
  }

  if (posting.closesAt && new Date(posting.closesAt) < today()) {
    throw new ApiError(
      "this posting's closing date has already passed; move it before publishing",
      400
    );
  }

  posting.status = "published";
  posting.isPublic = Boolean(isPublic);
  posting.publishedAt = posting.publishedAt || new Date();
  posting.updatedBy = userId ? String(userId) : null;
  await posting.save();
  return posting;
};

/**
 * Takes a posting off the site without closing it.
 *
 * The case this exists for: a position that is still being filled internally
 * but should stop collecting applications.
 */
const pausePosting = async (companyId, postingId, userId) => {
  const company = _requiredId(companyId, "companyId");
  const id = _requiredId(postingId, "id");

  const posting = await Posting.findOne({ _id: id, companyId: company });
  if (!posting) throw new ApiError("Job posting not found", 404);

  posting.status = "paused";
  posting.isPublic = false;
  posting.updatedBy = userId ? String(userId) : null;
  await posting.save();
  return posting;
};

/**
 * Closes a posting.
 *
 * `filled` and `closed` are both endings, but they are not the same ending and
 * a count of "positions we gave up on" is worth having.
 */
const closePosting = async (companyId, postingId, userId, { filled = false } = {}) => {
  const company = _requiredId(companyId, "companyId");
  const id = _requiredId(postingId, "id");

  const posting = await Posting.findOne({ _id: id, companyId: company });
  if (!posting) throw new ApiError("Job posting not found", 404);

  posting.status = filled ? "filled" : "closed";
  posting.isPublic = false;
  posting.updatedBy = userId ? String(userId) : null;
  await posting.save();
  return posting;
};

const listPostings = async (companyId, query = {}) => {
  const company = _requiredId(companyId, "companyId");

  const filter = { companyId: company };
  const status = _trimmed(query.status);
  if (status && POSTING_STATUSES.includes(status)) filter.status = status;
  const department = _objectId(query.departmentId);
  if (department) filter.departmentId = department;
  if (query.isPublic !== undefined && query.isPublic !== null && query.isPublic !== "") {
    filter.isPublic = String(query.isPublic) === "true";
  }

  const limit = Number(query.limit) > 0 ? Math.min(Number(query.limit), 200) : 50;
  const skip = Number(query.skip) > 0 ? Number(query.skip) : 0;

  const [postings, total] = await Promise.all([
    Posting.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit),
    Posting.countDocuments(filter),
  ]);

  return { postings, total, limit, skip };
};

const getPosting = async (companyId, postingId) => {
  const company = _requiredId(companyId, "companyId");
  const id = _requiredId(postingId, "id");

  const posting = await Posting.findOne({ _id: id, companyId: company });
  if (!posting) throw new ApiError("Job posting not found", 404);
  return posting;
};

module.exports = {
  createPosting,
  updatePosting,
  publishPosting,
  pausePosting,
  closePosting,
  listPostings,
  getPosting,
};
