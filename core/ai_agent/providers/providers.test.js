const test = require("node:test");
const assert = require("node:assert/strict");

const { BmAiServiceProvider } = require("./bmAiServiceProvider");
const { OpenAiCompatibleProvider } = require("./openAiCompatibleProvider");
const { AgentProviderError } = require("../agentProvider");
const { userMessage, assistantMessage, toolMessage } = require("../agentMessage");

/**
 * A stand-in for the axios instance each provider is given.
 *
 * The providers are the only place that knows the wire format of a service in
 * another project, so what is asserted here is the wire format: what goes out
 * on the first message of a conversation versus every one after it, and what
 * is read back out of each shape the service answers in.
 */
const fakeClient = (responder) => {
  const sent = [];
  return {
    sent,
    async post(path, body) {
      sent.push({ path, body });
      const answer = responder(body, sent.length);
      if (answer instanceof Error) throw answer;
      return answer;
    },
    async get(path) {
      sent.push({ path });
      return { status: 200, data: { data: [] } };
    },
  };
};

const ok = (data) => ({ status: 200, data: { success: true, data } });

// ---------------------------------------------------------------------------
// bm_ai — the service that keeps the conversation itself
// ---------------------------------------------------------------------------

test("the first message of a conversation carries the instructions", async () => {
  const client = fakeClient(() => ok({ reply: '{"reply":"hi"}', chatId: "chat-1" }));
  const provider = new BmAiServiceProvider({ baseUrl: "http://ai.test/api/v1", client });

  const reply = await provider.complete({
    system: "SYSTEM PROMPT HERE",
    messages: [userMessage("how many companies?")],
    reminder: "REMINDER",
  });

  const body = client.sent[0].body;
  assert.match(body.message, /SYSTEM PROMPT HERE/);
  assert.match(body.message, /how many companies\?/);
  assert.equal(body.chatId, undefined);

  // The id the service answered with is carried back, because losing it would
  // silently start a fresh conversation on the next turn.
  assert.equal(reply.conversationRef, "chat-1");
  assert.equal(reply.text, '{"reply":"hi"}');
});

test("every turn after the first sends only the newest line, plus the reminder", async () => {
  const client = fakeClient(() => ok({ reply: '{"reply":"four"}', chatId: "chat-1" }));
  const provider = new BmAiServiceProvider({ baseUrl: "http://ai.test/api/v1", client });

  await provider.complete({
    system: "SYSTEM PROMPT HERE",
    messages: [userMessage("first"), assistantMessage("{}"), userMessage("and now?")],
    reminder: "REMINDER",
    conversationRef: "chat-1",
  });

  const body = client.sent[0].body;
  assert.equal(body.chatId, "chat-1");
  assert.doesNotMatch(body.message, /SYSTEM PROMPT HERE/);
  assert.match(body.message, /and now\?/);
  assert.match(body.message, /REMINDER/);
  // Nothing before the newest line: the service already has it.
  assert.doesNotMatch(body.message, /first/);
});

test("a tool result is labelled so it is not read as something the user typed", async () => {
  const client = fakeClient(() => ok({ reply: '{"reply":"done"}', chatId: "chat-1" }));
  const provider = new BmAiServiceProvider({ baseUrl: "http://ai.test/api/v1", client });

  await provider.complete({
    system: "S",
    messages: [
      userMessage("q"),
      assistantMessage('{"action":"count_companies"}'),
      toolMessage('{"ok":true,"data":{"count":4}}', "count_companies"),
    ],
    conversationRef: "chat-1",
  });

  assert.match(client.sent[0].body.message, /^TOOL_RESULT\(count_companies\): /);
});

