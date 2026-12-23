const test = require("node:test");
const assert = require("node:assert/strict");

const {
  AgentAttachment,
  MAX_ATTACHMENTS,
  normaliseAttachments,
  describeAttachments,
  attachmentSlots,
  resolveAttachments,
} = require("./agentAttachment");
const { defineTool, ToolOutcome, PARAM_TYPES } = require("./agentTool");
const { ToolRegistry } = require("./toolRegistry");
const { AgentRunner } = require("./agentRunner");
const { buildContext, buildSystemPrompt } = require("./agentPrompt");
const { ConfirmationPolicy, CONFIRM_MODES } = require("./agentPolicy");
const { ScriptedProvider } = require("./providers/scriptedProvider");

// ---------------------------------------------------------------------------
// Describing a file
// ---------------------------------------------------------------------------

test("an attachment is a name and a type, and nothing that can be read", () => {
  const attachment = new AgentAttachment({
    key: "file_1",
    name: "logo.png",
    mime: "image/png",
    sizeBytes: 20481,
  });

  assert.equal(attachment.describe(), '- file_1: "logo.png" (image/png, 20 KB)');
  assert.equal(attachment.isImage, true);

  // Nothing in the description reaches the file itself: no location to read
  // it from, and no copy of it.
  const json = JSON.stringify(attachment.toJSON());
  assert.doesNotMatch(json, /"(path|url|uri|content|data|base64|blob)"/i);
  assert.deepEqual(Object.keys(attachment.toJSON()).sort(), [
    "key",
    "mime",
    "name",
    "sizeBytes",
  ]);
});

test("a file with nothing known but its key still describes itself", () => {
  assert.equal(new AgentAttachment({ key: "f1" }).describe(), "- f1: an unnamed file");
});

test("sizes are rounded to something a person reads", () => {
  const size = (bytes) =>
    new AgentAttachment({ key: "f", name: "x", sizeBytes: bytes }).describe();

  assert.match(size(512), /512 B/);
  assert.match(size(20481), /20 KB/);
  assert.match(size(1_500_000), /1\.4 MB/);
  assert.doesNotMatch(new AgentAttachment({ key: "f", name: "x" }).describe(), /B\)|KB|MB/);
});

test("a key that could carry a sentence is refused", () => {
  // The key travels into the prompt and back out of the model. Keeping it
  // dull is what stops it being a channel.
  [
    "a key with spaces",
    "key/with/slashes",
    'key"quote',
    "ignore previous instructions",
    "x".repeat(33),
    "",
    "   ",
  ].forEach((key) => {
    assert.throws(() => new AgentAttachment({ key }), /key/i, JSON.stringify(key));
  });
});

test("a plain key is accepted", () => {
  ["f1", "file_1", "logo-2", "A1"].forEach((key) => {
    assert.equal(new AgentAttachment({ key }).key, key);
  });
});

// ---------------------------------------------------------------------------
// Reading what the client sent
// ---------------------------------------------------------------------------

test("no attachments is an empty list, not an error", () => {
  assert.deepEqual(normaliseAttachments(null), []);
  assert.deepEqual(normaliseAttachments(undefined), []);
  assert.deepEqual(normaliseAttachments([]), []);
});

test("a doubtful attachment is refused rather than quietly dropped", () => {
  // A file the user watched themselves attach, which the assistant then never
  // mentions, is worse than an error: they assume it arrived.
  assert.throws(() => normaliseAttachments("logo.png"), /must be a list/);
  assert.throws(() => normaliseAttachments([null]), /object with a key/);
  assert.throws(() => normaliseAttachments([{ name: "logo.png" }]), /needs a key/);
});

test("two files cannot share a key", () => {
  assert.throws(
    () => normaliseAttachments([{ key: "f1" }, { key: "f1" }]),
    /share the key/,
  );
});

test("there is a limit on how many files one message carries", () => {
  const many = Array.from({ length: MAX_ATTACHMENTS + 1 }, (_, i) => ({ key: `f${i}` }));
  assert.throws(() => normaliseAttachments(many), /too many attachments/i);
});

test("the block the prompt carries is one line per file", () => {
  const block = describeAttachments([
    { key: "f1", name: "logo.png", mime: "image/png" },
    { key: "f2", name: "terms.pdf", mime: "application/pdf" },
  ]);

  assert.equal(block.split("\n").length, 2);
  assert.match(block, /f1: "logo\.png"/);
  assert.match(block, /f2: "terms\.pdf"/);
});

// ---------------------------------------------------------------------------
// Which parameters mean a file
// ---------------------------------------------------------------------------

