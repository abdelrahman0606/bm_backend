const test = require("node:test");
const assert = require("node:assert/strict");

const { parse } = require("./agentResponseParser");
const { ToolRegistry } = require("./toolRegistry");
const { AgentRunner } = require("./agentRunner");
const { buildContext, buildSystemPrompt, buildReminder } = require("./agentPrompt");
const { ScriptedProvider } = require("./providers/scriptedProvider");
const { AgentProvider, AgentProviderError } = require("./agentProvider");
const {
  defineTool,
  ToolCall,
  ToolOutcome,
  validateCall,
  confirmationTextOf,
  PARAM_TYPES,
} = require("./agentTool");
const { ROLES, userMessage, assistantMessage, toolMessage } = require("./agentMessage");

// ---------------------------------------------------------------------------
// Parsing: everything here exists because a model did it
// ---------------------------------------------------------------------------

test("a clean envelope is read as a tool call", () => {
  const decision = parse('{"thought":"look","action":"list_companies","parameters":{"limit":5}}');
  assert.equal(decision.isToolCall, true);
  assert.equal(decision.action, "list_companies");
  assert.equal(decision.parameters.limit, 5);
  assert.equal(decision.thought, "look");
});

test("a code fence and prose around the envelope cost nothing", () => {
  const decision = parse('Sure, let me check.\n```json\n{"action":"count_companies"}\n```\nOK?');
  assert.equal(decision.action, "count_companies");
});

test("an answer is read as an answer", () => {
  const decision = parse('{"action":null,"parameters":{},"reply":"There are 4 companies."}');
  assert.equal(decision.isToolCall, false);
  assert.equal(decision.isAnswer, true);
  assert.equal(decision.reply, "There are 4 companies.");
});

test('an action of "none" means the model is answering, not calling a tool', () => {
  const decision = parse('{"action":"none","reply":"Nothing to do."}');
  assert.equal(decision.isToolCall, false);
  assert.equal(decision.reply, "Nothing to do.");
});

test("alternative key names are accepted", () => {
  const decision = parse('{"tool":"get_user","args":{"id":"7"},"reasoning":"need the user"}');
  assert.equal(decision.action, "get_user");
  assert.equal(decision.parameters.id, "7");
  assert.equal(decision.thought, "need the user");
});

test("arguments sent flat beside the action are still found", () => {
  const decision = parse('{"action":"get_company","id":"abc"}');
  assert.equal(decision.parameters.id, "abc");
});

test("an object cut off mid-reply is closed and read", () => {
  const decision = parse('{"thought":"ok","action":"list_users","parameters":{"limit":10}');
  assert.equal(decision.action, "list_users");
  assert.equal(decision.parameters.limit, 10);
});

test("prose with no JSON at all is shown to the person rather than failing", () => {
  const decision = parse("Hello! How can I help?");
  assert.equal(decision.wasJson, false);
  assert.equal(decision.isAnswer, true);
  assert.equal(decision.reply, "Hello! How can I help?");
});

test("a string of JSON holding a brace does not confuse the scanner", () => {
  const decision = parse('{"action":null,"reply":"use {curly} braces"}');
  assert.equal(decision.reply, "use {curly} braces");
});

// ---------------------------------------------------------------------------
// Tools: coercion, validation, confirmation
// ---------------------------------------------------------------------------

test("a quoted number is read as a number", () => {
  const call = new ToolCall("x", { limit: "5", ratio: "1.5", flag: "yes" });
  assert.equal(call.getInt("limit"), 5);
  assert.equal(call.getNumber("ratio"), 1.5);
  assert.equal(call.getBool("flag"), true);
});

test('a parameter filled in with "null" reads as absent', () => {
  const call = new ToolCall("x", { search: "null", other: "   ", real: "acme" });
  assert.equal(call.getString("search"), null);
  assert.equal(call.getString("other"), null);
  assert.equal(call.has("search"), false);
  assert.equal(call.getString("real"), "acme");
});

