const test = require("node:test");
const assert = require("node:assert/strict");

/**
 * The memory against a real MongoDB: what is kept, what is offered back, and
 * that the database has the last word on both.
 *
 *   AI_MEMORY_TEST_MONGO_URI=mongodb://127.0.0.1:27017/memory_test \
 *     node --test features/ai_assistant/aiMemory.db.test.js
 *
 * Only a loopback address is taken: this empties the collections it uses.
 */
const uri = process.env.AI_MEMORY_TEST_MONGO_URI || "";
const usable = /^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/\w*test\w*$/.test(uri);
const it = (name, fn) =>
  test(name, { skip: usable ? false : "set AI_MEMORY_TEST_MONGO_URI to a local *test* database" }, fn);

const mongoose = require("mongoose");
const AiMemory = require("./aiMemoryModel");
const Company = require("../companies/companyModel");
const User = require("../users/userModel");
const memory = require("./aiMemoryService");

const actorOf = ({ _id, role, permissions = [] }) => ({ _id, id: String(_id), role, permissions });
const userId = String(new mongoose.Types.ObjectId());
const actor = actorOf({ _id: userId, role: "master" });
const addCompany = async (title) => {
  const { insertedId } = await Company.collection.insertOne({ title, createdBy: userId, isDeleted: false, createdAt: new Date() });
  return String(insertedId);
};
const step = (tool, data, args = {}) => ({ tool, arguments: args, outcome: { ok: true, data } });
const found = (id, title, name) => step("find_company_by_name", { company: { id, title } }, { name });
const recall = (message, extra = {}) =>
  memory.recall({ userId, actor, message, toolNames: ["update_company", "find_company_by_name"], ...extra });

test.before(async () => {
  if (!usable) return;
  await mongoose.connect(uri);
  await AiMemory.init();
});
test.beforeEach(async () => {
  if (usable) await Promise.all([AiMemory.deleteMany({}), Company.deleteMany({}), User.deleteMany({})]);
});
test.after(async () => {
  if (usable) await mongoose.disconnect();
});

it("a company found once is known the next time, by its name and by what it is called", async () => {
  const id = await addCompany("Kingdom Touch");
  await memory.learn({ userId, message: "find kingdom", steps: [found(id, "Kingdom Touch", "kingdom")], answered: true });

  for (const message of ["change the description of Kingdom Touch", "rename kingdom to X"]) {
    assert.deepEqual((await recall(message)).entities, [{ type: "company", id, label: "Kingdom Touch" }], message);
  }
  assert.deepEqual((await recall("how many users are there")).entities, []);
});

it("a company that was deleted or renamed is not offered from memory", async () => {
  const id = await addCompany("Acme");
  await memory.learn({ userId, message: "find acme", steps: [found(id, "Acme", "Acme")] });
  await Company.collection.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: { title: "Zenith" } });
  assert.deepEqual((await recall("delete Acme")).entities, [], "renamed");
  await Company.collection.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: { title: "Acme", isDeleted: true } });
  assert.deepEqual((await recall("delete Acme")).entities, [], "deleted");
});

it("two companies with one name are both offered, whichever was remembered", async () => {
  const first = await addCompany("Acme");
  await memory.learn({ userId, message: "find acme", steps: [found(first, "Acme", "Acme")] });
  const second = await addCompany("Acme");
  assert.deepEqual((await recall("delete Acme")).entities.map((row) => row.id).sort(), [first, second].sort());
});

it("a nickname that came to mean two companies is nobody's nickname", async () => {
  const id = await addCompany("Kingdom Touch");
  await memory.learn({ userId, message: "find kingdom", steps: [found(id, "Kingdom Touch", "kingdom")] });
  await addCompany("Kingdom Foods");
  assert.deepEqual((await recall("delete kingdom")).entities, []);
});

it("a company the caller may no longer see is not offered", async () => {
  const id = await addCompany("Private Ltd");
  const other = String(new mongoose.Types.ObjectId());
  await memory.learn({ userId: other, message: "find it", steps: [found(id, "Private Ltd", "Private Ltd")] });
  const seen = await recall("delete Private Ltd", { userId: other, actor: actorOf({ _id: other, role: "employee" }) });
  assert.deepEqual(seen.entities, []);
});

it("memory is one person's, to see and to delete", async () => {
  const kept = await memory.remember({ userId, text: "Answer in Arabic" });
  assert.deepEqual((await recall("hello")).facts, ["Answer in Arabic"]);
  assert.deepEqual((await recall("hello", { userId: "somebody-else" })).facts, []);
  await assert.rejects(memory.forget({ userId: "somebody-else", id: String(kept._id) }), /not found/i);
  await memory.forget({ userId, id: String(kept._id) });
  assert.deepEqual(await memory.list({ userId }), []);
});

it("the same thing said twice is one memory, and a secret is none", async () => {
  await Promise.all([1, 2, 3].map(() => memory.remember({ userId, text: "Answer  in Arabic" }).catch(() => {})));
  await memory.remember({ userId, text: "answer in arabic" });
  assert.equal((await memory.list({ userId })).length, 1);
  await assert.rejects(memory.remember({ userId, text: "my password is hunter2" }), /never kept/);
});

it("a way of doing something is learned, and only a shorter one replaces it", async () => {
  const id = await addCompany("BM");
  const long = [found(id, "BM", "BM"), step("get_company", {}), step("update_company", { company: { id, title: "BM" } })];
  const learn = (steps) =>
    memory.learn({ userId, message: "change the description of BM to: trading", steps, answered: true });
  const names = { toolNames: ["find_company_by_name", "get_company", "update_company"] };
  const asked = "please change the description of BM to: food";

  await learn(long);
  assert.equal((await recall(asked, names)).skills[0].tools.length, 3);
  await learn([long[2]]);
  await learn(long);
  const [skill] = (await recall(asked, names)).skills;
  assert.deepEqual(skill.tools, ["update_company"]);
  assert.doesNotMatch(JSON.stringify(await memory.list({ userId, kind: "skill" })), /trading|BM/, "none of what it was about");
});

it("a turn still waiting for a yes teaches nothing about how", async () => {
  await memory.learn({ userId, message: "delete the old company", steps: [step("find_company_by_name", {})], answered: false });
  assert.deepEqual(await memory.list({ userId, kind: "skill" }), []);
});

it("memory that is slow is done without", async () => {
  await memory.remember({ userId, text: "Answer in Arabic" });
  const slow = await recall("hello", { budgetMs: 0 });
  assert.deepEqual([slow.facts, slow.entities, slow.skills].flat(), []);
});
