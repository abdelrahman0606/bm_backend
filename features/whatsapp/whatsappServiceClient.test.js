const test = require("node:test");
const assert = require("node:assert/strict");

const { createWhatsappServiceClient, WhatsappServiceError } = require("./whatsappServiceClient");

/**
 * What crosses to the WhatsApp service, and what its failures turn into.
 *
 * The distinction that matters is between "it did not go" and "it may have
 * gone": reporting the second as the first is how somebody gets the same
 * message twice.
 */

const clientWith = (request) =>
  createWhatsappServiceClient({
    authorization: "Bearer caller",
    baseUrl: "http://service/api/v1",
    http: { request },
  });

const failWith = (error) => clientWith(async () => { throw error; });
const answered = (status, data) => Object.assign(new Error("x"), { response: { status, data } });

const caught = async (promise) => {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof WhatsappServiceError, String(error));
    return error;
  }
  return assert.fail("it should have thrown");
};

const MESSAGE = { sessionId: "s1", chatId: "201@c.us", text: "hi" };

test("a send goes out as the caller, once, and follows no redirect", async () => {
  const calls = [];
  const client = clientWith(async (options) => {
    calls.push(options);
    return { data: { messages: [{ messageId: "m1" }] } };
  });

  assert.deepEqual(await client.sendText(MESSAGE), { messageId: "m1" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://service/api/v1/whatsapp/messages");
  assert.equal(calls[0].headers.Authorization, "Bearer caller");
  assert.equal(calls[0].maxRedirects, 0);
  assert.deepEqual(calls[0].data, MESSAGE);
});

test("a send that timed out is reported as uncertain, not as failed", async () => {
  const timeout = Object.assign(new Error("timeout"), { code: "ECONNABORTED" });
  assert.equal((await caught(failWith(timeout).sendText(MESSAGE))).uncertain, true);
  assert.equal((await caught(failWith(answered(500, {})).sendText(MESSAGE))).uncertain, true);
});

test("a send that never arrived, or was refused, is certain", async () => {
  const refused = Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
  assert.equal((await caught(failWith(refused).sendText(MESSAGE))).uncertain, false);

  const error = await caught(
    failWith(answered(404, { code: "NOT_ON_WHATSAPP", message: "201 is not on WhatsApp" })).sendText(MESSAGE),
  );
  assert.equal(error.uncertain, false);
  assert.equal(error.code, "NOT_ON_WHATSAPP");
  assert.equal(error.message, "201 is not on WhatsApp");
});

test("a message the service knows it did not send is a failure, not a doubt", async () => {
  const body = { code: "NOT_SENT", message: "WhatsApp could not send the message." };
  const error = await caught(failWith(answered(502, body)).sendText(MESSAGE));
  assert.equal(error.uncertain, false);
  assert.equal(error.code, "NOT_SENT");
  // The same status from a proxy in between says nothing about the message.
  assert.equal((await caught(failWith(answered(502, "Bad gateway")).sendText(MESSAGE))).uncertain, true);
});

test("a lookup that timed out leaves nothing in doubt", async () => {
  const timeout = Object.assign(new Error("timeout"), { code: "ECONNABORTED" });
  const error = await caught(failWith(timeout).findRecipients({ sessionId: "s1", query: "a" }));
  assert.equal(error.uncertain, false);
});

test("nothing is sent without a caller", async () => {
  const client = createWhatsappServiceClient({
    baseUrl: "http://service",
    http: { request: async () => assert.fail("no request should be made") },
  });
  assert.equal((await caught(client.sendText(MESSAGE))).code, "NO_TOKEN");
});

test("the token is never part of an error", async () => {
  const error = await caught(failWith(answered(500, { message: "Failed" })).sendText(MESSAGE));
  assert.doesNotMatch(JSON.stringify(error) + error.message + error.stack, /Bearer caller/);
});