test("a limit is clamped rather than trusted", () => {
  const call = new ToolCall("x", { limit: 5000 });
  assert.equal(call.getIntInRange("limit", { min: 1, max: 50, fallback: 20 }), 50);
  assert.equal(new ToolCall("x", {}).getIntInRange("limit", { min: 1, max: 50, fallback: 20 }), 20);
});

test("a comma-separated string is read as a list", () => {
  assert.deepEqual(new ToolCall("x", { ids: "a, b ,c" }).getStringList("ids"), ["a", "b", "c"]);
});

const sampleTool = defineTool({
  name: "update_company",
  description: "Change a company.",
  writes: true,
  parameters: [
    { name: "id", required: true, description: "The company id." },
    { name: "title", description: "The new name." },
    { name: "mode", description: "How.", allowed: ["soft", "hard"] },
    { name: "limit", type: PARAM_TYPES.INTEGER, description: "How many." },
  ],
  confirmation: (call) => `Rename to "${call.getString("title")}"?`,
  handler: async () => ToolOutcome.success({ summary: "done" }),
});

test("a missing required parameter is reported, not crashed on", () => {
  const problem = validateCall(sampleTool, new ToolCall("update_company", { title: "Acme" }));
  assert.match(problem, /missing required parameter: id/);
});

test("an unknown parameter is reported so the model can drop it", () => {
  const problem = validateCall(
    sampleTool,
    new ToolCall("update_company", { id: "1", nickname: "x" }),
  );
  assert.match(problem, /unknown parameters: nickname/);
});

test("a value outside a closed set is refused before the handler", () => {
  const problem = validateCall(sampleTool, new ToolCall("update_company", { id: "1", mode: "x" }));
  assert.match(problem, /mode must be one of: soft, hard/);
});

test("a valid call passes", () => {
  assert.equal(
    validateCall(sampleTool, new ToolCall("update_company", { id: "1", title: "Acme" })),
    null,
  );
});

test("the confirmation sentence comes from the tool", () => {
  const text = confirmationTextOf(sampleTool, new ToolCall("update_company", { title: "Acme" }));
  assert.equal(text, 'Rename to "Acme"?');
});

test("a tool with no description is refused at definition time", () => {
  assert.throws(
    () => defineTool({ name: "x", handler: async () => {} }),
    /needs a description/,
  );
});

test("a tool name the model could not type is refused at definition time", () => {
  assert.throws(
    () => defineTool({ name: "Update Company", description: "d", handler: async () => {} }),
    /lower_snake_case/,
  );
});

// ---------------------------------------------------------------------------
// The registry
// ---------------------------------------------------------------------------

const countTool = (counter = {}) =>
  defineTool({
    name: "count_companies",
    description: "How many companies there are.",
    handler: async () => {
      counter.calls = (counter.calls || 0) + 1;
      return ToolOutcome.success({ summary: "4 companies", data: { count: 4 } });
    },
  });

test("registering the same name twice is refused", () => {
  const registry = new ToolRegistry().register(countTool());
  assert.throws(() => registry.register(countTool()), /already registered/);
});

test("a near-miss of a tool name still resolves", () => {
  const registry = new ToolRegistry().register(countTool());
  assert.equal(registry.find("count.companies").name, "count_companies");
  assert.equal(registry.find("CountCompanies").name, "count_companies");
  assert.equal(registry.find("nope"), null);
});

test("the catalogue and the lookup are the same list", () => {
  const registry = new ToolRegistry().register(countTool());
  assert.deepEqual(registry.names, ["count_companies"]);
  assert.match(registry.describe(), /count_companies/);
});

// ---------------------------------------------------------------------------
// The prompt
// ---------------------------------------------------------------------------

test("the prompt carries the context, the catalogue and the contract", () => {
  const registry = new ToolRegistry().register(countTool());
  const prompt = buildSystemPrompt({
    registry,
    context: buildContext({ userId: "u1", userName: "Ahmed", companyName: "Acme" }),
  });

  assert.match(prompt, /signed_in_user_name: Ahmed/);
  assert.match(prompt, /active_company_name: Acme/);
  assert.match(prompt, /count_companies/);
  assert.match(prompt, /ONE JSON object/);
});

