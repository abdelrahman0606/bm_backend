/**
 * What a conversation has already identified.
 *
 * A turn that answers "show me Acme's logo" has to know which row Acme is.
 * The first time, that is a lookup and there is no way round it. The second
 * time — "and change its description", "what about its departments" — the
 * conversation already established it, and looking it up again costs another
 * round trip to the model, which is the expensive thing here: a database
 * query is milliseconds and a question put to a model is seconds.
 *
 * So the ids a turn resolved are kept against the chat and put back in the
 * next turn's context. The model can then act on one directly instead of
 * asking for it again.
 *
 * Two things this is not:
 *
 *   - **Not a cache.** Nothing is read from it. It is a list of names and
 *     ids, and every tool the model calls with one still goes through the
 *     service and its permission checks. A stale id fails the way any wrong
 *     id fails — "no company with that id" — and the model looks it up again.
 *   - **Not a summary of the conversation.** The transcript is that, and it
 *     is already carried. This is only the handful of rows that were named,
 *     so that naming them again is free.
 */

/** How many to carry. Enough for a conversation, short enough to stay cheap. */
const RECALL_LIMIT = 8;

/** The label a row goes by when somebody refers to it out loud. */
const _labelOf = (row) =>
  row?.title || row?.full_name || row?.fullName || row?.name || row?.email || null;

const _idOf = (row) => {
  const id = row?.id ?? row?._id;
  return id ? String(id) : null;
};

const _entry = (type, row) => {
  const id = _idOf(row);
  const label = _labelOf(row);
  if (!id || !label) return null;
  return { type, id, label: String(label) };
};

/**
 * Where a tool result keeps the rows it is about.
 *
 * Listed rather than discovered, because a guess at "anything with an id in
 * it" would sweep up the ids of things nobody named — a file record, a
 * department that happened to be in a company's details — and fill the
 * context with rows the conversation never mentioned.
 */
const SHAPES = [
  { key: "company", type: "company", many: false },
  { key: "companies", type: "company", many: true },
  { key: "user", type: "user", many: false },
  { key: "users", type: "user", many: true },
  { key: "matches", type: null, many: true },
  { key: "created", type: null, many: false },
  { key: "updated_company", type: "company", many: false },
];

/** Which kind of row a tool deals in, by its name. */
const _typeOfTool = (toolName) => {
  const name = String(toolName || "");
  if (name.includes("compan")) return "company";
  if (name.includes("user") || name.includes("member") || name.includes("role")) return "user";
  return null;
};

/**
 * The rows one turn's steps identified, newest intent last.
 *
 * Only successful steps: a step that failed identified nothing, and a step
 * that was refused identified something the person may not even see.
 */
const entitiesFromSteps = (steps = []) => {
  const found = [];

  steps.forEach((step) => {
    if (!step?.outcome?.ok) return;
    const {data} = step.outcome;
    if (!data || typeof data !== "object") return;

    const fallback = _typeOfTool(step.tool);

    SHAPES.forEach(({ key, type, many }) => {
      const value = data[key];
      if (value === undefined || value === null) return;
      const rows = many ? value : [value];
      if (!Array.isArray(rows)) return;
      rows.forEach((row) => {
        const entry = _entry(type || fallback, row);
        if (entry && entry.type) found.push(entry);
      });
    });
  });

  return found;
};

/**
 * The chat's list with this turn's rows folded in, newest first.
 *
 * Newest first because a conversation that has moved on to another company
 * means the one it is on now, and because the list is cut at
 * [RECALL_LIMIT] — the oldest is the one to lose.
 */
const mergeEntities = (known = [], found = [], { limit = RECALL_LIMIT } = {}) => {
  const merged = [];
  const seen = new Set();

  [...found].reverse().concat(known).forEach((entry) => {
    if (!entry || !entry.id || !entry.type) return;
    const key = `${entry.type}:${entry.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    merged.push({ type: entry.type, id: String(entry.id), label: String(entry.label ?? "") });
  });

  return merged.slice(0, limit);
};

/**
 * The lines the model is shown, or an empty array when there is nothing.
 *
 * Phrased as what is already known rather than as an instruction, and the
 * instruction is one line: use it, and look it up again if it turns out to be
 * wrong. A model told to trust a list would keep trusting it after a row was
 * renamed or removed.
 */
const describeEntities = (entities = []) => {
  const rows = (entities || []).filter((e) => e && e.id && e.label);
  if (rows.length === 0) return [];

  return [
    "",
    "# Already identified in this conversation",
    "These were looked up earlier in this conversation. Use an id from here " +
      "instead of searching for the same thing again. If one turns out to be " +
      "wrong — no such row, or the wrong name — look it up again and carry on.",
    ...rows.map((row) => `- ${row.type} ${row.id}: "${row.label}"`),
  ];
};

module.exports = {
  RECALL_LIMIT,
  entitiesFromSteps,
  mergeEntities,
  describeEntities,
};
