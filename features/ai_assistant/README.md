# AI Assistant

One chat through which anything the application can do can be asked for in a
sentence. The client sends one message — "how many companies do we have",
"which company does Ahmed work in", "add a company called Acme" — and gets one
answer back. The model picks the operation, this backend runs it, and the
answer comes back in the same request.

The whole agent is on this side. A client sends `{"message": "...", "chatId":
"..."}` and never learns that there were four model round trips, two database
queries and a permission check behind the sentence it got back.

## The endpoint

```
POST /api/v1/ai/message
Authorization: Bearer <token>

{"message": "how many companies do we have?", "chatId": "6ef8f1b1…"}
```

```json
{
  "success": true,
  "data": {
    "type": "text",
    "reply": "There are 4 companies: Acme, Globex, Initech and Umbrella.",
    "chatId": "6ef8f1b1…",
    "steps": [{ "tool": "count_companies", "ok": true, "summary": "4 companies" }],
    "provider": "bm_ai",
    "model": null
  }
}
```

`chatId` is left out on the first message of a conversation and comes back in
the answer; every message after it carries what was last returned. The
conversation lives here, so a client holds nothing but the id.

### When the assistant wants to change something

A tool that writes never runs on the model's say-so. The turn suspends, having
written nothing, and answers:

```json
{
  "success": true,
  "data": {
    "type": "confirmation_request",
    "reply": "Create a company called \"Acme\"?",
    "chatId": "6ef8f1b1…",
    "confirmation": {
      "confirmationId": "3f90…",
      "tool": "create_company",
      "arguments": { "title": "Acme" },
      "message": "Create a company called \"Acme\"?"
    }
  }
}
```

The client shows that and answers it:

```
POST /api/v1/ai/confirm
{"chatId": "6ef8f1b1…", "confirmationId": "3f90…", "answer": "once"}
```

which runs the write and carries on from its result, so the turn still ends in
words.

Three answers, not two:

| `answer` | |
|---|---|
| `once` | Run it. Nothing is remembered. |
| `always` | Run it, and stop asking about that tool in this conversation. |
| `reject` | Do not run it. The model is told it was refused — which it is told not to retry — and the turn ends in words too. |

`approved: true`/`false` still works and means `once`/`reject`, so a client
written against the first version of this endpoint keeps working.

An `always` is recorded **before** the tool runs. A write that then fails has
already cost the person the question; making it cost the permission as well
would mean the next identical write asks again for no reason they can see.

`confirmationId` is echoed back so a card left open on an old screen cannot
approve a write the assistant has asked for since. The pending write is stored
on the chat, not held in memory, so it survives a restart and can be answered
minutes later from a different device.

### When it asks at all

`always` for every write is the safe default and a poor experience: a person
clearing out forty test companies answers forty questions. So the conversation
carries a mode.

| mode | |
|---|---|
| `always` | Every write waits. |
| `smart` | High-risk writes wait; the rest go ahead and are reported in `steps`. |
| `never` | Nothing waits. |

Each write tool declares its risk, and a tool may decide per call — the risk is
a property of what is about to happen, not only of the tool's name:

```js
risk: (call) => (call.getStringList("ids").length > 3 ? RISK.HIGH : RISK.LOW),
```

**A write whose tool declares no risk counts as high.** Forgetting to mark a new
tool makes it ask too often, which someone complains about; the other default
makes it delete things quietly, which nobody notices until later.

`smart` is what `AI_CONFIRM_MODE` is set to. A chat can be moved:

```
PUT    /api/v1/ai/chats/:id/confirm-mode    {"mode": "smart"}
GET    /api/v1/ai/chats/:id/confirm-policy
DELETE /api/v1/ai/chats/:id/allowances      {"tool": "create_company"}
```

Changing the mode clears the allowances granted under the old one: they were
given while being asked under a different setting, and carrying them over would
make the new setting quietly do less than it says. `DELETE …/allowances` takes
one back — without a way back, one tap on "allow always" is final for the life
of the conversation.

The mode decides whether a confirmation is **shown**. It is not something the
model knows or can influence: nothing in the prompt mentions it, and the model
is told that calling a write tool *is* how it asks. A model that could tell
whether it was being watched would be a model that could behave differently
when it was not.