test("what the service was never told goes along with the next message, once", async () => {
  const client = fakeClient(() => ok({ reply: "x", chatId: "chat-1" }));
  const provider = new BmAiServiceProvider({ baseUrl: "http://ai.test/api/v1", client });
  const messages = [
    userMessage("hello"),
    assistantMessage('{"reply":"Hi"}'),
    userMessage("list companies"),
    toolMessage('{"ok":true,"data":["BM","Acme"]}', "list_companies"),
    { ...assistantMessage('{"reply":"1. BM 2. Acme"}'), direct: true },
    userMessage("delete the second one"),
  ];

  await provider.complete({ system: "S", messages, conversationRef: "chat-1", reminder: "R" });
  const { message } = client.sent[0].body;
  assert.match(message, /# Since your last answer/);
  assert.match(message, /1\. BM 2\. Acme/);
  assert.match(message, /# The next thing to answer\n\ndelete the second one\n\nR$/);
  assert.doesNotMatch(message, /hello/, "it was there for that");

  messages.push(assistantMessage('{"reply":"Done"}'), userMessage("thanks"));
  await provider.complete({ system: "S", messages, conversationRef: "chat-1" });
  assert.equal(client.sent[1].body.message, "thanks");
});

test("a question asked again after a failure is not sent twice in one message", async () => {
  const client = fakeClient(() => ok({ reply: "x", chatId: "chat-1" }));
  const provider = new BmAiServiceProvider({ baseUrl: "http://ai.test/api/v1", client });
  await provider.complete({ system: "S", messages: [userMessage("q"), userMessage("q")], conversationRef: "chat-1" });
  assert.equal(client.sent[0].body.message, "q");
});

test("every later message carries what a service that lost the conversation needs", async () => {
  const client = fakeClient(() => ok({ reply: "x", chatId: "chat-1" }));
  const provider = new BmAiServiceProvider({ baseUrl: "http://ai.test/api/v1", client });
  const earlier = [userMessage("the company is called Acme"), assistantMessage('{"reply":"What is its description?"}')];
  const old = Array.from({ length: 40 }, (_, i) => userMessage(`old ${i} ${"x".repeat(1000)}`));

  await provider.complete({
    system: "SYSTEM RULES",
    messages: [...old, ...earlier, userMessage("a trading company")],
    conversationRef: "chat-1",
  });

  const { freshMessage } = client.sent[0].body;
  assert.match(freshMessage, /^SYSTEM RULES/);
  assert.match(freshMessage, /USER: the company is called Acme/);
  assert.match(freshMessage, /# The next thing to answer\n\na trading company$/);
  assert.doesNotMatch(freshMessage, /old 0 /, "the oldest is what there is no room for");
  assert.ok(freshMessage.length < 14000);

  await provider.complete({ system: "S", messages: [userMessage("first")] });
  assert.equal("freshMessage" in client.sent[1].body, false, "a new conversation has nothing to lose");
});

test("the service moving a conversation to a new id is followed", async () => {
  const client = fakeClient(() => ok({ reply: "x", chatId: "chat-2" }));
  const provider = new BmAiServiceProvider({ baseUrl: "http://ai.test/api/v1", client });

  const reply = await provider.complete({
    system: "S",
    messages: [userMessage("q")],
    conversationRef: "chat-1",
  });

  assert.equal(reply.conversationRef, "chat-2");
});

test("an envelope that says it failed is an error, not an empty answer", async () => {
  const client = fakeClient(() => ({
    status: 200,
    data: { success: false, message: "Out of quota" },
  }));
  const provider = new BmAiServiceProvider({ baseUrl: "http://ai.test/api/v1", client });

  await assert.rejects(
    () => provider.complete({ system: "S", messages: [userMessage("q")] }),
    (error) => error instanceof AgentProviderError && /Out of quota/.test(error.message),
  );
});

test("a reply the service already parsed into an object is encoded back", async () => {
  const client = fakeClient(() => ok({ type: "json", reply: { action: "count_companies" } }));
  const provider = new BmAiServiceProvider({ baseUrl: "http://ai.test/api/v1", client });

  const reply = await provider.complete({ system: "S", messages: [userMessage("q")] });
  assert.equal(reply.text, '{"action":"count_companies"}');
});

test("children are joined back only when reply itself is missing", async () => {
  const client = fakeClient(() =>
    ok({ children: [{ text: "line one" }, { text: "line two" }] }),
  );
  const provider = new BmAiServiceProvider({ baseUrl: "http://ai.test/api/v1", client });

  const reply = await provider.complete({ system: "S", messages: [userMessage("q")] });
  assert.equal(reply.text, "line one\nline two");
});

test("a heading scraped off the service's own page is refused", async () => {
  // Exactly what came back in the field, and what it cost: the word reached
  // the person as the assistant's answer to "create a company called test
  // company" — one word, no tool run, nothing created, nothing to say why.
  const client = fakeClient(() =>
    ok({
      type: "text",
      reply: "ChatGPT",
      children: [{ text: "ChatGPT", type: "h4", index: 0 }],
      chatId: "chat-1",
    }),
  );
  const provider = new BmAiServiceProvider({ baseUrl: "http://ai.test/api/v1", client });

  await assert.rejects(
    provider.complete({ system: "S", messages: [userMessage("test company")], conversationRef: "chat-1" }),
    (error) => {
      assert.ok(error instanceof AgentProviderError);
      assert.match(error.message, /heading from its own page/);
      assert.match(error.message, /ChatGPT/);
      return true;
    },
  );
});

test("the same text in a real message is an answer, not furniture", async () => {
  // The tell is the heading tag, not the word: a model may well answer with
  // one word, and a `div` is how a message comes back.
  const client = fakeClient(() =>
    ok({
      type: "text",
      reply: "ChatGPT",
      children: [{ text: "ChatGPT", type: "div", index: 0 }],
      chatId: "chat-1",
    }),
  );
  const provider = new BmAiServiceProvider({ baseUrl: "http://ai.test/api/v1", client });

  const reply = await provider.complete({
    system: "S",
    messages: [userMessage("what model are you?")],
    conversationRef: "chat-1",
  });

  assert.equal(reply.text, "ChatGPT");
});

test("a heading alongside a real message is left alone", async () => {
  const client = fakeClient(() =>
    ok({
      reply: "Four companies.",
      children: [
        { text: "Answer", type: "h3", index: 0 },
        { text: "Four companies.", type: "div", index: 1 },
      ],
      chatId: "chat-1",
    }),
  );
  const provider = new BmAiServiceProvider({ baseUrl: "http://ai.test/api/v1", client });

  const reply = await provider.complete({
    system: "S",
    messages: [userMessage("how many?")],
    conversationRef: "chat-1",
  });

  assert.equal(reply.text, "Four companies.");
});

test("an answer with no text at all is an error", async () => {
  const client = fakeClient(() => ok({ type: "text" }));
  const provider = new BmAiServiceProvider({ baseUrl: "http://ai.test/api/v1", client });

  await assert.rejects(
    () => provider.complete({ system: "S", messages: [userMessage("q")] }),
    /answered with no text/,
  );
});

test("the model's own turn is never sent back to be answered again", async () => {
  const client = fakeClient(() => ok({ reply: "x" }));
  const provider = new BmAiServiceProvider({ baseUrl: "http://ai.test/api/v1", client });

  await assert.rejects(
    () =>
      provider.complete({
        system: "S",
        messages: [userMessage("q"), assistantMessage('{"action":"x"}')],
        conversationRef: "chat-1",
      }),
    /nothing to ask/,
  );
});

test("a provider with no base URL is refused at construction", () => {
  assert.throws(() => new BmAiServiceProvider({}), /needs a base URL/);
});

// ---------------------------------------------------------------------------
// openai — anything speaking chat-completions, local models included
// ---------------------------------------------------------------------------

test("the whole transcript goes out with real roles, system first", async () => {
  const client = fakeClient(() => ({
    status: 200,
    data: { choices: [{ message: { content: '{"reply":"four"}' } }] },
  }));
  const provider = new OpenAiCompatibleProvider({
    baseUrl: "http://127.0.0.1:11434/v1",
    model: "qwen2.5:7b",
    client,
  });

  const reply = await provider.complete({
    system: "SYSTEM",
    messages: [userMessage("q"), assistantMessage('{"action":"count_companies"}')],
  });

  const body = client.sent[0].body;
  assert.equal(body.model, "qwen2.5:7b");
  assert.equal(body.messages[0].role, "system");
  assert.equal(body.messages[0].content, "SYSTEM");
  assert.equal(body.messages[1].role, "user");
  assert.equal(body.messages[2].role, "assistant");
  assert.equal(reply.text, '{"reply":"four"}');
});

test("a tool result goes as a labelled user turn unless the endpoint takes one", async () => {
  const client = fakeClient(() => ({
    status: 200,
    data: { choices: [{ message: { content: "{}" } }] },
  }));

  const plain = new OpenAiCompatibleProvider({
    baseUrl: "http://local/v1",
    model: "m",
    client,
  });
  await plain.complete({ system: "S", messages: [toolMessage('{"ok":true}', "count_companies")] });
  assert.equal(client.sent[0].body.messages[1].role, "user");
  assert.match(client.sent[0].body.messages[1].content, /^TOOL_RESULT\(count_companies\)/);

  const native = new OpenAiCompatibleProvider({
    baseUrl: "http://local/v1",
    model: "m",
    supportsToolRole: true,
    client,
  });
  await native.complete({ system: "S", messages: [toolMessage('{"ok":true}', "count_companies")] });
  assert.equal(client.sent[1].body.messages[1].role, "tool");
  assert.equal(client.sent[1].body.messages[1].name, "count_companies");
});

test("Ollama's own answer shape is read as well", async () => {
  const client = fakeClient(() => ({
    status: 200,
    data: { message: { content: '{"reply":"hi"}' } },
  }));
  const provider = new OpenAiCompatibleProvider({ baseUrl: "http://local", model: "m", client });

  const reply = await provider.complete({ system: "S", messages: [userMessage("q")] });
  assert.equal(reply.text, '{"reply":"hi"}');
});

test("a provider with no model name is refused at construction", () => {
  assert.throws(
    () => new OpenAiCompatibleProvider({ baseUrl: "http://local/v1" }),
    /needs a model name/,
  );
});

// ---------------------------------------------------------------------------
// The factory: the whole of the swap
// ---------------------------------------------------------------------------

test("AI_PROVIDER decides which model answers, and nothing else does", (t) => {
  const factory = require("./providerFactory");
  const before = { ...process.env };
  t.after(() => {
    process.env = before;
    factory.resetProvider();
  });

  process.env.AI_PROVIDER = "openai";
  process.env.AI_OPENAI_BASE_URL = "http://127.0.0.1:11434/v1";
  process.env.AI_OPENAI_MODEL = "qwen2.5:7b";
  factory.resetProvider();

  const provider = factory.getProvider();
  assert.equal(provider.name, "openai");
  assert.equal(provider.model, "qwen2.5:7b");
  assert.equal(provider.keepsConversation, false);

  // Built once and reused, so a turn does not pay for a new HTTP client.
  assert.equal(factory.getProvider(), provider);
});

test("an unknown AI_PROVIDER names the ones that exist", (t) => {
  const factory = require("./providerFactory");
  const before = process.env.AI_PROVIDER;
  t.after(() => {
    process.env.AI_PROVIDER = before;
    factory.resetProvider();
  });

  process.env.AI_PROVIDER = "gpt9";
  factory.resetProvider();

  assert.throws(() => factory.getProvider(), /Known providers: bm_ai, openai, scripted/);
});

test("an injected provider wins over AI_PROVIDER, whatever it is named", (t) => {
  // A scripted provider standing in for bm_ai has a different name, and the
  // cache is keyed on the configured one — so an override that went into the
  // cache would be thrown away and rebuilt from the environment at once.
  const factory = require("./providerFactory");
  const before = process.env.AI_PROVIDER;
  t.after(() => {
    process.env.AI_PROVIDER = before;
    factory.resetProvider();
  });

  process.env.AI_PROVIDER = "bm_ai";
  process.env.AI_SERVICE_BASE_URL = "http://ai.test/api/v1";
  factory.resetProvider();

  const { ScriptedProvider } = require("./scriptedProvider");
  const stub = new ScriptedProvider({ replies: ['{"reply":"hi"}'] });
  factory.setProvider(stub);

  assert.equal(factory.getProvider(), stub);
  // And again, because the first call must not have replaced it.
  assert.equal(factory.getProvider(), stub);

  factory.setProvider(null);
  assert.equal(factory.getProvider().name, "bm_ai");
});

test("a deployment can register a provider this repository does not know", (t) => {
  const factory = require("./providerFactory");
  const before = process.env.AI_PROVIDER;
  t.after(() => {
    process.env.AI_PROVIDER = before;
    delete factory.BUILDERS.house_model;
    factory.resetProvider();
  });

  const { AgentProvider } = require("../agentProvider");
  factory.registerProvider(
    "house_model",
    () => new AgentProvider({ name: "house_model", model: "in-process" }),
  );

  process.env.AI_PROVIDER = "house_model";
  factory.resetProvider();

  assert.equal(factory.getProvider().name, "house_model");
});

/**
 * What a deployment is told when the assistant was never configured.
 *
 * A server with no AI block at all boots and serves everything else — that is
 * deliberate — and answers the assistant's own endpoints with a 503 saying
 * what is missing. The sentence is the whole of what whoever deployed it has
 * to go on, so it says which variable, and whether anybody chose the provider
 * it is talking about.
 */
test("an unconfigured deployment is told the provider was defaulted", () => {
  const { getProvider, resetProvider } = require("./providerFactory");
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("AI_")) delete process.env[key];
  }
  resetProvider();

  try {
    assert.throws(
      () => getProvider(),
      (error) => {
        // The variable to set.
        assert.match(error.message, /AI_SERVICE_BASE_URL/);
        // And that nobody asked for this provider: without this it reads as a
        // bug in the code rather than a gap in config.env.
        assert.match(error.message, /AI_PROVIDER is not set either/);
        assert.match(error.message, /defaulted to "bm_ai"/);
        assert.match(error.message, /bm_ai, openai, scripted/);
        return true;
      },
    );
  } finally {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("AI_")) delete process.env[key];
    }
    Object.assign(process.env, saved);
    resetProvider();
  }
});

