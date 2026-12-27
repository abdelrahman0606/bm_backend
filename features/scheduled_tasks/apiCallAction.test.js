const test = require("node:test");
const assert = require("node:assert/strict");

const action = require("./actions/apiCallAction");
const { OUTCOME } = require("./scheduledTaskConstants");

/** Calling an endpoint later: which may be called, and what an answer means. */

process.env.PORT = "7070";
process.env.WHATSAPP_SERVICE_BASE_URL = "http://10.0.0.5:6060/api/v1/";

const identity = { authorization: "Bearer theirs" };
const runWith = async (input, answer) => {
  const { payload } = await action.prepare(input);
  let sent;
  const http = { request: async (config) => { sent = config; if (answer instanceof Error) throw answer; return answer; } };
  return { result: await action.run({ payload, identity, http }), sent };
};
const httpError = (status, message) => Object.assign(new Error("x"), { response: { status, data: { message } } });
const netError = (code) => Object.assign(new Error("x"), { code });

test("it calls the endpoint as the person", async () => {
  const { result, sent } = await runWith(
    { method: "post", path: "/companies", body: { title: "BM" } }, { status: 201, data: { message: "Created" } },
  );
  assert.deepEqual(result, { outcome: OUTCOME.OK, summary: "201: Created" });
  assert.equal(sent.url, "http://127.0.0.1:7070/api/v1/companies");
  assert.equal(sent.headers.Authorization, "Bearer theirs");
  assert.deepEqual(sent.data, { title: "BM" });
  assert.equal(sent.maxRedirects, 0);
});

test("the other service has its own address", async () => {
  const { sent } = await runWith({ service: "whatsapp", method: "POST", path: "/whatsapp/messages" }, { status: 200 });
  assert.equal(sent.url, "http://10.0.0.5:6060/api/v1/whatsapp/messages");
});

test("the task says what kind of thing it does", async () => {
  const kinds = { GET: "read", POST: "create", PUT: "update", PATCH: "update", DELETE: "delete" };
  for (const [method, operation] of Object.entries(kinds)) {
    const prepared = await action.prepare({ method, path: "/companies/6b2b0ae47d5fdee29f747c87" });
    assert.equal(prepared.operation, operation);
    assert.equal(prepared.name, `${method} /companies/6b2b0ae47d5fdee29f747c87`);
  }
});

test("nothing but a plain path to our own services is taken", async () => {
  const paths = [
    "http://evil.test/x", "//evil.test/x", "/../../admin", "/a/../b", "/a/./b", "companies", "/companies?x=1", "/a#b",
    "/%2e%2e/x", "/a\\b", "/a b", "", null, "/auth/login", "/AUTH/login", "/scheduled-tasks", "/scheduled-tasks/1/run",
  ];
  for (const path of paths) await assert.rejects(action.prepare({ method: "GET", path }), { statusCode: 400 }, String(path));
  await assert.rejects(action.prepare({ service: "evil", method: "GET", path: "/a" }), /service must be/);
  await assert.rejects(action.prepare({ service: "constructor", method: "GET", path: "/a" }), /service must be/);
  await assert.rejects(action.prepare({ method: "TRACE", path: "/a" }), /method must be/);
  await assert.rejects(action.prepare({ method: "POST", path: "/a", body: [1] }), /must be an object/);
});

test("a refusal says why, whichever way the route says it", async () => {
  const refused = Object.assign(new Error("x"), { response: { status: 400, data: { errors: [{ path: "title", msg: "is required" }] } } });
  const { result } = await runWith({ method: "POST", path: "/a" }, refused);
  assert.equal(result.summary, "400: title: is required");
});

test("what may be tried again, and what may already have been done", async () => {
  const post = { method: "POST", path: "/a" };
  const get = { method: "GET", path: "/a" };
  const cases = [
    [post, netError("ECONNREFUSED"), OUTCOME.FAILED, true],
    [post, netError("ECONNABORTED"), OUTCOME.UNCERTAIN, false],
    [post, netError("ECONNRESET"), OUTCOME.UNCERTAIN, false],
    [post, httpError(500, "boom"), OUTCOME.UNCERTAIN, undefined],
    [post, httpError(503, "busy"), OUTCOME.FAILED, true],
    [post, httpError(403, "no"), OUTCOME.FAILED, false],
    [get, httpError(500, "boom"), OUTCOME.FAILED, true],
    [get, netError("ECONNABORTED"), OUTCOME.FAILED, true],
  ];
  for (const [input, error, outcome, retryable] of cases) {
    const { result } = await runWith(input, error);
    assert.equal(result.outcome, outcome, `${input.method} ${error.code || error.response.status}`);
    assert.equal(result.retryable, retryable, `${input.method} ${error.code || error.response.status}`);
  }
});
