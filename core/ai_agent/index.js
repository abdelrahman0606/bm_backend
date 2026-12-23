/**
 * A small agent runtime for a plain text-in / text-out model.
 *
 * The model behind this takes a prompt and returns a string — it has no
 * native tool calling, and deliberately is not asked for any. So the contract
 * is carried in the prompt: the model is shown a catalogue of the
 * application's operations and told to answer with one JSON envelope naming
 * the one it wants. `AgentRunner` parses that, runs the tool, feeds the
 * result back, and repeats until the model answers the person.
 *
 * Nothing in this folder requires Express, Mongoose, or any feature, so the
 * runtime can be read, tested and lifted into a package on its own. The tools
 * that reach into the application live with the feature that owns them
 * (`features/ai_assistant`), and the model lives behind `AgentProvider`
 * (`providers/`), so either can be replaced without touching the other.
 *
 *   core/ai_agent/
 *     agentTool.js              defineTool, ToolCall, ToolOutcome
 *     toolRegistry.js           the catalogue
 *     agentPrompt.js            the system prompt and the contract
 *     agentResponseParser.js    text → AgentDecision
 *     agentPolicy.js            when a change stops to ask
 *     agentAttachment.js        files, by reference only
 *     agentRunner.js            the loop
 *     agentProvider.js          the one-method model interface
 *     agentMessage.js           the transcript's own message shape
 *     providers/                the models, chosen by AI_PROVIDER
 */

const agentMessage = require("./agentMessage");
const agentTool = require("./agentTool");
const agentPrompt = require("./agentPrompt");
const agentResponseParser = require("./agentResponseParser");
const agentProvider = require("./agentProvider");
const agentPolicy = require("./agentPolicy");
const agentAttachment = require("./agentAttachment");

const { ToolRegistry } = require("./toolRegistry");
const { AgentRunner } = require("./agentRunner");
const providerFactory = require("./providers/providerFactory");

module.exports = {
  // Transcript
  ...agentMessage,

  // Tools
  ...agentTool,
  ToolRegistry,

  // Prompt and parsing
  ...agentPrompt,
  ...agentResponseParser,

  // What stops to ask, and what the files are
  ...agentPolicy,
  ...agentAttachment,

  // Model
  ...agentProvider,
  providerFactory,

  // The loop
  AgentRunner,
};