test("a provider somebody did choose is reported on its own terms", () => {
  // No second sentence here: they picked openai, so being told what openai
  // needs is the whole answer, and a paragraph about defaults would be noise.
  const { getProvider, resetProvider } = require("./providerFactory");
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("AI_")) delete process.env[key];
  }
  process.env.AI_PROVIDER = "openai";
  resetProvider();

  try {
    assert.throws(
      () => getProvider(),
      (error) => {
        assert.match(error.message, /AI_OPENAI_BASE_URL/);
        assert.doesNotMatch(error.message, /defaulted/);
        return true;
      },
    );
  } finally {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("AI_")) delete process.env[key];
    }
    Object.assign(process.env, saved);
    resetProvider();
  }
});

// ---------------------------------------------------------------------------
// When the service itself breaks
// ---------------------------------------------------------------------------

/**
 * A service whose own code throws.
 *
 * It answers 200 with `{"success": false, "message": "<whatever its runtime
 * said>"}`, and what its runtime said is not a sentence for a person: a stack
 * frame, a column number, or — from the deployed service, which is a minified
 * build — `_0x5696a4 is not defined`.
 *
 * Relayed into the reply as it stands, that reads as the assistant's answer to
 * the question. So the error carries whether its text was copied from the
 * service or written here, and the runner frames the two differently.
 */