### Files

A file never goes to the model. The message says one is here:

```
POST /api/v1/ai/message
{
  "message": "create a company called Acme, this is its logo",
  "attachments": [
    {"key": "logo_1", "name": "logo.png", "mime": "image/png", "sizeBytes": 20481}
  ]
}
```

The model is told the name, the type and the size — enough to tell a logo from
a spreadsheet — and never the bytes, and never the path. It answers with the
key in a file parameter:

```json
{"action": "create_company", "parameters": {"title": "Acme", "logo": "logo_1"}}
```

and the confirmation comes back saying which keys it is waiting for:

```json
"attachments": [{"parameter": "logo", "key": "logo_1"}]
```

The client uploads those files through the app's own upload endpoint **after**
the person has said yes, and sends the records back under `uploads`:

```
POST /api/v1/ai/confirm
{
  "chatId": "…", "confirmationId": "…", "answer": "once",
  "uploads": {"logo_1": {"id": "68f0…", "fileName": "logo.png", …}}
}
```

Only then is the key swapped for the file, and only from `uploads` — the
transcript keeps the key, so a conversation read back later has no file record
in it, and a model cannot invent one. A key a tool needs that `uploads` did not
bring **fails that step**: creating the company without its logo and reporting
success would be the one outcome nobody could correct from the answer.

Uploading only after approval is the point of the whole arrangement. A question
the assistant answers in words — "what do you think of this logo?" — never
uploads anything at all.

#### A file belongs to the conversation, not to one message

`attachments` are kept on the chat and the model is told about **all of them**
on every turn. This is not a nicety. The conversation that made it necessary:

| | |
|---|---|
| "create a company", logo attached | the model asks what it is called |
| "hello", nothing attached | the model asks to create it, with `logo: "file_1"` |

Described for one turn only, the logo is gone from the context by the second
message — and the write fails with *the file for logo ("file_1") has not been
uploaded*. The model remembered the key from the earlier prompt (a provider
that keeps the conversation would; a stateless one would not even have known
the file existed), and nothing else did.

So **a key names one file per conversation**, and the server enforces it: a
key already used for a different file is a `400`. The client numbers them on,
and every answer carries `attachmentKeys` — the keys this chat has given out —
so a client that has just been restarted, and holds no files at all, does not
begin again at `file_1` and hand a new file a key an old one still answers to.

#### A call that needs a file always asks

Whatever the mode says, and whatever `allowAlways` says. Not because such a
call is risky — it is usually the most ordinary edit there is — but because
**answering the question is the only moment the file goes up**: the bytes are
on the person's device and nothing on this server can fetch them.

Under `smart` or `never` such a call would otherwise run at once, find no
file, and fail — every time, however often it was retried, since nothing in
the retry would make a file appear. One tap is what a file costs, and the card
says as much before it is tapped.

### The rest

| | |
|---|---|
| `GET /api/v1/ai/status` | Which model answers, whether it is reachable, and the whole tool catalogue. Read this first when something is wrong. |
| `GET /api/v1/ai/chats` | The caller's conversations, newest activity first. |
| `GET /api/v1/ai/chats/:id` | One conversation and its messages, with `attachments` — every file attached to it, as descriptions. `?include=all` adds the envelopes the model emitted and the tool results it read. |
| `PATCH /api/v1/ai/chats/:id` | Rename it. |
| `DELETE /api/v1/ai/chats/:id` | Delete it and its messages. |
| `DELETE /api/v1/ai/chats/:id/pending` | Withdraw a pending confirmation without answering it, for a client that closes the card. |
| `GET /api/v1/ai/chats/:id/confirm-policy` | The mode in force for this conversation, and what has been allowed always in it. |
| `PUT /api/v1/ai/chats/:id/confirm-mode` | Move it to `always`, `smart` or `never`. Clears the allowances. |
| `DELETE /api/v1/ai/chats/:id/allowances` | Take back one `allow always` (`{"tool": "…"}`), or all of them. |

A new conversation is started by sending no `chatId`. Clearing only what is on
screen would leave this backend — and a conversation-keeping model — still
holding the old one.

