const { BmAiServiceProvider } = require("./bmAiServiceProvider");
const { OpenAiCompatibleProvider } = require("./openAiCompatibleProvider");
const { ScriptedProvider } = require("./scriptedProvider");

/**
 * Which model the assistant talks to, chosen by configuration.
 *
 * This is the whole of the swap. Pointing the assistant at a different model
 * — the AI service that runs today, an OpenAI-compatible endpoint, a model
 * downloaded onto this server — is `AI_PROVIDER` in `config.env` and nothing
 * else: no feature code names a provider, and the runtime only ever sees the
 * `AgentProvider` interface.
 *
 * Adding one is a file in this folder and a line in `BUILDERS`.
 *
 * ## config.env
 *
 * ```
 * AI_PROVIDER=bm_ai                    # bm_ai | openai | scripted
 *
 * # bm_ai — the AI chat service in its own project
 * AI_SERVICE_BASE_URL=http://127.0.0.1:6060/api/v1
 * AI_SERVICE_MESSAGE_PATH=/ai/message
 * AI_SERVICE_TIMEOUT_MS=120000   (never less: the service answers within 105s,
 *                                 and giving up sooner loses its reason)
 *
 * # openai — anything speaking chat-completions, local models included
 * AI_OPENAI_BASE_URL=http://127.0.0.1:11434/v1
 * AI_OPENAI_MODEL=qwen2.5:7b-instruct
 * AI_OPENAI_API_KEY=
 * AI_OPENAI_TEMPERATURE=0.1
 * AI_OPENAI_MAX_TOKENS=1024
 * AI_OPENAI_TOOL_ROLE=false
 *
 * # the loop
 * AI_MAX_STEPS=6
 * AI_HISTORY_LIMIT=24
 * AI_MAX_OBSERVATION_CHARS=4000
 * ```
 */

const DEFAULT_PROVIDER = BmAiServiceProvider.providerName;

const _text = (name, fallback = null) => {
  const value = process.env[name];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : fallback;
};

const _int = (name, fallback) => {
  const parsed = Number.parseInt(_text(name, ""), 10);
  return Number.isNaN(parsed) ? fallback : parsed;
};

const _float = (name, fallback) => {
  const parsed = Number.parseFloat(_text(name, ""));
  return Number.isNaN(parsed) ? fallback : parsed;
};

const _bool = (name, fallback = false) => {
  const value = _text(name, null);
  if (value === null) return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
};

/**
 * The least the AI service is waited for. A `config.env` still holding the old
 * 60 seconds turned every failure there into "took too long", whatever it was.
 */
const MIN_SERVICE_TIMEOUT_MS = 120000;

/** How each provider is built from the environment. */
const BUILDERS = {
  [BmAiServiceProvider.providerName]: () =>
    new BmAiServiceProvider({
      baseUrl: _text("AI_SERVICE_BASE_URL"),
      messagePath: _text("AI_SERVICE_MESSAGE_PATH", "/ai/message"),
      model: _text("AI_SERVICE_MODEL"),
      timeout: Math.max(
        MIN_SERVICE_TIMEOUT_MS,
        _int("AI_SERVICE_TIMEOUT_MS", MIN_SERVICE_TIMEOUT_MS),
      ),
    }),

  [OpenAiCompatibleProvider.providerName]: () =>
    new OpenAiCompatibleProvider({
      baseUrl: _text("AI_OPENAI_BASE_URL"),
      model: _text("AI_OPENAI_MODEL"),
      apiKey: _text("AI_OPENAI_API_KEY"),
      path: _text("AI_OPENAI_PATH", "/chat/completions"),
      temperature: _float("AI_OPENAI_TEMPERATURE", 0.1),
      maxTokens: _int("AI_OPENAI_MAX_TOKENS", 1024),
      timeout: _int("AI_OPENAI_TIMEOUT_MS", 120000),
      supportsToolRole: _bool("AI_OPENAI_TOOL_ROLE", false),
    }),

  [ScriptedProvider.providerName]: () => new ScriptedProvider({ replies: [] }),
};

let _cached = null;
let _cachedName = null;

/**
 * A provider handed in rather than built, which wins over `AI_PROVIDER`.
 *
 * Kept apart from the cache because the cache is keyed on the configured
 * name: an override whose name differs from `AI_PROVIDER` — a scripted one
 * standing in for `bm_ai`, say — would otherwise be thrown away and rebuilt
 * from the environment on the very next call, which is the opposite of
 * overriding.
 */
let _override = null;

/**
 * Forgets the built provider and any override, so the next call reads the
 * environment again.
 */
const resetProvider = () => {
  _cached = null;
  _cachedName = null;
  _override = null;
};

/**
 * Replaces the provider outright, whatever `AI_PROVIDER` says. Tests use
 * this; nothing else should. `setProvider(null)` gives configuration back.
 */
const setProvider = (provider) => {
  _override = provider || null;
};

/**
 * Adds a provider, or replaces one, before the first request.
 *
 * Here so a deployment can wire something this repository does not know about
 * — an in-process model, a queue — without editing this file.
 */
const registerProvider = (name, build) => {
  if (!name || typeof build !== "function") {
    throw new Error("registerProvider needs a name and a builder function.");
  }
  BUILDERS[name] = build;
  // The built one is stale if it came from the builder just replaced.
  if (_cachedName === name) resetProvider();
};

/** The configured provider's name, whether or not it can be built. */
const configuredProviderName = () => _text("AI_PROVIDER", DEFAULT_PROVIDER);

const availableProviders = () => Object.keys(BUILDERS);

/**
 * The provider, built once and reused.
 *
 * Built lazily rather than at require time: a deployment that has not
 * configured the assistant should still boot and serve everything else, and
 * find out about it from the assistant's own endpoints.
 */
const getProvider = () => {
  if (_override) return _override;

  const name = configuredProviderName();

  if (_cached && _cachedName === name) return _cached;

  const build = BUILDERS[name];
  if (!build) {
    throw new Error(
      `Unknown AI_PROVIDER "${name}". Known providers: ${availableProviders().join(", ")}.`,
    );
  }

  try {
    _cached = build();
  } catch (error) {
    // Say whether anybody actually chose this provider.
    //
    // A deployment with no AI block at all falls back to the default one and
    // is then told to set a variable for a provider it never picked — which
    // reads as a bug in the code rather than as a gap in config.env, and
    // sends whoever is deploying it looking in the wrong place.
    if (_text("AI_PROVIDER", null) === null) {
      throw new Error(
        `${error.message} AI_PROVIDER is not set either, so it defaulted to ` +
          `"${DEFAULT_PROVIDER}". Set both, or set AI_PROVIDER to one of: ` +
          `${availableProviders().join(", ")}.`,
      );
    }
    throw error;
  }
  _cachedName = name;
  return _cached;
};

/** The loop's limits, so the route and the factory read them from one place. */
const runnerLimits = () => ({
  maxSteps: _int("AI_MAX_STEPS", 6),
  historyLimit: _int("AI_HISTORY_LIMIT", 24),
  maxObservationChars: _int("AI_MAX_OBSERVATION_CHARS", 4000),
});

module.exports = {
  DEFAULT_PROVIDER,
  BUILDERS,
  registerProvider,
  configuredProviderName,
  availableProviders,
  getProvider,
  resetProvider,
  setProvider,
  runnerLimits,
};
