const assert = require("node:assert/strict");
const test = require("node:test");
const express = require("express");

const engine = require("../../core/access/permissionEngine");
const globalError = require("../../middlewares/errorMiddleware");
const accountRoute = require("./aiAccountRoute");

const listen = (app, t) =>
  new Promise((resolve) => {
    const server = app.listen(0, () => resolve(`http://127.0.0.1:${server.address().port}`));
    t.after(() => server.close());
  });

test("the assistant's account", async (t) => {
  // The AI server's side, which says what it was sent.
  let seen = [];
  let answer = { status: 200, body: { success: true, data: { signedIn: true, account: { email: "a@example.com" } } } };
  const other = express();
  other.use(express.json());
  other.use((req, res) => {
    seen.push({ method: req.method, path: req.path, key: req.headers["x-service-key"], body: req.body });
    res.status(answer.status).json(answer.body);
  });
  process.env.AI_PROVIDER = "bm_ai";
  process.env.AI_SERVICE_KEY = "k";
  process.env.AI_SERVICE_BASE_URL = `${await listen(other, t)}/api/v1/`;

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.userId = "u1";
    req.actor = new engine.Actor({ id: "u1", role: req.headers["x-role"], permissions: [] });
    next();
  });
  app.use("/ai/account", accountRoute);
  app.use(globalError);
  const url = await listen(app, t);
  const call = async (method, role, body) => {
    const response = await fetch(`${url}/ai/account`, {
      method,
      headers: { "Content-Type": "application/json", "x-role": role },
      body: body && JSON.stringify(body),
    });
    return { text: await response.text(), code: response.status };
  };
  const cookies = [{ name: "n", value: "secret-session", domain: ".chatgpt.com", extra: 1 }];

  await t.test("is for a master and nobody else", async () => {
    for (const role of ["superAdmin", "admin", "manager", "employee", "user"]) {
      assert.equal((await call("GET", role)).code, 403, role);
      assert.equal((await call("PUT", role, { cookies })).code, 403, role);
      assert.equal((await call("DELETE", role)).code, 403, role);
    }
    assert.equal(seen.length, 0, "the AI server was not asked");
  });

  await t.test("passes a master's sign-in on with the key", async () => {
    assert.match((await call("GET", "master")).text, /a@example.com/);
    assert.equal((await call("PUT", "master", { cookies })).code, 200);
    assert.equal((await call("DELETE", "master")).code, 200);
    assert.deepEqual(seen.map((s) => s.method), ["GET", "PUT", "DELETE"]);
    assert.ok(seen.every((s) => s.key === "k" && s.path === "/api/v1/ai/account"));
    assert.deepEqual(seen[1].body, { cookies: [{ name: "n", value: "secret-session", domain: ".chatgpt.com" }] });
  });

  await t.test("never answers 401 for the other server, and repeats no session", async () => {
    for (const [status, expected] of [[401, 502], [403, 502], [404, 502], [500, 502], [422, 422], [503, 503]]) {
      answer = { status, body: { success: false, message: "why" } };
      const result = await call("PUT", "master", { cookies });
      assert.equal(result.code, expected);
      assert.doesNotMatch(result.text, /secret-session/);
    }
    const refused = await call("PUT", "master", { cookies: [{ name: "n", value: { deep: "secret-session" } }] });
    assert.equal(refused.code, 400);
    assert.doesNotMatch(refused.text, /secret-session/);
  });

  await t.test("says which setting is missing", async () => {
    process.env.AI_SERVICE_KEY = "";
    assert.match((await call("GET", "master")).text, /AI_SERVICE_KEY/);
    process.env.AI_PROVIDER = "openai";
    assert.equal((await call("GET", "master")).code, 409);
    process.env.AI_PROVIDER = "bm_ai";
  });
});
