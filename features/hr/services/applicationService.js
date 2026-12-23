const crypto = require("node:crypto");
const mongoose = require("mongoose");

const Application = require("../models/jobApplicationModel");
const Posting = require("../models/jobPostingModel");
const stageService = require("./stageService");
const ApiError = require("../../../utils/apiError");
const { asDay, today } = require("./hrDates");
const {
  APPLICATION_SOURCES,
  APPLICATION_STATUSES,
  REFUSE_REASONS,
} = require("../hrConstants");

/**
 * Applications, and the pipeline they move through.
 *
 * Most of this file exists because **an application can be created by a
 * stranger**. The public form is the only unauthenticated write in the whole
 * feature, so everything that arrives through it is treated as hostile until
 * proven otherwise:
 *
 *   - only the fields below are read; anything else in the body is ignored,
 *     so a candidate cannot set their own rating, stage or status;
 *   - the stage comes from the company's configuration, never from the
 *     submission;
 *   - the posting is re-read from the database and must actually be open —
 *     the form could have been scraped from a page that has since closed;
 *   - every string is stored as text and escaped wherever it is rendered. A
 *     cover letter is **data**, not instructions, to a page and to the AI
 *     assistant alike.
 *
 * The other decision worth stating: **hiring does not create a user.** It
 * marks the application hired and hands back what an account and a contract
 * would need. A careless click in a kanban board must not be able to mint a
 * login.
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

/** Caps a field a stranger controls. Long enough to be useful, not unbounded. */
const _capped = (value, max) => _trimmed(value).slice(0, max);

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/**
 * An opaque key for the candidate's own status page.
 *
 * 32 bytes of CSPRNG, base64url. It is the only credential that page has, so
 * it is not derived from the application id, the email or the time — all of
 * which are guessable.
 */
const _publicToken = () => crypto.randomBytes(32).toString("base64url");

/**
 * The candidate, from whatever was submitted.
 *
 * Validated here rather than only in express-validator because this runs for
 * the public form too, and the public form's body is not the client's model.
 */
const _readCandidate = (payload = {}) => {
  const fullName = _capped(payload.fullName, 120);
  if (fullName === "") throw new ApiError("fullName is required", 400);

  const email = _capped(payload.email, 160).toLowerCase();
  if (!EMAIL.test(email)) {
    throw new ApiError("a valid email address is required", 400);
  }

  return {
    fullName,
    email,
    phone: _capped(payload.phone, 40),
    country: _capped(payload.country, 80),
    city: _capped(payload.city, 80),
    linkedIn: _capped(payload.linkedIn, 300),
    portfolio: _capped(payload.portfolio, 300),
  };
};

/**
 * The answers to a posting's extra questions.
 *
 * Driven by the **posting's** field list, not by what was submitted: an answer
 * to a question the posting does not ask is dropped, and a required question
 * with no answer is refused. Otherwise the form would be whatever the
 * submitter decided to send.
 */
const _readAnswers = (posting, submitted = {}) => {
  const fields = posting.applicationFormFields || [];
  const given = submitted && typeof submitted === "object" ? submitted : {};

  return fields.map((field) => {
    const raw = given[field.key];
    const value = _capped(Array.isArray(raw) ? raw.join(", ") : raw, 2000);

    if (field.isRequired && value === "") {
      throw new ApiError(`${field.label} is required`, 400);
    }

    if (field.kind === "select" && value !== "" && !field.options.includes(value)) {
      throw new ApiError(`${field.label} must be one of the listed options`, 400);
    }

    return { key: field.key, label: field.label, value };
  });
};

/**
 * Files an application against a posting.
 *
 * `trusted` separates the two callers. The public form is untrusted: the
 * source is forced to `website` and nothing about the pipeline can be set. An
 * HR user adding a candidate by hand may name the source and the stage.
 */