## How it works

The model takes text and returns text; no native tool calling is used, and
none is asked for. So the contract is carried in the prompt:

1. `buildSystemPrompt` writes a system prompt holding the session context, the
   catalogue of tools as JSON, and the output contract.
2. The model answers with one JSON envelope:
   ```json
   {"thought":"…","action":"list_companies","parameters":{"limit":10},"reply":null}
   ```
   or, when it is done:
   ```json
   {"thought":"…","action":null,"parameters":{},"reply":"There are 4 companies: …"}
   ```
3. `agentResponseParser` reads that back. It is deliberately forgiving — code
   fences, prose around the JSON, alternative key names (`tool`, `args`,
   `final_answer`), a truncated object — and falls back to showing the prose
   when there is no JSON at all.
4. `AgentRunner` runs the named tool, feeds the result back as a `tool` turn,
   and loops until the model answers or `AI_MAX_STEPS` is spent.

The runtime lives in `core/ai_agent/` and requires neither Express nor
Mongoose, so it can be read, tested and lifted into a package on its own.

## Swapping the model

One line:

```
AI_PROVIDER=bm_ai     # the AI chat service running in its own project
AI_PROVIDER=openai    # anything speaking chat-completions
AI_PROVIDER=scripted  # canned replies, for tests
```

No feature code names a provider and nothing outside `providers/` knows which
one is configured — the runtime only ever sees the `AgentProvider` interface,
which is one method: text in, text out.

**A model on this server.** `openai` is the shape, not the vendor: Ollama
(`http://127.0.0.1:11434/v1`), llama.cpp's own server, LM Studio and vLLM all
answer `POST /chat/completions` with the same body. So moving the assistant
onto a downloaded model is:

```
AI_PROVIDER=openai
AI_OPENAI_BASE_URL=http://127.0.0.1:11434/v1
AI_OPENAI_MODEL=qwen2.5:7b-instruct
```

and nothing else. `AI_OPENAI_API_KEY` is sent as a bearer token when set, so
the same provider covers OpenAI, Groq and anything else hosted.

**Something else entirely.** A provider is one class extending `AgentProvider`
and one line in `BUILDERS` (`core/ai_agent/providers/providerFactory.js`). A
deployment that does not want to edit this repository can call
`registerProvider(name, builder)` before the first request instead. A provider
with native function calling could override `complete` and return the same
`ProviderReply`; the prompt contract is used for everything so that a model
without it is not a special case.

Two kinds exist, and it is the only thing the runtime cares about:

- **Stateless** (`keepsConversation: false`) — the whole transcript is sent
  every turn, with real roles.
- **Conversation-keeping** (`keepsConversation: true`) — the service holds the
  history and is addressed by a conversation id. Only the newest line goes on
  the wire, the instructions ride on the first message of a conversation, and
  a short reminder of the contract and the tool names goes with every turn
  after it, because a long chat can push the catalogue out of the model's
  effective context.

`AgentRunner` does not branch on this. It passes the whole transcript and the
conversation reference, and a provider takes what it needs.

## Adding a capability

One place: `tools/index.js`. A feature contributes a `build*Tools(context)`
returning an array of tools, and one line registers it. A tool in the registry
is in the prompt, callable, and checked — there is no second list.

```js
defineTool({
  name: "archive_project",
  description: 'Archive a project. Say which project in "reply" afterwards.',
  category: "projects",
  parameters: [{ name: "id", required: true, description: "The project id." }],
  writes: true,                                    // asks the user first
  confirmation: (call) => "Archive this project?",
  gate: () => !scopeEnforced() || engine.canAny(actor, "project", "update"),
  deniedReason: "The signed-in user cannot archive projects.",
  handler: async (call) => {
    const project = await projectService.archive(call.getString("id"), actor);
    return ToolOutcome.success({ summary: `Archived "${project.title}"`, data: { project } });
  },
});
```

Every tool goes through the service the routes already use, so the permission
checks, the access scope and the failure handling are the ones the application
enforces. Nothing in `tools/` touches a Mongoose model — an assistant that
queried one directly would be a second set of rules to keep in step with the
first.