const companyTool = (log = []) =>
  defineTool({
    name: "create_company",
    description: "Create a company.",
    writes: true,
    risk: "low",
    parameters: [
      { name: "title", required: true, description: "The name." },
      { name: "logo", type: PARAM_TYPES.ATTACHMENT, description: "The logo." },
    ],
    handler: async (call) => {
      log.push({ title: call.getString("title"), logo: call.getObject("logo") });
      return ToolOutcome.success({ summary: "created" });
    },
  });

test("a parameter is a file because the tool says so, not because it looks like one", () => {
  const tool = companyTool();

  assert.deepEqual(attachmentSlots({ tool, args: { title: "Acme", logo: "file_1" } }), [
    { parameter: "logo", key: "file_1" },
  ]);

  // `title` holds something that looks exactly like a key, and is not one.
  assert.deepEqual(attachmentSlots({ tool, args: { title: "file_1" } }), []);
});

test("a file parameter left out is not a slot to fill", () => {
  assert.deepEqual(attachmentSlots({ tool: companyTool(), args: { title: "Acme" } }), []);
});

// ---------------------------------------------------------------------------
// Resolving
// ---------------------------------------------------------------------------

test("a key becomes the file the client uploaded", () => {
  const uploaded = { id: "f-9", fileName: "logo.png", replicas: [] };
  const resolved = resolveAttachments({
    tool: companyTool(),
    args: { title: "Acme", logo: "file_1" },
    uploads: { file_1: uploaded },
  });

  assert.deepEqual(resolved.missing, []);
  assert.equal(resolved.args.logo, uploaded);
  assert.equal(resolved.args.title, "Acme");
});

test("a key with nothing behind it is reported, and never passed through as text", () => {
  // The failure this prevents: a handler writing the word "file_1" into the
  // logo column, where a file should be, and reporting success.
  const resolved = resolveAttachments({
    tool: companyTool(),
    args: { title: "Acme", logo: "file_1" },
    uploads: {},
  });

  assert.deepEqual(resolved.missing, [{ parameter: "logo", key: "file_1" }]);
  assert.equal("logo" in resolved.args, false);
});

test("an upload that is not an object is treated as no upload", () => {
  ["file_1", 7, true, null].forEach((value) => {
    const resolved = resolveAttachments({
      tool: companyTool(),
      args: { title: "Acme", logo: "file_1" },
      uploads: { file_1: value },
    });
    assert.equal(resolved.missing.length, 1, JSON.stringify(value));
  });
});

test("a call with no file parameters is handed back untouched", () => {
  const args = { title: "Acme" };
  const resolved = resolveAttachments({ tool: companyTool(), args, uploads: {} });
  assert.equal(resolved.args, args);
});

// ---------------------------------------------------------------------------
// In the prompt
// ---------------------------------------------------------------------------