const createApplication = async (
  companyId,
  payload,
  userId,
  { trusted = false, posting: known = null } = {}
) => {
  const company = _requiredId(companyId, "companyId");

  const posting =
    known || (await Posting.findOne({ _id: _requiredId(payload?.postingId, "postingId"), companyId: company }));
  if (!posting) throw new ApiError("Job posting not found", 404);

  if (!trusted && !posting.isOpenOn(today())) {
    // The form may have been scraped from a page that has since closed, so
    // the posting is re-checked here and not only when the page was served.
    throw new ApiError("this position is no longer accepting applications", 409);
  }

  const candidate = _readCandidate(payload);
  const answers = _readAnswers(posting, payload?.answers);

  const source = trusted
    ? APPLICATION_SOURCES.includes(_trimmed(payload?.source))
      ? _trimmed(payload.source)
      : "manual"
    : "website";

  const stage = await stageService.defaultStageFor(company, posting._id);

  const document = {
    companyId: company,
    postingId: posting._id,
    postingTitle: posting.title,
    stageId: stage ? stage._id : null,
    stageName: stage ? stage.name : "",
    stageOrder: stage ? Number(stage.order) : 0,
    candidate,
    cvFileId: _trimmed(payload?.cvFileId) || null,
    cvFileName: _capped(payload?.cvFileName, 200),
    coverLetter: _capped(payload?.coverLetter, 8000),
    answers,
    expectedSalary:
      payload?.expectedSalary === undefined ||
      payload?.expectedSalary === null ||
      payload?.expectedSalary === ""
        ? null
        : mongoose.Types.Decimal128.fromString(String(payload.expectedSalary)),
    salaryCurrency: _capped(payload?.salaryCurrency, 8).toUpperCase(),
    availableFrom: asDay(payload?.availableFrom, "availableFrom"),
    noticePeriodDays: Number(payload?.noticePeriodDays) > 0 ? Number(payload.noticePeriodDays) : 0,
    source,
    referredByUserId: trusted ? _objectId(payload?.referredByUserId) : null,
    publicToken: _publicToken(),
    createdBy: userId ? String(userId) : null,
    updatedBy: userId ? String(userId) : null,
    timeline: [
      {
        kind: "applied",
        toStageName: stage ? stage.name : "",
        byUserId: userId ? String(userId) : null,
        at: new Date(),
      },
    ],
  };

  /**
   * The same person applying twice updates the card that exists.
   *
   * Somebody who does not get a confirmation email will press submit again,
   * and two cards for one candidate is how an interview gets scheduled twice.
   * The unique index is partial on `status: "active"`, so a refused candidate
   * applying next year still gets a fresh card — which they should.
   */
  const existing = await Application.findOne({
    companyId: company,
    postingId: posting._id,
    "candidate.email": candidate.email,
    status: "active",
  });

  if (existing) {
    existing.candidate = candidate;
    existing.answers = answers;
    if (document.cvFileId) {
      existing.cvFileId = document.cvFileId;
      existing.cvFileName = document.cvFileName;
    }
    if (document.coverLetter) existing.coverLetter = document.coverLetter;
    existing.timeline.push({
      kind: "reapplied",
      note: "applied again with the same email address",
      at: new Date(),
    });
    existing.updatedBy = userId ? String(userId) : null;
    await existing.save();
    return { application: existing, wasExisting: true };
  }

  const application = await Application.create(document);
  await Posting.updateOne({ _id: posting._id }, { $inc: { applicationCount: 1 } });

  return { application, wasExisting: false };
};

/** Moves an application to another stage, recording the move. */
const moveApplication = async (companyId, applicationId, payload, userId) => {
  const company = _requiredId(companyId, "companyId");
  const id = _requiredId(applicationId, "id");
  const stageId = _requiredId(payload?.stageId, "stageId");

  const application = await Application.findOne({ _id: id, companyId: company });
  if (!application) throw new ApiError("Application not found", 404);

  if (application.status !== "active") {
    throw new ApiError(
      `this application is ${application.status}; reopen it before moving it`,
      409
    );
  }

  const stages = await stageService.listStages(company, {
    postingId: application.postingId,
  });
  const stage = stages.find((row) => String(row._id) === String(stageId));
  if (!stage) throw new ApiError("Stage not found", 404);

  const from = application.stageName;
  application.stageId = stage._id;
  application.stageName = stage.name;
  application.stageOrder = Number(stage.order);
  application.timeline.push({
    kind: "stageChanged",
    fromStageName: from,
    toStageName: stage.name,
    note: _capped(payload?.note, 500),
    byUserId: userId ? String(userId) : null,
    at: new Date(),
  });
  application.updatedBy = userId ? String(userId) : null;

  // Moving into the stage the company flagged as refused is a refusal, not a
  // move. Otherwise a candidate sits in "Refused" with status `active` and
  // every count is wrong.
  if (stage.isRefusedStage) {
    application.status = "refused";
    application.refusedAt = new Date();
    application.refuseReason = application.refuseReason || "other";
  }

  await application.save();
  return application;
};