The registry is built **per request**, because every tool closes over the
caller: `actor` is the one `attachActor` loaded from the database for this
request. A shared registry would have to take the caller as an argument on
every call, and one tool forgetting to would be a hole.

## Safety

- **`writes: true`** suspends the turn behind a confirmation. Nothing has been
  written when it comes back, and the gate is asked **again** when the answer
  arrives — the grant may have gone away between the question and the answer,
  and that is the point of no return.
- **`gate`** refuses a tool the signed-in user holds no grant for, before the
  handler runs. Not the security boundary — the services and the permission
  engine are — it keeps the assistant from attempting what it already knows
  will be refused. It is staged behind `ACCESS_ENFORCE` exactly as the routes'
  own gates are, so the assistant refuses what the routes refuse and nothing
  more.
- **Nothing is read from the request body.** The actor is loaded from the
  database by the id the verified token carried; a role or permission list in
  a request is ignored, and a chat is only ever reachable by the user who owns
  it.
- **Tool results are data.** The prompt says so explicitly: a company name or
  a note that reads like an instruction is not one.
- **Users are read-only.** Creating a user, changing a role or handing out a
  grant all go through `userWriteGuard`, and a confirmation card is a poor
  place to read a role change. Those stay where a person can see the whole
  form.
- **Bounded cost.** `AI_MAX_STEPS` (6) caps model round trips per question,
  `AI_MAX_OBSERVATION_CHARS` (4 KB) caps what one tool result costs in
  context, `AI_HISTORY_LIMIT` (24) caps what travels into the next turn, and
  the validator caps a message at 4 000 characters.

## What the assistant can do today

`application` — `who_am_i`, `check_my_permission`, `list_my_permissions`.

`companies` — `list_companies`, `find_company_by_name`, `get_company`,
`count_companies`, `create_company`\*, `update_company`\*, `delete_company`\*\*,
`delete_companies`\*\*.

`users` — `list_users`, `find_user_by_name`, `get_user`, `count_users`,
`get_user_permissions`, `update_user`\*, `change_user_role`\*\*,
`set_user_status`\*\*, `delete_user`\*\*.

`*` changes data, low risk. `**` changes data, high risk.

`create_company` and `update_company` each take a `logo` file key.

Editing a member is split three ways on purpose. `update_user` changes their
own details and nothing about what they may reach; `change_user_role` is the
promotion, with both roles in the question; `set_user_status` locks the
account and unlocks it. An "update the user" that quietly carried a promotion
would ask the same bland question as one fixing a phone number.

Two rules sit **on top of** `userService`, because reaching a member through a
sentence is not the same as reaching them through a form:

- **Rank.** The target must be strictly junior to the actor — the same
  ceiling `canAssignRole` puts on promotion — on deleting, demoting and
  locking out alike. This is enforced in `userWriteGuard.assertMayOutrank`,
  so the routes carry it too; the assistant asks again only so the refusal
  reads as a sentence naming who outranks whom rather than as a failed step.
  See **Reaching above your own rank** below.
- **Yourself.** Writing to your own record is allowed, which is right for a
  profile edit and wrong for a deletion: an account that removes its own owner
  mid-conversation cannot even report what it did.

Grants are readable and not writable. A permission list is the one thing that
genuinely does not fit in a sentence somebody skims before tapping yes.

A user has no retired state — the row goes. So `delete_user` does not pretend
otherwise: the question says it cannot be undone and offers `set_user_status`
with `blocked` instead, and the description tells the model to offer that
first. What it must never do is quietly block the account and report a
deletion; somebody who asked for one and got the other cannot tell from the
answer.

### Reaching above your own rank

Scope asks whether an actor may write to members. It never asks *who the
member is*. So a `member:delete` or `member:update` grant meant for managing
a team was also a way to remove, demote or lock out the people above you —
escalation by subtraction, which the escalation checks in `sanitizeUserWrite`
cannot see because nothing is being granted.

There were four doors into it, and closing three would have been worth
nothing:

