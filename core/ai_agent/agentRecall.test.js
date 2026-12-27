const test = require("node:test");
const assert = require("node:assert/strict");

const {
  RECALL_LIMIT,
  entitiesFromSteps,
  mergeEntities,
  describeEntities,
} = require("./agentRecall");
const { ToolOutcome } = require("./agentTool");

/**
 * Not looking the same thing up twice.
 *
 * The expensive part of a turn is the round trip to the model — seconds, not
 * the milliseconds a database query costs. A conversation that has already
 * established which row "Acme" is should not spend another one establishing
 * it again, so the ids a turn resolved are carried into the next turn's
 * context.
 */

const step = (tool, data, { ok = true } = {}) => ({
  tool,
  outcome: ok ? ToolOutcome.success({ summary: "", data }) : ToolOutcome.failure("no"),
});

test("a company a lookup found is remembered by name and id", () => {
  const found = entitiesFromSteps([
    step("find_company_by_name", { found: true, company: { id: "c1", title: "Acme" } }),
  ]);
  assert.deepEqual(found, [{ type: "company", id: "c1", label: "Acme" }]);
});

test("a user is remembered by whichever name they have", () => {
  // The user tools report `full_name`; some report only an email. Either is
  // what somebody would call them by.
  assert.deepEqual(
    entitiesFromSteps([step("get_user", { user: { id: "u1", full_name: "Dana" } })]),
    [{ type: "user", id: "u1", label: "Dana" }],
  );
  assert.deepEqual(
    entitiesFromSteps([step("get_user", { user: { id: "u2", email: "d@x.test" } })]),
    [{ type: "user", id: "u2", label: "d@x.test" }],
  );
});

test("the rows a list returned are all remembered", () => {
  const found = entitiesFromSteps([
    step("list_companies", { companies: [{ id: "c1", title: "A" }, { id: "c2", title: "B" }] }),
  ]);
  assert.deepEqual(found.map((e) => e.id), ["c1", "c2"]);
});

test("a step that failed identified nothing", () => {
  assert.deepEqual(
    entitiesFromSteps([step("get_company", { company: { id: "c1", title: "A" } }, { ok: false })]),
    [],
  );
});

test("a row with no name is not remembered", () => {
  // An id on its own is no use: the point is to recognise the thing when the
  // person names it again, and there is nothing here to recognise.
  assert.deepEqual(entitiesFromSteps([step("get_company", { company: { id: "c1" } })]), []);
});

test("what a tool returns that is not a row is left alone", () => {
  // A count, a confirmation, a navigation key. Sweeping up "anything with an
  // id" would fill the context with rows the conversation never mentioned.
  assert.deepEqual(entitiesFromSteps([step("count_companies", { count: 23 })]), []);
  assert.deepEqual(entitiesFromSteps([step("open_screen", { navigate: "companies" })]), []);
});

test("the newest is first, because the conversation has moved on", () => {
  const merged = mergeEntities(
    [{ type: "company", id: "old", label: "Old" }],
    [{ type: "company", id: "new", label: "New" }],
  );
  assert.deepEqual(merged.map((e) => e.id), ["new", "old"]);
});

test("the same row twice is one entry, at its newest place", () => {
  const merged = mergeEntities(
    [{ type: "company", id: "c1", label: "Acme" }, { type: "user", id: "u1", label: "Dana" }],
    [{ type: "company", id: "c1", label: "Acme Ltd" }],
  );
  assert.equal(merged.length, 2);
  assert.deepEqual(merged[0], { type: "company", id: "c1", label: "Acme Ltd" });
});

test("a company and a user may share an id without colliding", () => {
  const merged = mergeEntities(
    [],
    [
      { type: "company", id: "same", label: "A company" },
      { type: "user", id: "same", label: "A person" },
    ],
  );
  assert.equal(merged.length, 2);
});

test("the list is capped, and the oldest is what goes", () => {
  const many = Array.from({ length: RECALL_LIMIT + 4 }, (_, i) => ({
    type: "company",
    id: `c${i}`,
    label: `C${i}`,
  }));
  const merged = mergeEntities(many, []);
  assert.equal(merged.length, RECALL_LIMIT);
  assert.equal(merged[0].id, "c0", "the order it was given is kept");
});

test("the model is told to use these and to re-check a wrong one", () => {
  const lines = describeEntities([{ type: "company", id: "c1", label: "Acme" }]).join("\n");
  assert.match(lines, /# Already identified in this conversation/);
  assert.match(lines, /company c1: "Acme"/);
  assert.match(lines, /instead of searching for the same thing again/);
  // Not "trust this": a row can be renamed or removed between two turns, and
  // a model told to trust a list keeps trusting it after that happens.
  assert.match(lines, /look it up again and carry on/);
});

test("nothing identified says nothing at all", () => {
  assert.deepEqual(describeEntities([]), []);
  assert.deepEqual(describeEntities(), []);
});