/** Turns a candidate down, with a reason. */
const refuseApplication = async (companyId, applicationId, payload, userId) => {
  const company = _requiredId(companyId, "companyId");
  const id = _requiredId(applicationId, "id");

  const application = await Application.findOne({ _id: id, companyId: company });
  if (!application) throw new ApiError("Application not found", 404);

  if (application.status === "hired") {
    throw new ApiError("this candidate was hired; they cannot be refused", 409);
  }

  const reason = _trimmed(payload?.reason);
  if (!REFUSE_REASONS.includes(reason)) {
    throw new ApiError(
      `reason must be one of: ${REFUSE_REASONS.join(", ")}`,
      400
    );
  }

  const refusedStage = await stageService.refusedStageFor(company, application.postingId);

  application.status = "refused";
  application.refuseReason = reason;
  application.refuseNote = _capped(payload?.note, 1000);
  application.refusedAt = new Date();
  if (refusedStage) {
    application.stageId = refusedStage._id;
    application.stageName = refusedStage.name;
    application.stageOrder = Number(refusedStage.order);
  }
  application.timeline.push({
    kind: "refused",
    toStageName: refusedStage ? refusedStage.name : application.stageName,
    note: reason,
    byUserId: userId ? String(userId) : null,
    at: new Date(),
  });
  application.updatedBy = userId ? String(userId) : null;

  await application.save();
  return application;
};

/**
 * Marks a candidate hired and says what would come next.
 *
 * **Creates nothing.** No user, no contract, no financial profile — it returns
 * a `nextSteps` block the client turns into a pre-filled form that a person
 * confirms. Auto-creating an account from a kanban drag would mean a stranger's
 * submitted name and email became a login, and the first time somebody dragged
 * the wrong card there would be an account to clean up.
 */
const hireApplication = async (companyId, applicationId, payload, userId) => {
  const company = _requiredId(companyId, "companyId");
  const id = _requiredId(applicationId, "id");

  const application = await Application.findOne({ _id: id, companyId: company });
  if (!application) throw new ApiError("Application not found", 404);

  if (application.status === "hired") {
    throw new ApiError("this candidate is already marked hired", 409);
  }
  if (application.status === "refused") {
    throw new ApiError(
      "this candidate was refused; move them back to an active stage first",
      409
    );
  }

  const posting = await Posting.findOne({ _id: application.postingId, companyId: company });
  const hiredStage = await stageService.hiredStageFor(company, application.postingId);

  application.status = "hired";
  application.hiredAt = new Date();
  application.hiredUserId = _objectId(payload?.userId);
  if (hiredStage) {
    application.stageId = hiredStage._id;
    application.stageName = hiredStage.name;
    application.stageOrder = Number(hiredStage.order);
  }
  application.timeline.push({
    kind: "hired",
    toStageName: hiredStage ? hiredStage.name : application.stageName,
    note: _capped(payload?.note, 500),
    byUserId: userId ? String(userId) : null,
    at: new Date(),
  });
  application.updatedBy = userId ? String(userId) : null;
  await application.save();

  if (posting) {
    const filled = Number(posting.filledCount || 0) + 1;
    posting.filledCount = filled;
    // Closing it is still a decision somebody makes, not something that
    // happens because a counter reached a number — a company may keep a
    // position open to build a bench.
    await posting.save();
  }

  return {
    application,
    nextSteps: {
      /** What `POST /users` would need. The client confirms it. */
      user: {
        fullName: application.candidate.fullName,
        email: application.candidate.email,
        phone: application.candidate.phone,
      },
      /** What `POST /hr/contracts` would need, once the user exists. */
      contract: {
        jobTitle: posting ? posting.title : application.postingTitle,
        kind: posting ? posting.employmentKind : "permanent",
        departmentId: posting ? posting.departmentId : null,
        branchId: posting ? posting.branchId : null,
        startDate: application.availableFrom,
      },
      postingFilled: posting
        ? Number(posting.filledCount) >= Number(posting.openings)
        : false,
    },
  };
};

/** HR's own note and rating. Never shown to the candidate. */
const annotateApplication = async (companyId, applicationId, payload, userId) => {
  const company = _requiredId(companyId, "companyId");
  const id = _requiredId(applicationId, "id");

  const application = await Application.findOne({ _id: id, companyId: company });
  if (!application) throw new ApiError("Application not found", 404);

  if (Object.prototype.hasOwnProperty.call(payload || {}, "rating")) {
    const rating = Number(payload.rating);
    if (!Number.isFinite(rating) || rating < 0 || rating > 5) {
      throw new ApiError("rating must be between 0 and 5", 400);
    }
    application.rating = rating;
  }

  const note = _capped(payload?.note, 2000);
  if (note !== "") {
    application.notes = note;
    application.timeline.push({
      kind: "note",
      note,
      byUserId: userId ? String(userId) : null,
      at: new Date(),
    });
  }

  application.updatedBy = userId ? String(userId) : null;
  await application.save();
  return application;
};

