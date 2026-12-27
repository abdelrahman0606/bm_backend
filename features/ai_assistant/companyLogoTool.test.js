const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

/**
 * Asking to see a company's logo.
 *
 * Before this there was no way to: the logo was left out of every tool
 * result, deliberately, because a file record is replicas and a checksum and
 * forty lines of JSON that a model can do nothing with. So "show me Acme's
 * logo" could only be answered with words about a picture nobody could see.
 *
 * What makes it work is that a tool result has three audiences, not two —
 * `data` for the model, `summary` for the transcript, and `show` for the
 * client. The picture goes down the third, and the model is told only that
 * there is one.
 */

const resolvePath = (id) => Module._resolveFilename(id, module);
const define = (id, exports) => {
  const path = resolvePath(id);
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
};

const LOGO = {
  id: "9ac2f898-ca77-4871-9898-255c37e9885f",
  fileName: "b_a_k.png",
  mimeType: "image/png",
  size: 0,
  sha256: "",
  replicas: [{ sourceType: "cloud", path: "/files-v2?fileId=BQAC", isAvailable: true }],
  createdAt: "2026-08-05T23:03:53.111880",
};

const COMPANIES = {
  "c-logo": { id: "c-logo", title: "Business Achievement Kingdom", logo: LOGO },
  "c-bare": { id: "c-bare", title: "No Logo Co", logo: null },
  "c-empty": { id: "c-empty", title: "Emptied Logo Co", logo: {} },
};

// Resolved from this file, which is a directory above the tools that use
// it; both spellings land on the same absolute path, which is the key the
// cache is keyed by.
define("../companies/companyService", {
  getCompanyById: async (id) => {
    const company = COMPANIES[id];
    if (!company) {
      const error = new Error("Company not found");
      error.statusCode = 404;
      throw error;
    }
    return company;
  },
  getCompanies: async ({ search }) => {
    const rows = Object.values(COMPANIES).filter((c) =>
      String(c.title).toLowerCase().includes(String(search || "").toLowerCase()),
    );
    return { companies: rows, pagination: { total: rows.length } };
  },
  softDeleteCompanies: async () => ({ deleted: [], skipped: [], requested: 0 }),
});

const { buildCompanyTools } = require("./tools/companyTools");
const { Actor } = require("../../core/access/permissionEngine");
const { ToolCall } = require("../../core/ai_agent/agentTool");

const master = new Actor({ id: "u1", role: "master", permissions: [] });
const toolNamed = (name) =>
  buildCompanyTools({ userId: "u1", actor: master }).find((t) => t.name === name);

const run = (name, args) => toolNamed(name).handler(new ToolCall(name, args));

// ---------------------------------------------------------------------------
// The picture reaches the screen; the record does not reach the model
// ---------------------------------------------------------------------------

test("the client is given the record, and the model is not", async () => {
  const outcome = await run("get_company_logo", { id: "c-logo" });

  assert.equal(outcome.ok, true);
  // The client's channel carries the record as it stands, so it can fetch the
  // image exactly the way the rest of the app does.
  assert.equal(outcome.show.files[0].id, LOGO.id);
  assert.equal(outcome.show.files[0].replicas[0].path, LOGO.replicas[0].path);

  // The model's channel carries the facts and nothing it cannot use.
  const seen = JSON.stringify(outcome.toJSON());
  assert.match(seen, /b_a_k\.png/, "it is told what the file is called");
  assert.doesNotMatch(seen, /replicas/, "and not what it is made of");
  assert.doesNotMatch(seen, /sha256/);
  assert.doesNotMatch(seen, /files-v2/, "nor where it is stored");
});

test("the model is told not to describe a picture it cannot see", async () => {
  const outcome = await run("get_company_logo", { id: "c-logo" });
  assert.match(JSON.stringify(outcome.data), /Do not describe it/i);
});

test("the file says which company it belongs to", async () => {
  // So a chat that showed two logos does not leave the person guessing which
  // is which.
  const outcome = await run("get_company_logo", { id: "c-logo" });
  assert.deepEqual(outcome.show.files[0].shownFor, {
    type: "company",
    id: "c-logo",
    title: "Business Achievement Kingdom",
  });
});

// ---------------------------------------------------------------------------
// A name is enough
// ---------------------------------------------------------------------------

test("a name works as well as an id, and costs no extra round trip", async () => {
  // "show me Acme's logo" is one request. Making the model look the name up
  // first would answer it in two questions to a model instead of one.
  const outcome = await run("get_company_logo", { name: "Business Achievement" });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.show.files[0].fileName, "b_a_k.png");
});

test("neither an id nor a name is a failure that says what to send", async () => {
  const outcome = await run("get_company_logo", {});
  assert.equal(outcome.ok, false);
  assert.match(outcome.error, /id or its name/);
});

test("a name nobody has is an answer, not a breakage", async () => {
  const outcome = await run("get_company_logo", { name: "Nothing Like This" });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.data.found, false);
  assert.match(outcome.data.hint, /Offer to list/);
  assert.equal(outcome.show, null, "nothing to put on the screen");
});

test("several near matches are a question, not a guess", async () => {
  // Acting on the wrong company is the cost of guessing here.
  const outcome = await run("get_company_logo", { name: "Logo" });
  assert.equal(outcome.ok, true);
  assert.match(outcome.data.hint, /Ask the user which one/);
  assert.equal(outcome.show, null);
});

// ---------------------------------------------------------------------------
// No logo is a different answer from no company
// ---------------------------------------------------------------------------

test("a company with no logo says so, and offers to set one", async () => {
  const outcome = await run("get_company_logo", { id: "c-bare" });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.data.has_logo, false);
  assert.match(outcome.data.hint, /offer to set one/i);
  assert.equal(outcome.show, null);
});

test("a logo that was removed is no logo, not an empty picture", async () => {
  // `{}` is what a removed logo leaves behind. Shown as a file, it would be a
  // broken image in the chat.
  const outcome = await run("get_company_logo", { id: "c-empty" });
  assert.equal(outcome.data.has_logo, false);
  assert.equal(outcome.show, null);
});

// ---------------------------------------------------------------------------
// Knowing whether there is one, without carrying it
// ---------------------------------------------------------------------------

test("every company the model is shown says whether it has a logo", async () => {
  // Without this the model cannot answer "does Acme have a logo?" at all, and
  // would either guess or call the logo tool to find out.
  const listed = await run("list_companies", {});
  const rows = listed.data.companies;
  assert.equal(rows.find((r) => r.id === "c-logo").has_logo, true);
  assert.equal(rows.find((r) => r.id === "c-bare").has_logo, false);

  // And still no record anywhere in what the model reads.
  assert.doesNotMatch(JSON.stringify(listed.toJSON()), /replicas|sha256/);
});
