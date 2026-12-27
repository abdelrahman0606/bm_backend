const mongoose = require("mongoose");

const ApiError = require("../../utils/apiError");
const { escapeRegex, foldForCompare } = require("../../core/search/textSearch");
const {
  MEMORY_KINDS,
  MAX_FACT_CHARS,
  EMPTY_MEMORY,
  mentionedEntities,
  patternOf,
  relevantSkills,
  learnedEntities,
  learnedSkill,
  isSecret,
} = require("../../core/ai_agent/agentMemory");
const AiMemory = require("./aiMemoryModel");
const companyService = require("../companies/companyService");
const userService = require("../users/userService");

/**
 * Keeping what the assistant learns, and bringing back what a turn needs.
 *
 * The database stays the truth. A remembered name says what to look up before
 * the model is asked, in a query that takes milliseconds, instead of after, in
 * a round trip that takes seconds. So a company that was renamed, deleted or
 * put out of this person's reach since is never offered from memory.
 */

/** How many of each are kept. The ones unused for longest go first. */
const KEPT = Object.freeze({
  [MEMORY_KINDS.ENTITY]: 300,
  [MEMORY_KINDS.FACT]: 50,
  [MEMORY_KINDS.SKILL]: 100,
});

const MAX_ALIASES = 5;

/** Remembering is there to save time. Past this it is costing it. */
const RECALL_BUDGET_MS = 2000;

/** The memory tools themselves teach nothing about how to do things. */
const MEMORY_TOOLS = Object.freeze(["remember_this", "show_memory", "forget_memory"]);

/**
 * The rows that go by a name now, among those this person may see. The same
 * services the tools use, so the same rules decide.
 */
const LOOK_UP = Object.freeze({
  company: async (name, { userId, actor }) => {
    const { companies } = await companyService.getCompanies({ page: 0, limit: 5, search: name }, userId, actor);
    return companies.map((row) => ({ id: String(row.id || row._id), label: row.title }));
  },
  user: async (name, { actor }) => {
    const { users } = await userService.getAllUsers({ page: 0, limit: 5, search: escapeRegex(name) }, actor);
    return users.map((row) => ({ id: String(row.id || row._id), label: row.fullName || row.email }));
  },
});

/**
 * What a remembered name stands for today.
 *
 * Said in full, it is every row that carries that name, so two companies
 * called the same are both offered and the model asks. Said by an alias, it
 * counts only while the alias still finds that one row and nothing else.
 */
const _confirm = async ({ memory, said }, caller) => {
  const lookUp = LOOK_UP[memory.type];
  if (!lookUp) return [];
  const rows = await lookUp(said, caller);
  const named = rows.filter((row) => foldForCompare(row.label) === foldForCompare(said));
  const meant = named.length > 0 ? named : rows.length === 1 && rows[0].id === memory.refId ? rows : [];
  return meant.map((row) => ({ type: memory.type, ...row }));
};

const _recall = async ({ userId, actor, message, toolNames }) => {
  const memories = await AiMemory.find({ userId }).sort({ lastUsedAt: -1 }).limit(450).lean();
  if (memories.length === 0) return EMPTY_MEMORY;

  const mentioned = mentionedEntities(message, memories);
  const confirmed = (
    await Promise.all(mentioned.map((hit) => _confirm(hit, { userId, actor }).catch(() => [])))
  ).flat();
  const entities = [...new Map(confirmed.map((row) => [`${row.type}:${row.id}`, row])).values()];

  return {
    facts: memories.filter((row) => row.kind === MEMORY_KINDS.FACT).map((row) => row.text),
    entities,
    skills: relevantSkills(
      patternOf(message, mentioned.map(({ memory }) => memory)),
      memories,
      { names: toolNames },
    ).map(({ text, tools }) => ({ text, tools })),
  };
};

/**
 * What this message calls for from memory. Never throws and never keeps a
 * turn waiting: one with no memory is slower, not broken.
 */
const recall = async ({ userId, actor, message = "", toolNames = [], budgetMs = RECALL_BUDGET_MS }) => {
  let timer;
  try {
    return await Promise.race([
      _recall({ userId, actor, message, toolNames }),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("took too long")), budgetMs);
      }),
    ]);
  } catch (error) {
    console.error(`[ai-memory] could not be read: ${error.message}`);
    return EMPTY_MEMORY;
  } finally {
    clearTimeout(timer);
  }
};

const _prune = async (userId, kind) => {
  const spare = await AiMemory.find({ userId, kind }).sort({ lastUsedAt: -1 }).skip(KEPT[kind]).select("_id").lean();
  if (spare.length > 0) await AiMemory.deleteMany({ _id: { $in: spare.map((row) => row._id) } });
};

