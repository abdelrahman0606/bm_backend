const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

/**
 * The whole feature against a real MongoDB, because what matters most here -
 * that a task is never run twice - is the database's doing.
 *
 *   SCHEDULER_TEST_MONGO_URI=mongodb://127.0.0.1:27017/scheduler_test \
 *     node --test features/scheduled_tasks/scheduledTasks.db.test.js
 *
 * Only a loopback address is taken: this empties the collections it uses.
 */
const uri = process.env.SCHEDULER_TEST_MONGO_URI || "";
const usable = /^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/\w*test\w*$/.test(uri);
const it = (name, fn) => test(name, { skip: usable ? false : "set SCHEDULER_TEST_MONGO_URI to a local *test* database" }, fn);

process.env.JWT_SECRET = "scheduler-test-secret";
process.env.SCHEDULER_GROUP = "test";
delete process.env.SCHEDULER_DISABLED;

const mongoose = require("mongoose");
const express = require("express");
const jwt = require("jsonwebtoken");
const User = require("../users/userModel");
const Company = require("../companies/companyModel");
const Notification = require("../notifications/notificationModel");
const ScheduledTask = require("./scheduledTaskModel");
const service = require("./scheduledTaskService");
const store = require("./scheduledTaskStore");
const runner = require("./scheduledTaskRunner");
const { TaskScheduler } = require("../../core/scheduler/taskScheduler");
const { STATUS, OUTCOME } = require("./scheduledTaskConstants");
const { setEventDispatcher } = require("../../core/events/eventDispatcher");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (check, what, ms = 6000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await sleep(40);
  }
  throw new Error(`Timed out waiting for ${what}`);
};