const listApplications = async (companyId, query = {}) => {
  const company = _requiredId(companyId, "companyId");

  const filter = { companyId: company };
  const posting = _objectId(query.postingId);
  if (posting) filter.postingId = posting;
  const stage = _objectId(query.stageId);
  if (stage) filter.stageId = stage;
  const status = _trimmed(query.status);
  if (status && APPLICATION_STATUSES.includes(status)) filter.status = status;

  const search = _trimmed(query.search);
  if (search !== "") {
    // Escaped before it reaches the regex: a candidate's name is data, and an
    // unescaped `(` in a search box is a thrown exception at best.
    const safe = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    filter.$or = [
      { "candidate.fullName": { $regex: safe, $options: "i" } },
      { "candidate.email": { $regex: safe, $options: "i" } },
    ];
  }

  const limit = Number(query.limit) > 0 ? Math.min(Number(query.limit), 200) : 50;
  const skip = Number(query.skip) > 0 ? Number(query.skip) : 0;

  const [applications, total] = await Promise.all([
    Application.find(filter)
      .sort({ stageOrder: 1, createdAt: -1 })
      .skip(skip)
      .limit(limit),
    Application.countDocuments(filter),
  ]);

  return { applications, total, limit, skip };
};

const getApplication = async (companyId, applicationId) => {
  const company = _requiredId(companyId, "companyId");
  const id = _requiredId(applicationId, "id");

  const application = await Application.findOne({ _id: id, companyId: company });
  if (!application) throw new ApiError("Application not found", 404);
  return application;
};

/**
 * The board: stages, with their applications and counts.
 *
 * One round trip, because a kanban with seven columns would otherwise be seven
 * requests that arrive out of order and render a board that flickers.
 */
const board = async (companyId, { postingId = null } = {}) => {
  const company = _requiredId(companyId, "companyId");
  const posting = _objectId(postingId);

  const stages = await stageService.listStages(company, { postingId: posting });

  const filter = { companyId: company, status: "active" };
  if (posting) filter.postingId = posting;

  const applications = await Application.find(filter).sort({ createdAt: -1 });

  const byStage = new Map(stages.map((stage) => [String(stage._id), []]));
  const unassigned = [];
  for (const application of applications) {
    const key = String(application.stageId || "");
    if (byStage.has(key)) byStage.get(key).push(application);
    else unassigned.push(application);
  }

  return {
    columns: stages.map((stage) => ({
      stage,
      applications: byStage.get(String(stage._id)) || [],
      count: (byStage.get(String(stage._id)) || []).length,
    })),
    // Applications whose stage was deleted out from under them. Surfaced
    // rather than dropped: invisible rows are how candidates get forgotten.
    unassigned,
    total: applications.length,
  };
};

/**
 * What a candidate may see about their own application.
 *
 * Resolved from the token alone, and deliberately thin: the stage's public
 * name if the company set one, the stage name otherwise, and nothing else. Not
 * the rating, not HR's notes, not who else applied.
 */
const statusByToken = async (token, { companyId = null } = {}) => {
  const raw = _trimmed(token);
  if (raw === "") throw new ApiError("Application not found", 404);

  // Scoped to the company whose careers page asked. A token is unguessable, but
  // it is still issued by one company, and the public status page is reached
  // through a company's own slug: without this, company A's careers site would
  // happily render an application that belongs to company B.
  const filter = { publicToken: raw };
  const company = _objectId(companyId);
  if (company) filter.companyId = company;

  const application = await Application.findOne(filter);
  if (!application) throw new ApiError("Application not found", 404);

  const stages = await stageService.listStages(application.companyId, {
    postingId: application.postingId,
  });
  const stage = stages.find((row) => String(row._id) === String(application.stageId));

  return {
    postingTitle: application.postingTitle,
    candidateName: application.candidate.fullName,
    appliedAt: application.createdAt,
    stage: stage ? stage.publicName || stage.name : application.stageName,
    status: application.status,
    isClosed: application.status !== "active",
  };
};

module.exports = {
  createApplication,
  moveApplication,
  refuseApplication,
  hireApplication,
  annotateApplication,
  listApplications,
  getApplication,
  board,
  statusByToken,
};