const _learnEntities = async (userId, entities) => {
  if (entities.length === 0) return;
  const now = new Date();
  await AiMemory.bulkWrite(
    entities.map(({ type, id, label, aliases }) => ({
      updateOne: {
        filter: { userId, kind: MEMORY_KINDS.ENTITY, key: `${type}:${id}` },
        update: {
          $set: { type, refId: id, label, lastUsedAt: now },
          $inc: { uses: 1 },
          // Pushed out and put back, so the newest name is the last to go.
          ...(aliases.length > 0 ? { $push: { aliases: { $each: aliases, $slice: -MAX_ALIASES } } } : {}),
        },
        upsert: true,
      },
    })),
    { ordered: false },
  );
  await _prune(userId, MEMORY_KINDS.ENTITY);
};

const _learnSkill = async (userId, skill) => {
  if (!skill) return;
  const filter = { userId, kind: MEMORY_KINDS.SKILL, key: skill.key };
  const known = await AiMemory.findOne(filter).select("tools").lean();
  // Kept as it was unless this way was shorter: learning a detour is unlearning.
  const better = !known || skill.tools.length < known.tools.length;
  await AiMemory.updateOne(
    filter,
    {
      $set: { lastUsedAt: new Date(), ...(better ? { text: skill.text, tools: skill.tools } : {}) },
      $inc: { uses: 1 },
    },
    { upsert: true },
  );
  await _prune(userId, MEMORY_KINDS.SKILL);
};

/**
 * Learns from a finished turn. Never throws, and nobody waits for it: the
 * person already has their answer.
 *
 * @param {Array} steps  `{ tool, arguments, outcome }`, in order.
 * @param {boolean} answered  Whether the turn ended in an answer. One that is
 *   waiting on a confirmation has not shown yet that it works.
 */
const learn = async ({ userId, message, steps = [], answered = false }) => {
  try {
    const entities = learnedEntities(steps);
    await _learnEntities(userId, entities);
    if (!answered || steps.length === 0) return;

    const known = await AiMemory.find({ userId, kind: MEMORY_KINDS.ENTITY })
      .sort({ lastUsedAt: -1 })
      .select("type label aliases")
      .lean();
    await _learnSkill(userId, learnedSkill({ message, steps, entities: known, ignore: MEMORY_TOOLS }));
  } catch (error) {
    console.error(`[ai-memory] could not learn from a turn: ${error.message}`);
  }
};

/** Keeps something the person asked to have remembered. */
const remember = async ({ userId, text }) => {
  const words = String(text ?? "").trim().replace(/\s+/g, " ");
  if (words === "") throw new ApiError("There is nothing to remember", 400);
  if (words.length > MAX_FACT_CHARS) {
    throw new ApiError(`That is too long to remember. Keep it under ${MAX_FACT_CHARS} characters`, 400);
  }
  if (isSecret(words)) {
    throw new ApiError("Passwords, codes and card numbers are never kept in memory", 400);
  }
  const memory = await AiMemory.findOneAndUpdate(
    { userId, kind: MEMORY_KINDS.FACT, key: foldForCompare(words) },
    { $set: { text: words, lastUsedAt: new Date() }, $inc: { uses: 1 } },
    { upsert: true, new: true },
  ).lean();
  await _prune(userId, MEMORY_KINDS.FACT);
  return memory;
};

const _shown = (row) => ({
  id: String(row._id),
  kind: row.kind,
  ...(row.kind === MEMORY_KINDS.ENTITY
    ? { type: row.type, refId: row.refId, label: row.label, aliases: [...new Set(row.aliases)] }
    : { text: row.text }),
  ...(row.kind === MEMORY_KINDS.SKILL ? { tools: row.tools } : {}),
  uses: row.uses,
  lastUsedAt: row.lastUsedAt,
});

const list = async ({ userId, kind = null }) => {
  const rows = await AiMemory.find({ userId, ...(kind ? { kind } : {}) }).sort({ lastUsedAt: -1 }).lean();
  return rows.map(_shown);
};

const forget = async ({ userId, id }) => {
  const row = mongoose.Types.ObjectId.isValid(id) ? await AiMemory.findOneAndDelete({ _id: id, userId }).lean() : null;
  if (!row) throw new ApiError("Memory not found", 404);
  return _shown(row);
};

const forgetAll = async ({ userId }) => {
  const { deletedCount } = await AiMemory.deleteMany({ userId });
  return { deleted: deletedCount };
};

module.exports = { recall, learn, remember, list, forget, forgetAll };