let api;
let base;
let calls = [];
let answerWith = () => [200, { message: "ok" }];
let events = [];
let ahmed;
let mona;
const token = (user) => `Bearer ${jwt.sign({ id: String(user._id) }, process.env.JWT_SECRET)}`;
const request = async (user, method, path = "", body) => {
  const response = await fetch(`${base}/api/v1/scheduled-tasks${path}`, {
    method, headers: { "Content-Type": "application/json", ...(user ? { Authorization: token(user) } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() };
};
const ping = (extra = {}) => ({ delaySeconds: 1, action: { type: "api_call", method: "POST", path: "/ping", body: { n: 1 } }, ...extra });
const makeUser = (name, extra = {}) =>
  User.collection.insertOne({ fullName: name, email: `${name}@example.test`, role: "employee", permissions: [], status: "active", ...extra })
    .then(({ insertedId }) => User.findById(insertedId));

test.before(async () => {
  if (!usable) return;
  await mongoose.connect(uri);
  await ScheduledTask.init();
  const app = express();
  app.use(express.json());
  app.all("/api/v1/ping", (req, res) => {
    calls.push({ method: req.method, body: req.body, userId: jwt.verify(req.headers.authorization.split(" ")[1], process.env.JWT_SECRET).id });
    const [status, body] = answerWith();
    res.status(status).json(body);
  });
  app.use("/api/v1/scheduled-tasks", require("./scheduledTaskRoute"));
  app.use(require("../../middlewares/errorMiddleware"));
  api = http.createServer(app);
  await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
  process.env.PORT = String(api.address().port);
  base = `http://127.0.0.1:${process.env.PORT}`;
  setEventDispatcher({ sendToUser: (userId, type, payload) => events.push({ userId, type, payload }), sendToRoom: () => null });
});

test.beforeEach(async () => {
  if (!usable) return;
  await service.stop();
  await Promise.all([ScheduledTask, User, Company, Notification].map((model) => model.collection.deleteMany({})));
  calls = []; events = []; answerWith = () => [200, { message: "ok" }];
  ahmed = await makeUser("ahmed");
  mona = await makeUser("mona");
});

test.after(async () => {
  if (!usable) return;
  await service.stop();
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  await new Promise((resolve) => api.close(resolve));
});

it("made over HTTP, it runs at its time, as the person who made it", async () => {
  await service.start();
  const made = await request(ahmed, "POST", "", ping({ title: "Ping it" }));
  assert.equal(made.status, 201);
  assert.equal(calls.length, 0, "not before its time");
  await until(() => calls.length, "the call");
  const late = Date.now() - new Date(made.body.data.firstRunAt).getTime();
  assert.ok(late >= 0 && late < 700, `ran ${late}ms after its time`);
  assert.equal(calls[0].userId, String(ahmed._id));
  const task = await until(async () => (await ScheduledTask.findOne({ status: STATUS.COMPLETED })), "completion");
  assert.equal(task.runCount, 1);
  assert.equal(task.history.length, 1);
  assert.ok(events.some((e) => e.type === "scheduled_task" && e.userId === String(ahmed._id)));
  assert.doesNotMatch(JSON.stringify(await ScheduledTask.collection.find().toArray()), /Bearer|eyJ/, "no token is stored");
});

it("a task made later but due sooner runs first", async () => {
  await service.start();
  await request(ahmed, "POST", "", ping({ delaySeconds: 3, action: { type: "api_call", method: "POST", path: "/ping", body: { n: "late" } } }));
  await request(ahmed, "POST", "", ping({ delaySeconds: 1, action: { type: "api_call", method: "POST", path: "/ping", body: { n: "soon" } } }));
  await until(() => calls.length === 2, "both");
  assert.deepEqual(calls.map((c) => c.body.n), ["soon", "late"]);
});

it("three servers on one queue run each task once", async () => {
  const at = new Date(Date.now() + 300);
  await ScheduledTask.insertMany(Array.from({ length: 40 }, (_, n) => ({
    userId: ahmed._id, title: `t${n}`, group: "test", timeZone: "UTC", firstRunAt: at, nextRunAt: at,
    action: { type: "api_call", name: "POST /ping", operation: "create", payload: { service: "bm", method: "POST", path: "/ping", query: {}, body: { n } } },
  })));
  const servers = [1, 2, 3].map(() => new TaskScheduler({
    store: { claimNext: store.claimNext, nextWakeAt: store.nextWakeAt, recover: runner.recover }, run: runner.runTask,
  }));
  await Promise.all(servers.map((server) => server.start()));
  await until(async () => (await ScheduledTask.countDocuments({ status: STATUS.COMPLETED })) === 40, "all of them", 15000);
  await Promise.all(servers.map((server) => server.stop()));
  assert.equal(calls.length, 40);
  assert.equal(new Set(calls.map((c) => c.body.n)).size, 40);
});

it("a restart loses nothing: what waited while it was down still runs", async () => {
  await request(ahmed, "POST", "", ping());
  await sleep(1200);
  assert.equal(calls.length, 0);
  await service.start();
  await until(() => calls.length === 1, "the overdue task");
});

it("too late to be worth doing is missed, and said so", async () => {
  const made = await request(ahmed, "POST", "", ping());
  await ScheduledTask.updateOne({ _id: made.body.data._id }, { nextRunAt: new Date(Date.now() - 2 * 3600 * 1000) });
  await service.start();
  await until(() => ScheduledTask.findOne({ status: STATUS.MISSED }), "missed");
  assert.equal(calls.length, 0);
});

it("cut off by a crash, it is not run again and is reported as unknown", async () => {
  await request(ahmed, "POST", "", ping());
  await sleep(1100);
  const claimed = await store.claimNext(new Date());
  assert.ok(claimed);
  await ScheduledTask.updateOne({ _id: claimed._id }, { lockedUntil: new Date(Date.now() - 1000) });
  await service.start();
  const task = await until(() => ScheduledTask.findOne({ status: STATUS.UNCERTAIN }), "uncertain");
  assert.equal(calls.length, 0);
  // The server that lost it comes back and tries to close it.
  assert.equal(await store.finish(claimed, { set: { status: STATUS.COMPLETED }, run: { at: new Date(), outcome: OUTCOME.OK } }), null);
  assert.equal((await ScheduledTask.findById(task._id)).status, STATUS.UNCERTAIN);
});

it("turned away, it is tried again; broken part way, it is not", async () => {
  await service.start();
  answerWith = () => [503, { message: "busy" }];
  await request(ahmed, "POST", "", ping());
  const waiting = await until(() => ScheduledTask.findOne({ attempt: 1 }), "a retry");
  assert.equal(waiting.status, STATUS.SCHEDULED);
  answerWith = () => [500, { message: "boom" }];
  await request(mona, "POST", "", ping());
  await until(() => ScheduledTask.findOne({ userId: mona._id, status: STATUS.UNCERTAIN }), "uncertain");
  assert.equal(calls.length, 2);
});

it("somebody who has been blocked stops sending", async () => {
  await service.start();
  await request(ahmed, "POST", "", ping({ repeat: { unit: "day" } }));
  await User.updateOne({ _id: ahmed._id }, { status: "blocked" });
  const task = await until(() => ScheduledTask.findOne({ status: STATUS.FAILED }), "failure");
  assert.equal(calls.length, 0);
  assert.equal(task.nextRunAt, null, "and the repeat ends with it");
});

it("a repeat is set to its next run", async () => {
  await service.start();
  const made = await request(ahmed, "POST", "", ping({ repeat: { unit: "hour", interval: 2 } }));
  const task = await until(() => ScheduledTask.findOne({ runCount: 1 }), "first run");
  assert.equal(task.status, STATUS.SCHEDULED);
  assert.equal(task.nextRunAt - new Date(made.body.data.firstRunAt), 2 * 3600 * 1000);
});

it("nobody can see or touch somebody else's, or get in without signing in", async () => {
  const id = (await request(ahmed, "POST", "", ping({ delaySeconds: 600 }))).body.data._id;
  for (const [method, path] of [["GET", ""], ["DELETE", ""], ["PATCH", ""], ["POST", "/pause"], ["POST", "/resume"], ["POST", "/run"]]) {
    const answer = await request(mona, method, `/${id}${path}`, method === "PATCH" ? { title: "mine" } : undefined);
    assert.equal(answer.status, 404, `${method} ${path}`);
  }
  assert.equal((await request(mona, "GET")).body.data.tasks.length, 0);
  assert.equal((await request(null, "GET")).status, 401);
  // A userId in the body changes nothing.
  const forged = await request(mona, "POST", "", ping({ delaySeconds: 600, userId: String(ahmed._id) }));
  assert.equal(forged.body.data.userId, String(mona._id));
});

it("cancel, pause, resume, move and run now", async () => {
  await service.start();
  const id = (await request(ahmed, "POST", "", ping({ delaySeconds: 600 }))).body.data._id;
  assert.equal((await request(ahmed, "POST", `/${id}/pause`)).body.data.status, STATUS.PAUSED);
  assert.equal((await request(ahmed, "POST", `/${id}/run`)).status, 409, "paused is paused");
  assert.equal((await request(ahmed, "POST", `/${id}/resume`)).body.data.status, STATUS.SCHEDULED);
  const moved = await request(ahmed, "PATCH", `/${id}`, { delaySeconds: 1200, title: "Later" });
  assert.equal(moved.body.data.title, "Later");
  assert.equal(calls.length, 0);
  await request(ahmed, "POST", `/${id}/run`);
  await until(() => calls.length === 1, "run now");
  await until(() => ScheduledTask.findOne({ status: STATUS.COMPLETED }), "completion");
  assert.equal((await request(ahmed, "DELETE", `/${id}`)).status, 409, "what is done cannot be cancelled");

  const other = (await request(ahmed, "POST", "", ping())).body.data._id;
  assert.equal((await request(ahmed, "DELETE", `/${other}`)).body.data.status, STATUS.CANCELLED);
  await sleep(1300);
  assert.equal(calls.length, 1);
});

it("a request that makes no sense is refused in words", async () => {
  const bad = [
    [{}, 400], [ping({ delaySeconds: 0 }), 400], [ping({ delaySeconds: undefined }), 400], [ping({ delaySeconds: undefined, runAt: "2020-01-01T10:00" }), 400],
    [ping({ repeat: { unit: "minute", interval: 1 } }), 400], [ping({ action: { type: "shell", command: "x" } }), 400],
    [ping({ action: { type: "api_call", method: "GET", path: "http://evil.test" } }), 400],
    [ping({ action: { type: "agent_tool", tool: "list_companies", arguments: {} } }), 400],
    [ping({ action: { type: "agent_tool", tool: "schedule_task", arguments: {} } }), 400],
    [ping({ maxAttempts: 99 }), 400],
  ];
  for (const [body, status] of bad) assert.equal((await request(ahmed, "POST", "", body)).status, status, JSON.stringify(body));
  assert.equal(await ScheduledTask.countDocuments(), 0);
});

it("servers in another group leave it alone", async () => {
  await request(ahmed, "POST", "", ping());
  process.env.SCHEDULER_GROUP = "elsewhere";
  try {
    await sleep(1100);
    assert.equal(await store.claimNext(new Date()), null);
  } finally {
    process.env.SCHEDULER_GROUP = "test";
  }
  assert.ok(await store.claimNext(new Date()));
});

it("a reminder reaches the person, once", async () => {
  // Several, so the one meant has to be carried to the run and not guessed.
  await Company.collection.insertOne({ title: "Other", createdBy: ahmed._id, isDeleted: false });
  const company = await Company.collection.insertOne({ title: "BM", createdBy: ahmed._id, isDeleted: false });
  await service.start();
  const made = await request(ahmed, "POST", "", {
    delaySeconds: 1, companyId: String(company.insertedId),
    action: { type: "agent_tool", tool: "remind_me", arguments: { message: "Call Mona" } },
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  await until(() => ScheduledTask.findOne({ status: STATUS.COMPLETED }), "completion");
  const row = await ScheduledTask.findOne().lean();
  assert.equal(row.lastOutcome, OUTCOME.OK, row.lastSummary);
  await sleep(200);
  const told = await Notification.find({ userId: ahmed._id }).lean();
  assert.equal(String(told[0]?.companyId), String(company.insertedId));
  assert.deepEqual(told.map((n) => n.body), ["Call Mona"], "the reminder, and no second one saying it was sent");
});
