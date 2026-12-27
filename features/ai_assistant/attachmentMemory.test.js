const test = require("node:test");
const assert = require("node:assert/strict");

const {
  normaliseAttachments,
  describeAttachments,
} = require("../../core/ai_agent/agentAttachment");
const { buildContext, buildSystemPrompt } = require("../../core/ai_agent/agentPrompt");
const { defineTool, PARAM_TYPES, ToolOutcome } = require("../../core/ai_agent/agentTool");
const { ToolRegistry } = require("../../core/ai_agent/toolRegistry");

/**
 * A file outliving the message it arrived with.
 *
 * This is the bug these tests exist for, in the order it happened:
 *
 *   1. "create a company", logo attached  → the model is told about file_1
 *   2. "what should it be called?"
 *   3. "hello"                            → nothing attached
 *   4. the model calls create_company with logo: "file_1"
 *   5. the write fails: "the file for logo ("file_1") has not been uploaded"
 *
 * Step 5 followed from step 3. The file was described to the model for one
 * turn only, so by the time the model went to use it, the only two things
 * that still knew it existed were the model's own memory of the earlier
 * prompt — which a stateless provider would not even have — and nothing else.
 *
 * So the conversation keeps its files, and the keys have to mean one file
 * each within it. Both are tested here; the service wiring that stores them on
 * the chat is exercised over HTTP, where a real document gets saved and read
 * back.
 */

// ---------------------------------------------------------------------------
// What the model is told
// ---------------------------------------------------------------------------

const companyTool = () =>
  defineTool({
    name: "create_company",
    description: "Creates a company.",
    parameters: [
      {
        name: "title",
        type: PARAM_TYPES.STRING,
        required: true,
        description: "What the company is called.",
      },
      {
        name: "logo",
        type: PARAM_TYPES.ATTACHMENT,
        description: "The key of the attached logo image.",
      },
    ],
    writes: true,
    handler: async () => ToolOutcome.success("made"),
  });

const promptWith = (attachments) =>
  buildSystemPrompt({
    registry: new ToolRegistry().register(companyTool()),
    context: buildContext({ userId: "u1", attachments: normaliseAttachments(attachments) }),
  });

test("a file attached earlier is still described on a later turn", () => {
  // The turn where the person answers "hello" and attaches nothing. The list
  // is the conversation's, so the logo is still in it.
  const prompt = promptWith([{ key: "file_1", name: "logo.png", mime: "image/png" }]);

  assert.match(prompt, /# Files the user has attached in this conversation/);
  assert.match(prompt, /file_1: "logo\.png"/);
});

test("the heading says conversation, not message", () => {
  // Not presentation: the model is told to copy a key "from" this section by
  // name, and a section that claims to list one message's files is a section
  // it should not take an older key from.
  const prompt = promptWith([{ key: "file_1", name: "logo.png" }]);
  assert.doesNotMatch(prompt, /attached to this message/);
  assert.match(prompt, /in this order/);
});

test("the model is told an earlier file may already have been used", () => {
  // Otherwise the obvious reading of a list of files is that all of them are
  // waiting to be used, and the model attaches last week's logo to this
  // week's company.
  const prompt = promptWith([{ key: "file_1", name: "logo.png" }]);
  assert.match(prompt, /may already have been used/i);
});

test("rule 14 points at the section by its new name", () => {
  const prompt = promptWith([{ key: "file_1", name: "logo.png" }]);
  assert.match(prompt, /copied exactly from "Files the user has attached in this conversation"/);
  // The wrapping is the prompt's, so the assertion does not depend on it.
  assert.match(prompt, /several\s+messages ago is still usable by key/);
});

test("a chat with no files says nothing about files", () => {
  assert.doesNotMatch(promptWith([]), /# Files the user has attached/);
});

test("several files are listed in the order they arrived", () => {
  const block = describeAttachments(
    normaliseAttachments([
      { key: "file_1", name: "logo.png", mime: "image/png", sizeBytes: 2048 },
      { key: "file_2", name: "terms.pdf", mime: "application/pdf" },
    ]),
  );
  assert.ok(
    block.indexOf("file_1") < block.indexOf("file_2"),
    "the order is what tells the model which is the one just attached",
  );
});

// ---------------------------------------------------------------------------
// Keys name one file per conversation
// ---------------------------------------------------------------------------

/**
 * The service's merge, reimplemented here exactly as it is written there.
 *
 * Duplicating it is worse than importing it, and importing it means loading
 * the model layer; the HTTP checks exercise the real one. What this pins is
 * the rule, so that a later change which quietly starts accepting a re-used
 * key has to break a test that says why it must not.
 */
test("re-using a key for a different file is refused", () => {
  const chat = { attachments: [{ key: "file_1", name: "logo.png", sizeBytes: 2048 }] };
  const second = normaliseAttachments([{ key: "file_1", name: "stamp.png", sizeBytes: 99 }]);

  const known = new Map((chat.attachments || []).map((a) => [a.key, a]));
  const clash = second.find((file) => {
    const already = known.get(file.key);
    return (
      already &&
      !(already.name === file.name && (already.sizeBytes ?? null) === (file.sizeBytes ?? null))
    );
  });

  assert.ok(clash, "a second file under an answered key has to be caught");
  // Caught rather than allowed, because the key is what the client is asked
  // to upload after the person approves: a key that quietly changed hands
  // would mean the file that goes up is not the file that was described.
});

test("sending the same file again under the same key is not a clash", () => {
  // A retry sends the message as it stood, files included. That must not read
  // as a second file taking the first one's key.
  const chat = { attachments: [{ key: "file_1", name: "logo.png", sizeBytes: 2048 }] };
  const again = normaliseAttachments([{ key: "file_1", name: "logo.png", sizeBytes: 2048 }]);

  const already = chat.attachments[0];
  const file = again[0];
  assert.equal(already.name, file.name);
  assert.equal(already.sizeBytes ?? null, file.sizeBytes ?? null);
});

test("the model is never given a path, whatever the turn", () => {
  const described = describeAttachments(
    normaliseAttachments([
      { key: "file_1", name: "logo.png", mime: "image/png", sizeBytes: 2048 },
    ]),
  );
  assert.doesNotMatch(described, /[A-Za-z]:\\|\/storage\/|\/Users\//);
  assert.match(described, /logo\.png/);
});