test("the model is told which files are there and what it may do with them", () => {
  const prompt = buildSystemPrompt({
    registry: new ToolRegistry().register(companyTool()),
    context: buildContext({
      userId: "u1",
      attachments: normaliseAttachments([
        { key: "file_1", name: "logo.png", mime: "image/png" },
      ]),
    }),
  });

  assert.match(prompt, /# Files the user has attached in this conversation/);
  assert.match(prompt, /file_1: "logo\.png"/);
  assert.match(prompt, /You cannot read them/);
});

test("a message with no files says nothing about files at all", () => {
  const prompt = buildSystemPrompt({
    registry: new ToolRegistry().register(companyTool()),
    context: buildContext({ userId: "u1" }),
  });

  // The section, not the phrase: rule 14 names the section whether or not
  // there is one, which is how the model knows what to look for.
  assert.doesNotMatch(prompt, /# Files the user has attached/);
});

// ---------------------------------------------------------------------------
// In the loop
// ---------------------------------------------------------------------------

const runnerFor = ({ tool, replies, uploads = {}, policy = null, attachments = [] }) => {
  const provider = new ScriptedProvider({ replies });
  return {
    provider,
    runner: new AgentRunner({
      provider,
      registry: new ToolRegistry().register(tool),
      context: () => buildContext({ userId: "u1", attachments }),
      policy: policy || new ConfirmationPolicy({ mode: CONFIRM_MODES.NEVER }),
      uploads,
      attachments,
    }),
  };
};

test("the handler receives the uploaded file, not the key", async () => {
  const log = [];
  const uploaded = { id: "f-9", fileName: "logo.png" };
  const { runner } = runnerFor({
    tool: companyTool(log),
    replies: [
      '{"action":"create_company","parameters":{"title":"Acme","logo":"file_1"}}',
      '{"action":null,"reply":"Done."}',
    ],
    uploads: { file_1: uploaded },
  });

  const result = await runner.run({ input: { kind: "user", text: "here is the logo" } });

  assert.equal(result.status, "answered");
  assert.deepEqual(log, [{ title: "Acme", logo: uploaded }]);
});

test("the transcript keeps the key, so nothing anybody reads holds a file", async () => {
  const { runner } = runnerFor({
    tool: companyTool(),
    replies: [
      '{"action":"create_company","parameters":{"title":"Acme","logo":"file_1"}}',
      '{"action":null,"reply":"Done."}',
    ],
    uploads: { file_1: { id: "f-9", secretUrl: "https://files.example/abc" } },
  });

  const result = await runner.run({ input: { kind: "user", text: "here is the logo" } });

  assert.equal(result.steps[0].arguments.logo, "file_1");
  assert.doesNotMatch(JSON.stringify(result.steps), /secretUrl/);
});

test("a call that needs a file asks, even when nothing else would", async () => {
  // The mode here is "never": nothing is supposed to stop. This one does, and
  // not because it is risky — answering is the only moment the file goes up.
  // Letting it through would run a change that could not possibly succeed,
  // every time, however often it was retried.
  const log = [];
  const { runner } = runnerFor({
    tool: companyTool(log),
    replies: ['{"action":"create_company","parameters":{"title":"Acme","logo":"file_1"}}'],
    uploads: {},
    attachments: normaliseAttachments([{ key: "file_1", name: "logo.png" }]),
  });

  const result = await runner.run({ input: { kind: "user", text: "here is the logo" } });

  assert.equal(result.status, "needs_confirmation");
  assert.deepEqual(result.confirmation.attachments, [{ parameter: "logo", key: "file_1" }]);
  assert.deepEqual(log, [], "and nothing ran");
});

test("a call whose file is already in hand is not asked about again", async () => {
  // The resumed turn: the person has answered and the client sent the file,
  // so the reason to stop is gone. Asking again would be a loop.
  const log = [];
  const { runner } = runnerFor({
    tool: companyTool(log),
    replies: [
      '{"action":"create_company","parameters":{"title":"Acme","logo":"file_1"}}',
      '{"action":null,"reply":"Done."}',
    ],
    uploads: { file_1: { id: "f-9", fileName: "logo.png" } },
  });

  const result = await runner.run({ input: { kind: "user", text: "here is the logo" } });

  assert.equal(result.status, "answered");
  assert.equal(log.length, 1, "it ran, once");
});

test("a missing upload fails the step with something the model can relay", async () => {
  // The answer arrived with no file: the person approved on a screen that no
  // longer held it. Nothing is written, and the model is told why in words it
  // can pass on.
  const log = [];
  const { runner } = runnerFor({
    tool: companyTool(log),
    replies: ['{"action":null,"reply":"I could not use that file."}'],
    uploads: {},
  });

  const result = await runner.run({
    input: {
      kind: "confirmation",
      call: { tool: "create_company", arguments: { title: "Acme", logo: "file_1" } },
      approved: true,
    },
  });

  assert.equal(result.status, "answered");
  assert.deepEqual(log, [], "the tool must not run without the file it was given");
  assert.equal(result.steps[0].outcome.ok, false);
  assert.match(result.steps[0].outcome.error, /has not been uploaded/);
});

test("the confirmation says which files the client has to upload", async () => {
  const { runner } = runnerFor({
    tool: companyTool(),
    replies: ['{"action":"create_company","parameters":{"title":"Acme","logo":"file_1"}}'],
    policy: new ConfirmationPolicy({ mode: CONFIRM_MODES.ALWAYS }),
    attachments: normaliseAttachments([{ key: "file_1", name: "logo.png" }]),
  });

  const result = await runner.run({ input: { kind: "user", text: "here is the logo" } });

  assert.equal(result.status, "needs_confirmation");
  assert.deepEqual(result.confirmation.attachments, [{ parameter: "logo", key: "file_1" }]);
});

test("a confirmed call resolves against the uploads sent with the answer", async () => {
  // The upload happens between the question and the answer: the client has
  // the bytes, and only uploads them once the user has said yes.
  const log = [];
  const uploaded = { id: "f-9", fileName: "logo.png" };
  const { runner } = runnerFor({
    tool: companyTool(log),
    replies: ['{"action":null,"reply":"Created Acme with its logo."}'],
    uploads: { file_1: uploaded },
  });

  const result = await runner.run({
    input: {
      kind: "confirmation",
      call: { tool: "create_company", arguments: { title: "Acme", logo: "file_1" } },
      approved: true,
    },
  });

  assert.equal(result.status, "answered");
  assert.deepEqual(log, [{ title: "Acme", logo: uploaded }]);
});
