const mongoose = require("mongoose");

const Stage = require("../models/applicationStageModel");
const ApiError = require("../../../utils/apiError");
const { DEFAULT_APPLICATION_STAGES } = require("../hrConstants");

/**
 * The columns of the hiring pipeline.
 *
 * Seeded on first use rather than assumed: a company that has never configured
 * stages gets the seven in `DEFAULT_APPLICATION_STAGES` as **rows it can
 * rename, reorder and delete**, instead of an enum it cannot. A company that
 * cannot rename "Technical" to "Portfolio review" will keep its pipeline in a
 * spreadsheet.
 *
 * Two invariants are enforced here rather than by an index, because a partial
 * unique index on a boolean would also forbid the second `false` — which is
 * every other stage:
 *
 *   - at most one `isHiredStage` per company;
 *   - at most one `isDefaultStage` per company.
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

/**
 * The company's stages, seeding the defaults the first time.
 *
 * The seed is attempted once and a duplicate-key race is swallowed: two
 * clients opening the board at the same moment must not produce fourteen
 * stages, and whichever insert lost the race can simply read what the winner
 * wrote.
 */
const listStages = async (companyId, { postingId = null } = {}) => {
  const company = _requiredId(companyId, "companyId");

  let stages = await Stage.find({ companyId: company }).sort({ order: 1 });

  if (stages.length === 0) {
    try {
      await Stage.insertMany(
        DEFAULT_APPLICATION_STAGES.map((stage) => ({
          ...stage,
          companyId: company,
        })),
        { ordered: true }
      );
    } catch (error) {
      if (error?.code !== 11000) throw error;
    }
    stages = await Stage.find({ companyId: company }).sort({ order: 1 });
  }

  const posting = _objectId(postingId);
  if (!posting) return stages;

  // A posting's board shows the company-wide stages plus the ones scoped to
  // that posting, in one order.
  return stages.filter(
    (stage) => !stage.postingId || String(stage.postingId) === String(posting)
  );
};

/** Where a new application lands: the default stage, or the first one. */
const defaultStageFor = async (companyId, postingId = null) => {
  const stages = await listStages(companyId, { postingId });
  return stages.find((stage) => stage.isDefaultStage) || stages[0] || null;
};

/** The stage that means hired, when the company has named one. */
const hiredStageFor = async (companyId, postingId = null) => {
  const stages = await listStages(companyId, { postingId });
  return stages.find((stage) => stage.isHiredStage) || null;
};

/** The stage that means refused, when the company has named one. */
const refusedStageFor = async (companyId, postingId = null) => {
  const stages = await listStages(companyId, { postingId });
  return stages.find((stage) => stage.isRefusedStage) || null;
};

/** Clears a flag from every other stage, so only one carries it. */
const _makeExclusive = async (companyId, stageId, flag) => {
  await Stage.updateMany(
    { companyId, _id: { $ne: stageId }, [flag]: true },
    { $set: { [flag]: false } }
  );
};

const _readWritable = (payload = {}, { partial = false } = {}) => {
  const data = {};
  const has = (key) => Object.prototype.hasOwnProperty.call(payload, key);

  if (!partial || has("name")) {
    const name = _trimmed(payload.name);
    if (name === "") throw new ApiError("name is required", 400);
    data.name = name;
  }

  if (has("publicName")) data.publicName = _trimmed(payload.publicName);
  if (has("colour")) data.colour = _trimmed(payload.colour);
  if (has("order")) data.order = Number(payload.order) || 0;
  if (has("postingId")) data.postingId = _objectId(payload.postingId);

  for (const flag of ["isDefaultStage", "isHiredStage", "isRefusedStage", "isFolded"]) {
    if (has(flag)) data[flag] = Boolean(payload[flag]);
  }

  return data;
};

const createStage = async (companyId, payload, userId) => {
  const company = _requiredId(companyId, "companyId");
  const data = _readWritable(payload);

  // Make sure the defaults exist before adding to them, or the first custom
  // stage would be the only stage the company has.
  await listStages(company);

  if (!Object.prototype.hasOwnProperty.call(data, "order")) {
    const last = await Stage.findOne({ companyId: company }).sort({ order: -1 });
    data.order = last ? Number(last.order) + 1 : 0;
  }

  const stage = await Stage.create({
    ...data,
    companyId: company,
    createdBy: userId ? String(userId) : null,
    updatedBy: userId ? String(userId) : null,
  });

  for (const flag of ["isDefaultStage", "isHiredStage", "isRefusedStage"]) {
    if (stage[flag]) await _makeExclusive(company, stage._id, flag);
  }

  return stage;
};

const updateStage = async (companyId, stageId, payload, userId) => {
  const company = _requiredId(companyId, "companyId");
  const id = _requiredId(stageId, "id");

  const stage = await Stage.findOne({ _id: id, companyId: company });
  if (!stage) throw new ApiError("Stage not found", 404);

  const data = _readWritable(payload, { partial: true });
  Object.assign(stage, data);
  stage.updatedBy = userId ? String(userId) : null;
  await stage.save();

  for (const flag of ["isDefaultStage", "isHiredStage", "isRefusedStage"]) {
    if (data[flag]) await _makeExclusive(company, stage._id, flag);
  }

  return stage;
};

/**
 * Removes a stage, refusing while anything is still in it.
 *
 * Deleting a column with candidates in it would leave them pointing at a stage
 * that no longer exists — invisible on the board, and impossible to move. The
 * caller is told to move them first, which is a thing a person can act on.
 */
const deleteStage = async (companyId, stageId) => {
  const company = _requiredId(companyId, "companyId");
  const id = _requiredId(stageId, "id");

  const stage = await Stage.findOne({ _id: id, companyId: company });
  if (!stage) throw new ApiError("Stage not found", 404);

  // Required late so the two services can reference each other's models
  // without a cycle at load time.
  const Application = require("../models/jobApplicationModel");
  const inStage = await Application.countDocuments({
    companyId: company,
    stageId: stage._id,
    status: "active",
  });

  if (inStage > 0) {
    throw new ApiError(
      `${inStage} application${inStage === 1 ? " is" : "s are"} still in "${stage.name}". ` +
        "Move them to another stage first.",
      409
    );
  }

  await Stage.deleteOne({ _id: stage._id });
  return { id: String(stage._id) };
};

/** Rewrites the order of several stages at once, as a drag-and-drop does. */
const reorderStages = async (companyId, order = [], userId) => {
  const company = _requiredId(companyId, "companyId");
  if (!Array.isArray(order) || order.length === 0) {
    throw new ApiError("order must be a list of stage ids", 400);
  }

  const ids = order.map((id, index) => ({ id: _objectId(id), index })).filter((row) => row.id);

  await Promise.all(
    ids.map((row) =>
      Stage.updateOne(
        { _id: row.id, companyId: company },
        { $set: { order: row.index, updatedBy: userId ? String(userId) : null } }
      )
    )
  );

  return listStages(company);
};

module.exports = {
  listStages,
  defaultStageFor,
  hiredStageFor,
  refusedStageFor,
  createStage,
  updateStage,
  deleteStage,
  reorderStages,
};