test("an error copied from the service is marked as the service's words", async () => {
  const client = {
    post: async () => ({
      status: 200,
      data: { success: false, message: "_0x5696a4 is not defined" },
    }),
  };
  const provider = new BmAiServiceProvider({ baseUrl: "http://svc.test/api/v1", client });

  await assert.rejects(
    provider.complete({ system: "s", messages: [{ role: "user", content: "hello" }] }),
    (error) => {
      assert.equal(error.name, "AgentProviderError");
      assert.equal(error.message, "_0x5696a4 is not defined");
      assert.equal(error.remote, true, "this text was not written for a person");
      return true;
    },
  );
});

test("a sentence this provider wrote is not marked as the service's", async () => {
  // "no text" is our own diagnosis of a well-formed but empty answer. It was
  // written to be read, so the runner must not wrap it in quotation marks and
  // blame the service for the wording.
  const client = { post: async () => ({ status: 200, data: { success: true, data: {} } }) };
  const provider = new BmAiServiceProvider({ baseUrl: "http://svc.test/api/v1", client });

  await assert.rejects(
    provider.complete({ system: "s", messages: [{ role: "user", content: "hello" }] }),
    (error) => {
      assert.match(error.message, /answered with no text/);
      assert.equal(error.remote, false);
      return true;
    },
  );
});

test("a limit too short to hear the service's reason is raised", (t) => {
  const factory = require("./providerFactory");
  const before = { ...process.env };
  t.after(() => {
    process.env = before;
    factory.resetProvider();
  });
  process.env.AI_PROVIDER = "bm_ai";
  process.env.AI_SERVICE_BASE_URL = "http://ai.test/api/v1";
  const waits = (value) => {
    process.env.AI_SERVICE_TIMEOUT_MS = value;
    factory.resetProvider();
    return factory.getProvider()._client.defaults.timeout;
  };

  assert.equal(waits("60000"), 120000);
  assert.equal(waits("180000"), 180000);
});

test("a service that cannot be reached is ours to describe", async () => {
  const client = {
    post: async () => {
      const error = new Error("connect ECONNREFUSED 127.0.0.1:6060");
      error.code = "ECONNREFUSED";
      throw error;
    },
  };
  const provider = new BmAiServiceProvider({ baseUrl: "http://svc.test/api/v1", client });

  await assert.rejects(
    provider.complete({ system: "s", messages: [{ role: "user", content: "hello" }] }),
    (error) => {
      assert.equal(error.message, "Could not reach the assistant service.");
      assert.equal(error.remote, false);
      return true;
    },
  );
});