test("the reminder names every tool, so a long chat cannot forget them", () => {
  const registry = new ToolRegistry().register(countTool());
  assert.match(buildReminder({ registry }), /count_companies/);
});

test("the reminder can carry the catalogue, signatures and all", () => {
  const registry = new ToolRegistry().register(countTool()).register(sampleTool);
  const brief = buildReminder({ registry, withCatalogue: true });

  // A signature, not just a name: a model that has lost the catalogue cannot
  // fill in arguments it has never been shown.
  assert.match(brief, /count_companies\(/);
  assert.match(brief, /changes data/);
  assert.match(brief, /ONE JSON object/);

  // And far smaller than the catalogue it stands in for, because it goes out
  // on every single turn.
  assert.ok(
    brief.length < registry.describe().length,
    `the brief catalogue (${brief.length}) should be smaller than the full one (${registry.describe().length})`,
  );
});

test("a provider that keeps the conversation is the one that gets the catalogue", async () => {
  const registry = new ToolRegistry().register(countTool());

  const keeping = new ScriptedProvider({
    replies: ['{"action":"none","reply":"four"}'],
    keepsConversation: true,
  });
  await new AgentRunner({
    provider: keeping,
    registry,
    context: () => buildContext({ userId: "u1" }),
  }).run({ input: { kind: "user", text: "how many?" } });
  assert.match(keeping.lastCall.reminder, /count_companies\(/);

  // A stateless provider is sent the whole system prompt every turn and
  // already has the catalogue; repeating it would be sending it twice.
  const stateless = new ScriptedProvider({
    replies: ['{"action":"none","reply":"four"}'],
  });
  await new AgentRunner({
    provider: stateless,
    registry,
    context: () => buildContext({ userId: "u1" }),
  }).run({ input: { kind: "user", text: "how many?" } });
  assert.doesNotMatch(stateless.lastCall.reminder, /count_companies\(/);
  assert.match(stateless.lastCall.reminder, /count_companies/);
});

// ---------------------------------------------------------------------------
// The loop
// ---------------------------------------------------------------------------

const runnerWith = (replies, registry, options = {}) => {
  const provider = new ScriptedProvider({ replies });
  const runner = new AgentRunner({
    provider,
    registry,
    context: () => buildContext({ userId: "u1" }),
    ...options,
  });
  return { provider, runner };
};

test("a tool call is run and its result is fed back", async () => {
  const counter = {};
  const registry = new ToolRegistry().register(countTool(counter));
  const { provider, runner } = runnerWith(
    [
      '{"action":"count_companies","parameters":{}}',
      '{"action":null,"reply":"There are 4 companies."}',
    ],
    registry,
  );

  const result = await runner.run({ input: { kind: "user", text: "count our companies for me" } });

  assert.equal(result.status, "answered");
  assert.equal(result.reply, "There are 4 companies.");
  assert.equal(counter.calls, 1);
  assert.equal(result.steps.length, 1);
  assert.equal(result.steps[0].tool, "count_companies");

  // user, assistant envelope, tool observation, assistant answer.
  assert.deepEqual(
    result.appended.map((message) => message.role),
    [ROLES.USER, ROLES.ASSISTANT, ROLES.TOOL, ROLES.ASSISTANT],
  );

  // The observation the model was shown is the one the tool produced.
  const observation = result.appended[2];
  assert.equal(observation.name, "count_companies");
  assert.match(observation.content, /"count":4/);

  // The second round trip saw the question, the envelope and the result.
  assert.equal(provider.calls.length, 2);
  assert.equal(provider.calls[1].messages.length, 3);
});

test("an answer given without the model is in the transcript, and marked as such", async () => {
  const registry = new ToolRegistry().register(countTool());
  const { provider, runner } = runnerWith([], registry);

  const result = await runner.run({ input: { kind: "user", text: "how many companies do we have?" } });

  assert.equal(result.reply, "You have 4 companies.");
  assert.equal(provider.calls.length, 0);
  const said = result.appended.at(-1);
  assert.equal(said.role, ROLES.ASSISTANT);
  assert.equal(said.direct, true);
  assert.match(said.content, /You have 4 companies/);
});

test("what is remembered reaches a model that keeps the conversation, every turn", async () => {
  const registry = new ToolRegistry().register(countTool());
  const { provider, runner } = runnerWith(['{"action":null,"reply":"ok"}'], registry);
  provider.keepsConversation = true;
  runner.context = () =>
    buildContext({
      memory: { facts: ["Answer in Arabic"], entities: [{ type: "company", id: "c1", label: "BM" }], skills: [] },
    });

  await runner.run({ input: { kind: "user", text: "change its name" }, conversationRef: "chat-1" });

  const { reminder, system } = provider.calls[0];
  for (const text of [reminder, system]) {
    assert.match(text, /BM Agent/);
    assert.match(text, /- Answer in Arabic/);
    assert.match(text, /company c1: "BM"/);
  }
});

test("a tool the registry does not have is answered as an observation, not a crash", async () => {
  const registry = new ToolRegistry().register(countTool());
  const { runner } = runnerWith(
    ['{"action":"delete_everything","parameters":{}}', '{"action":null,"reply":"I cannot."}'],
    registry,
  );

  const result = await runner.run({ input: { kind: "user", text: "delete it all" } });

  assert.equal(result.status, "answered");
  const observation = result.appended.find((message) => message.role === ROLES.TOOL);
  assert.match(observation.content, /no tool named .*delete_everything/);
  assert.match(observation.content, /count_companies/);
});

test("a tool that throws becomes an observation the model can relay", async () => {
  const registry = new ToolRegistry().register(
    defineTool({
      name: "count_companies",
      description: "How many.",
      handler: async () => {
        throw new Error("Company not found");
      },
    }),
  );
  const { runner } = runnerWith(
    ['{"action":"count_companies"}', '{"action":null,"reply":"It failed."}'],
    registry,
  );

  const result = await runner.run({ input: { kind: "user", text: "how many?" } });
  assert.equal(result.status, "answered");
  assert.match(
    result.appended.find((message) => message.role === ROLES.TOOL).content,
    /Company not found/,
  );
});

test("a gate refuses before the handler runs", async () => {
  let ran = false;
  const registry = new ToolRegistry().register(
    defineTool({
      name: "delete_company",
      description: "Delete a company.",
      gate: () => false,
      deniedReason: "The signed-in user cannot delete companies.",
      handler: async () => {
        ran = true;
        return ToolOutcome.success({ summary: "gone" });
      },
    }),
  );
  const { runner } = runnerWith(
    ['{"action":"delete_company","parameters":{}}', '{"action":null,"reply":"You cannot."}'],
    registry,
  );

  const result = await runner.run({ input: { kind: "user", text: "delete acme" } });

  assert.equal(ran, false);
  assert.match(
    result.appended.find((message) => message.role === ROLES.TOOL).content,
    /cannot delete companies/,
  );
});

test("a write suspends the turn and nothing has run when it does", async () => {
  let ran = false;
  const registry = new ToolRegistry().register(
    defineTool({
      name: "create_company",
      description: "Create a company.",
      writes: true,
      parameters: [{ name: "title", required: true, description: "The name." }],
      confirmation: (call) => `Create "${call.getString("title")}"?`,
      handler: async () => {
        ran = true;
        return ToolOutcome.success({ summary: "created", data: { id: "c1" } });
      },
    }),
  );
  const { runner } = runnerWith(
    ['{"action":"create_company","parameters":{"title":"Acme"}}'],
    registry,
  );

  const result = await runner.run({ input: { kind: "user", text: "add a company called Acme" } });

  assert.equal(result.status, "needs_confirmation");
  assert.equal(ran, false);
  assert.equal(result.confirmation.tool, "create_company");
  assert.equal(result.confirmation.arguments.title, "Acme");
  assert.equal(result.reply, 'Create "Acme"?');
});

test("an approved confirmation runs the tool and the turn carries on", async () => {
  let ran = false;
  const registry = new ToolRegistry().register(
    defineTool({
      name: "create_company",
      description: "Create a company.",
      writes: true,
      parameters: [{ name: "title", required: true, description: "The name." }],
      handler: async () => {
        ran = true;
        return ToolOutcome.success({ summary: 'Created "Acme"', data: { id: "c1" } });
      },
    }),
  );
  const { provider, runner } = runnerWith(['{"action":null,"reply":"Acme is created."}'], registry);

  const result = await runner.run({
    transcript: [
      userMessage("add a company called Acme"),
      assistantMessage('{"action":"create_company","parameters":{"title":"Acme"}}'),
    ],
    input: {
      kind: "confirmation",
      approved: true,
      call: { tool: "create_company", arguments: { title: "Acme" } },
    },
  });

  assert.equal(ran, true);
  assert.equal(result.status, "answered");
  assert.equal(result.reply, "Acme is created.");
  assert.equal(result.steps.length, 1);

  // The first thing the provider was sent on resuming is the observation, so
  // the model answers from the result rather than from the question again.
  assert.equal(provider.calls[0].messages.at(-1).role, ROLES.TOOL);
});

test("a refused confirmation does not run the tool and the model is told", async () => {
  let ran = false;
  const registry = new ToolRegistry().register(
    defineTool({
      name: "delete_company",
      description: "Delete a company.",
      writes: true,
      handler: async () => {
        ran = true;
        return ToolOutcome.success({ summary: "gone" });
      },
    }),
  );
  const { runner } = runnerWith(['{"action":null,"reply":"Left it alone."}'], registry);

  const result = await runner.run({
    transcript: [userMessage("delete acme")],
    input: {
      kind: "confirmation",
      approved: false,
      call: { tool: "delete_company", arguments: { id: "c1" } },
    },
  });

  assert.equal(ran, false);
  assert.equal(result.status, "answered");
  const observation = result.appended.find((message) => message.role === ROLES.TOOL);
  assert.match(observation.content, /"cancelled":true/);
  assert.match(observation.content, /Do not retry/);
});

test("a gate is asked again when a confirmation is answered", async () => {
  // The grant may have been taken away between the question and the answer,
  // and that is the point of no return.
  let ran = false;
  const registry = new ToolRegistry().register(
    defineTool({
      name: "delete_company",
      description: "Delete a company.",
      writes: true,
      gate: () => false,
      deniedReason: "No longer allowed.",
      handler: async () => {
        ran = true;
        return ToolOutcome.success({ summary: "gone" });
      },
    }),
  );
  const { runner } = runnerWith(['{"action":null,"reply":"You cannot do that."}'], registry);

  const result = await runner.run({
    transcript: [userMessage("delete acme")],
    input: {
      kind: "confirmation",
      approved: true,
      call: { tool: "delete_company", arguments: { id: "c1" } },
    },
  });

  assert.equal(ran, false);
  assert.match(
    result.appended.find((message) => message.role === ROLES.TOOL).content,
    /No longer allowed/,
  );
});

test("the step limit ends a turn that never answers", async () => {
  const registry = new ToolRegistry().register(countTool());
  const { runner } = runnerWith(
    Array.from({ length: 10 }, () => '{"action":"count_companies"}'),
    registry,
    { maxSteps: 3 },
  );

  const result = await runner.run({ input: { kind: "user", text: "loop forever" } });

  assert.equal(result.status, "failed");
  assert.equal(result.stepsUsed, 3);
  assert.match(result.reply, /narrow it down/);
});

test("a provider failure ends the turn with words rather than an exception", async () => {
  const registry = new ToolRegistry().register(countTool());
  const { runner } = runnerWith([], registry);

  const result = await runner.run({ input: { kind: "user", text: "hello" } });

  assert.equal(result.status, "failed");
  assert.match(result.reply, /no reply number 1/);
});

test("an oversized tool result is truncated and the model is told so", async () => {
  const registry = new ToolRegistry().register(
    defineTool({
      name: "count_companies",
      description: "How many.",
      handler: async () =>
        ToolOutcome.success({ summary: "lots", data: { blob: "x".repeat(5000) } }),
    }),
  );
  const { runner } = runnerWith(
    ['{"action":"count_companies"}', '{"action":null,"reply":"Too many."}'],
    registry,
    { maxObservationChars: 200 },
  );

  const result = await runner.run({ input: { kind: "user", text: "how many?" } });
  const observation = result.appended.find((message) => message.role === ROLES.TOOL);
  assert.ok(observation.content.length < 400);
  assert.match(observation.content, /truncated/);
});

test("history is trimmed on a question, never mid-turn", async () => {
  const registry = new ToolRegistry().register(countTool());
  const { provider, runner } = runnerWith(['{"action":null,"reply":"Fine."}'], registry, {
    historyLimit: 3,
  });

  await runner.run({
    transcript: [
      userMessage("first"),
      assistantMessage('{"action":"count_companies"}'),
      toolMessage('{"ok":true}', "count_companies"),
      assistantMessage('{"reply":"four"}'),
      userMessage("second"),
      assistantMessage('{"reply":"ok"}'),
    ],
    input: { kind: "user", text: "third" },
  });

  const sent = provider.calls[0].messages;
  assert.equal(sent[0].role, ROLES.USER);
  assert.equal(sent[0].content, "second");
});

test("a conversation reference from the provider is carried back", async () => {
  const registry = new ToolRegistry().register(countTool());
  const provider = new ScriptedProvider({
    replies: ['{"action":null,"reply":"Hello."}'],
    conversationRef: "chat-123",
    keepsConversation: true,
  });
  const runner = new AgentRunner({
    provider,
    registry,
    context: () => buildContext({ userId: "u1" }),
  });

  const result = await runner.run({ input: { kind: "user", text: "hi" } });
  assert.equal(result.conversationRef, "chat-123");
});

test("an empty question is refused without calling the model", async () => {
  const registry = new ToolRegistry().register(countTool());
  const { provider, runner } = runnerWith([], registry);

  const result = await runner.run({ input: { kind: "user", text: "   " } });
  assert.equal(result.status, "failed");
  assert.equal(provider.calls.length, 0);
});

/**
 * The turn a broken model service ends in.
 *
 * Nothing here is about the model's judgement: the service did not answer at
 * all. What the person reads has to say that, because the one thing it must
 * not do is read as an answer to what they asked.
 */
test("a relayed error is framed as the service's, not passed off as a reply", async () => {
  const provider = new (class extends AgentProvider {
    constructor() {
      super({ name: "bm_ai", model: null });
    }

    async complete() {
      // What a minified service says when its own code throws.
      throw new AgentProviderError("_0x5696a4 is not defined", {
        provider: "bm_ai",
        statusCode: 200,
        remote: true,
      });
    }
  })();

  const runner = new AgentRunner({
    provider,
    registry: new ToolRegistry(),
    context: () => buildContext({ userId: "u1" }),
  });

  const result = await runner.run({ input: { kind: "user", text: "how many companies?" } });

  assert.equal(result.status, "failed");
  // The clue is kept: whoever reads this is usually the person who can fix
  // the service, and "something went wrong" would cost them the only thing
  // there is to go on.
  assert.match(result.reply, /_0x5696a4 is not defined/);
  // And framed, so it cannot be read as the answer.
  assert.match(result.reply, /error from inside the service, not an answer/);
  assert.match(result.reply, /\(bm_ai\)/, "which service");
  assert.match(result.reply, /Nothing was changed/);
});

test("a sentence the provider wrote for a person is shown as it stands", async () => {
  const provider = new (class extends AgentProvider {
    constructor() {
      super({ name: "bm_ai", model: null });
    }

    async complete() {
      throw new AgentProviderError("The assistant took too long to answer. Try again.", {
        provider: "bm_ai",
      });
    }
  })();

  const runner = new AgentRunner({
    provider,
    registry: new ToolRegistry(),
    context: () => buildContext({ userId: "u1" }),
  });

  const result = await runner.run({ input: { kind: "user", text: "how many companies?" } });

  assert.equal(result.status, "failed");
  assert.equal(result.reply, "The assistant took too long to answer. Try again.");
  assert.doesNotMatch(result.reply, /inside the service/, "no quoting, no framing");
});

test("a tool that would ask, but is not marked as a write, cannot be defined", () => {
  // Three invitation tools were like this: a careful question written for each
  // and none of them ever asked, because only a write is.
  const handler = async () => ToolOutcome.success({ summary: "ok" });
  const base = { name: "x", description: "x", handler };
  assert.throws(() => defineTool({ ...base, confirmation: () => "Sure?" }), /not marked `writes`/);
  assert.throws(() => defineTool({ ...base, risk: "low" }), /not marked `writes`/);
  assert.doesNotThrow(() => defineTool({ ...base, writes: true, confirmation: () => "Sure?" }));
});

test("a prepare that throws, or answers with neither thing, runs nothing", async () => {
  for (const prepare of [async () => { throw new Error("down"); }, async () => undefined]) {
    let ran = false;
    const registry = new ToolRegistry();
    registry.registerAll([
      defineTool({
        name: "send_it",
        description: "x",
        writes: true,
        prepare,
        handler: async () => {
          ran = true;
          return ToolOutcome.success({ summary: "ok" });
        },
      }),
    ]);
    const runner = new AgentRunner({
      provider: new ScriptedProvider({ replies: [
        '{"action":"send_it","parameters":{}}',
        '{"action":null,"reply":"It could not be done."}',
      ] }),
      registry,
      context: () => buildContext({ userId: "u1" }),
    });
    const result = await runner.run({ input: { kind: "user", text: "send it" } });
    assert.equal(result.reply, "It could not be done.");
    assert.equal(ran, false);
    assert.equal(result.steps[0].outcome.ok, false);
  }
});

test("a model that stops after the change was made does not hide the change", async () => {
  const run = async ({ report = null, writes = true, text = "invite a manager" }) => {
    const replies = ['{"action":"do_it","parameters":{}}'];
    const provider = new (class extends AgentProvider {
      constructor() {
        super({ name: "bm_ai", model: null });
      }

      async complete() {
        if (replies.length) return { text: replies.shift() };
        throw new AgentProviderError("Timed out after 75000ms", { provider: "bm_ai", remote: true });
      }
    })();
    const registry = new ToolRegistry();
    registry.registerAll([
      defineTool({
        name: "do_it",
        description: "x",
        ...(writes ? { writes: true, risk: "low" } : {}),
        handler: async () => ToolOutcome.success({ summary: "1D740F22 · manager", report }),
      }),
    ]);
    const runner = new AgentRunner({
      provider,
      registry,
      policy: new (require("./agentPolicy").ConfirmationPolicy)({ mode: "never" }),
      context: () => buildContext({ userId: "u1" }),
    });
    return runner.run({ input: { kind: "user", text } });
  };

  const plain = await run({});
  assert.equal(plain.status, "answered", "a try again would do it twice");
  assert.match(plain.reply, /1D740F22 · manager/);
  assert.doesNotMatch(plain.reply, /Nothing was changed/);

  const report = { en: "Code: 1D740F22", ar: "الكود: 1D740F22" };
  assert.match((await run({ report, text: "اعمل دعوة لمدير" })).reply, /^الكود: 1D740F22/);

  const read = await run({ writes: false });
  assert.equal(read.status, "failed");
  assert.match(read.reply, /Nothing was changed/);
});