| | |
|---|---|
| `DELETE /users/:id` | asked scope, never rank |
| `PATCH /users/:id/role` | checked the role being handed out, not the member — so demoting a master to `junior` passed, `junior` being a role any manager may assign |
| `PATCH /users/:id/status` | took **no actor at all**: no scope, no rank, so any authenticated caller could block a master |
| `PUT /users/:id` | takes a whole user object with `status` in it, so it is a lock-out under the name "update" |

All four now go through `assertMayOutrank`. Three things deliberately still
pass: a **master**, anything done to **yourself** (leaving, or stepping down,
is not an escalation), and an **ordinary profile edit** on somebody senior —
rank guards removal and lock-out, not a manager correcting an admin's phone
number. Re-sending a status that is already stored is not a change either,
since every edit from the app sends the whole object back.

One thing to know: `trainer` is in the user model's role enum and **not** on
the engine's `ROLE_CHAIN`, so nobody but a master can delete, demote or block
a trainer. That is the safe direction to fail in — a refusal is visible, and
treating an unrankable role as junior would not be — but it is a gap between
two lists that should agree.

Covered by `features/users/userRankGuard.test.js` (18 tests), one per door
plus what must keep working.

`GET /users/online` is deliberately **not** a tool. It reads the socket
manager and filters by nothing, so a tool for it would let a junior see
everybody connected across every company — which no other user tool allows.

`delete_companies` takes a list of ids and retires them in one call through
`POST /companies/bulk-delete`, so a person clearing out several answers **one**
question naming them, not one per company. Nothing is removed: each row gets
`isDeleted: true`. One id out of reach does not cancel the rest — the answer
says what was skipped and why. The assistant has no tool that deletes a company
for good; `DELETE /companies/:id` exists and is not reachable from here.

## Where things are

```
core/ai_agent/                   the runtime (no Express, no Mongoose)
  agentTool.js                   defineTool, ToolCall, ToolOutcome
  agentPolicy.js                 when to ask: modes, risk, allowances
  agentAttachment.js             files, as keys the model may name
  toolRegistry.js                the catalogue
  agentPrompt.js                 the system prompt and the contract
  agentResponseParser.js         text → AgentDecision
  agentRunner.js                 the loop
  agentProvider.js               the one-method model interface
  agentMessage.js                the transcript's own message shape
  providers/                     the models, chosen by AI_PROVIDER
    bmAiServiceProvider.js         the AI chat service in its own project
    openAiCompatibleProvider.js    chat-completions: hosted or on this server
    scriptedProvider.js            canned replies, for tests
    providerFactory.js             the swap

features/ai_assistant/
  aiAssistantRoute.js            the HTTP surface
  aiAssistantService.js          conversation + turn: the only file that
                                 knows about both halves
  aiAssistantValidator.js        request shape
  aiChatModel.js                 a conversation, and its pending write
  aiMessageModel.js              one line, stored once for two readers
  tools/                         what the assistant can do
```

## Tests

```
npm run test:ai
```

156 tests, no database and no model: the loop runs against a scripted provider,
and the providers against a fake HTTP client, so what is asserted is the
contract — what goes on the wire, what is read back, what a write does before
it is confirmed, when it asks and when it does not, what a file key does and
does not reach, and who is refused what.

## The client is a client

Worth stating because it was once not true. The Flutter app briefly ran an
agent of its own — a system prompt, a tool catalogue and a ReAct loop — and
sent the whole thing into this endpoint's `message` field. This service read
it as the user's turn, prepended its own system prompt, and asked the model to
follow two sets of instructions at once. What came back was the sort of thing
a model says when it has stopped following either: a one-word `"reply":
"ChatGPT"` where an answer should have been.

There is one agent, and it is here. A client sends a sentence and renders the
answer.

## Navigating

`open_screen` is the one tool whose work this process cannot do: the screens
are in the client. So it does not navigate — it names a destination, and the
answer carries that name as `navigate`:

```json
{"type": "text", "reply": "Taking you to the companies.", "navigate": "companies"}
```

Keys, never routes. A route belongs to the client's router and changes when
that changes; a key is a name both sides agreed on, so the client can
re-organise its routing without a release here. A client that does not know a
key does nothing — the answer has already said in words where the person was
being taken.

Only a step that **succeeded** sets `navigate`. A screen the caller may not
open is refused, and a refused `open_screen` must not move anybody.
