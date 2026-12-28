# AI Assistant

It calls itself **BM Agent**, the assistant of BM (Business Management). The
name and the rest of who it is are in `DEFAULT_PERSONA`, and the name is said
again in every turn's reminder, because a model behind a chat page has a name
of its own to fall back on.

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
| `GET /api/v1/ai/memory` | What the assistant remembers about the caller. `?kind=entity`, `fact` or `skill` narrows it. |
| `DELETE /api/v1/ai/memory/:id` | Forget one memory. |
| `DELETE /api/v1/ai/memory` | Forget all of it. Nothing in the application itself is deleted. |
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

## The account it is signed in to

`bm_ai` answers through a ChatGPT browser in the other project, and voice typing
there needs an account. A **master** signs it in from the account button in the
app: ChatGPT's own page opens inside the app, and only the session that results
is sent. No password passes through this server, and the session is not stored
or logged here.

| | |
|---|---|
| `GET /ai/account` | who is signed in, and which page to sign in on |
| `PUT /ai/account` | `{"cookies": [{"name", "value", "domain"}]}` |
| `DELETE /ai/account` | sign out |

A new account replaces the old one only after ChatGPT has accepted it. The AI
server does not know who is a master, so it answers only this backend, which
sends `AI_SERVICE_KEY`. Put the same long random value in `config.env` on both.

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

A tool with a `confirmation` or a `risk` must also say `writes: true`, and
`defineTool` refuses one that does not. Only a write is ever asked about, so
without it the question is written and never put to anybody.

A tool whose arguments are words that must first become one particular thing —
a name into a chat — can add `prepare`. It runs before the question and returns
either the call with what it found, which is then what is asked about, stored
and run, or a `ToolOutcome` when it cannot be settled. See *WhatsApp*.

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

`attendance` — `check_in`, `register_my_face`†, `list_face_registrations`,
`decide_face_registration`\*, `attendance_status`, `list_attendance`,
`check_in_offline`†, `check_in_with_device`†, `submit_attendance_face`†,
`submit_attendance_location`†, `generate_attendance_qr`\*.

`invitations` — `create_invitation`\*\*, `list_invitations`,
`renew_invitation`\*, `revoke_invitation`\*\*.

`whatsapp` — `list_whatsapp_accounts`, `send_whatsapp_message`\*\*.

`schedule` — `schedule_task`\*\*, `list_scheduled_tasks`, `reschedule_task`\*, `cancel_scheduled_tasks`\*; `reminders` — `remind_me`\*.

`*` changes data, low risk. `**` changes data, high risk. `†` changes data and
stops for the device rather than asking a question — see *Attendance, and steps
only the device can take*.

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
  agentRecall.js                 what one conversation has identified
  agentMemory.js                 what is learned across conversations
  agentFastPath.js               requests answered without the model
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
  aiMemoryModel.js               one thing remembered about one person
  aiMemoryService.js             learning after a turn, recalling before one
  tools/                         what the assistant can do
```

## Tests

```
npm run test:ai
```

The memory's own database tests are skipped unless
`AI_MEMORY_TEST_MONGO_URI` names a local database with "test" in its name.

Over 300 tests, no database and no model: the loop runs against a scripted provider,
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

## Showing a picture

A tool result has three audiences, and until this they were two:

| | goes to | why |
|---|---|---|
| `data` | the model | what it needs to decide the next step |
| `summary` | the transcript | one line a person reads |
| `show` | the client only | what the person should **see** |

`show` is left out of `toJSON()`, which is what the model is given. That is the
whole mechanism behind "show me Acme's logo": `get_company_logo` puts the file
record on `show`, and the model is told only that there is a logo, what it is
called, and not to describe it. The record — replicas, checksum, storage path —
is forty lines of JSON a model can do nothing useful with, and a model that
could read it would start quoting checksums into its replies.

The app renders it with `MyCachedFileView`, the widget the companies screen
already uses, so the logo in a chat and the same logo on that screen are one
picture through one cache. That is why the record is sent rather than a URL
built here.

Every company the model is shown also carries `has_logo`, so "does Acme have a
logo?" is answered from a listing it already has instead of a second call.

## Not looking the same thing up twice

The expensive part of a turn is the round trip to the model — seconds, where a
database query is milliseconds. Two things cut the number of them:

- **A lookup answers the question.** `find_company_by_name` used to return a
  hit and leave the model to call `get_company` for the details. It now returns
  the company in full when the match is decisive (one row, or an exact name
  among near ones), and asks which one is meant when it is not.
- **The conversation remembers what it identified.** The ids a turn resolved
  are kept on the chat (`knownEntities`) and put back into the next turn's
  context under *Already identified in this conversation*, so "and change its
  description" needs no lookup at all. See `core/ai_agent/agentRecall.js` for
  what that is and, more importantly, what it is not: nothing is read from it,
  every call still goes through the service and its permission checks, and a
  stale id fails the way any wrong id fails.

## Memory

`knownEntities` is one conversation's. The memory (`aimemories`) is one
person's, across all of them, and is what makes the tenth conversation shorter
than the first. It holds three kinds of thing:

| kind | what | where it comes from |
|---|---|---|
| `entity` | a name, its id, and what this person calls it | every row a tool identified |
| `fact` | "answer me in Arabic" | only `remember_this`: what the person said themselves |
| `skill` | a kind of request, and the operations that carried it out | every turn that got there |

No model is trained. What is learned is put in front of the model on the turn
it is useful for, so it works the same behind any `AI_PROVIDER`, and survives
changing it.

- **The database has the last word.** A remembered name only says what to look
  up *before* the model is asked. The look-up goes through the same service and
  permission checks as a tool, so a company that was renamed, deleted or put
  out of reach is not offered. Two companies with one name are both offered,
  and the model asks.
- **A lesson has no particulars in it.** "Change the description of \<company>"
  is kept; the name, numbers and anything after a colon or in quotes are not.
  A longer way of doing the same thing never replaces a shorter one.
- **It is per person, and theirs to see and delete**, by asking or over the
  API. Passwords, codes and card numbers are refused.
- **It cannot break a turn.** Reading it has two seconds; past that, or on any
  error, the turn goes on without. Learning happens after the answer is sent.

## Surviving a restart

This server keeps every conversation in the database, so its own restart loses
nothing. The chat service on the other side of `bm_ai` keeps them in browser
tabs and loses them all. So every later message carries two versions of itself:
`message`, and `freshMessage`, which opens with the instructions and a record of
the conversation so far. The service sends the second when it finds the
conversation gone. The person sees neither.

The same provider also passes on what the model was not there for: a request
answered by the fast path, a change the person cancelled, a question whose turn
broke. Those lines are stored with `direct: true`, or found by looking back to
the model's last answer.

## Searching by a name somebody typed

`core/search/textSearch.js`, used by `companyService.getCompanies`. It replaced
`{$regex: search}`, which had three faults, each found by use rather than by
reading:

1. **One regex over the whole string**, so "achievement kingdom" matched only a
   company whose title contains that run of characters. Now every word has to
   appear somewhere in the title or the description, in any order.
2. **Arabic spellings missed each other** — أحمد and احمد, شركة and شركه are the
   same word to everyone but a regex. The marks and the kashida are stripped and
   the equivalent letters match as a class.
3. **What was typed was treated as an expression.** `(` threw, `.*` matched
   every row, and `(a+)+b` was a way to make the query slow. Everything is
   escaped before the letters are expanded — in that order, so a bracket
   somebody typed cannot open a character class.

Matches are then ranked — the thing actually called that, before one that
starts with it, before one that merely mentions it — with ties left in the
order they came, so the same question does not answer differently twice.

Scope still applies first: a user with a permission on one company sees that
company, and a search that finds nothing for them may find plenty for someone
else. A master is not exempt — a master **with** a company permission is scoped
by it like anybody else.

## Invitations

Four tools: `create_invitation`, `list_invitations`, `renew_invitation`,
`revoke_invitation`. The first takes the company **by name** — there is no
lookup call before it — along with the role, the employee type, the jobs and
how many days it should last, and answers with the registration **code and
link**. Both, because a link does not always survive being forwarded and a
code can be read down a phone.

The link is built on the server (`core/invitations/invitationLink.js`) and
matches the shape the app's own `InvitationLink` parses back:

```
https://bm.com/register?code=FA40C92D
```

`INVITATION_LINK_BASE_URL` overrides the host; unset, it is the host the app
ships with, so an install that never sets it keeps working.

Revoking sets `status: "revoked"` and deletes nothing. An accepted invitation
is refused outright: the row is what links that account to its company
(`core/access/companyResolver.js`), so revoking it would cut somebody off from
the company they joined. The tool says to block or remove the account instead.

### The hole this closed

`authService.registerUser` copies an invitation's `role` and `permissions`
straight onto the account it creates. **Nothing checked who wrote the
invitation** — `invitationRoute` asked for a token and no more. So any
authenticated user could:

1. `POST /invitations` with `role: "master"` and every grant,
2. register a second account with the code it returned,
3. and come back as a master.

The ceiling was on *changing* a role (`sanitizeUserWrite`) and not on *handing
one out*, and an invitation is how you hand one out. `core/access/invitationGuard.js`
now applies the same ceiling to both:

| | checked |
|---|---|
| `POST /invitations` | the role is below the author's; the grants are ones the author holds |
| `PUT /invitations/:id` | the same, **plus** the stored invitation's own role |
| `DELETE /invitations/:id` | the stored invitation's role |

The second row is the subtle one. A renewal sends only `{ expiredAt }`, so it
grants nothing and passes every role check there is — a junior could keep a
master invitation alive indefinitely while granting nothing at all.
`assertMayTouchInvitation` is what closes that.

Scope — *which company* you may invite into — stays behind `ACCESS_ENFORCE`
like every other scope check, because with enforcement off most accounts carry
no grants and the app's own invitation form has to keep working. The role
ceiling is **not** behind it: that is the difference between inviting a junior
and minting a master, and it was never meant to be optional.

## WhatsApp

`send_whatsapp_message` takes who it is for as the person said it — a name or a
phone number — and the text. It finds the chat itself, so there is no lookup
call before it. Text only.

The linked phones live in the service on port 6060, not here
(`features/whatsapp` in this project is an older session manager the app does
not use). `features/whatsapp/whatsappServiceClient.js` calls it at
`WHATSAPP_SERVICE_BASE_URL`, which defaults to `AI_SERVICE_BASE_URL`.

- **As the caller.** Each call forwards the caller's own bearer token, so the
  service applies its own ownership and sharing rules. Both servers must share
  `JWT_SECRET`. The token is used for the turn and is never stored, logged or
  put in a prompt.
- **Resolved before it is asked.** The question names the person, their number,
  the account it goes from and the exact words. The chat that was found is
  stored with the pending call, and approving sends to that one — the name is
  not looked up a second time.
- **Never a guess.** Several matches come back as a question in every mode,
  including `never`. If nobody on WhatsApp has the name, employees the caller
  may see are tried by their phone number.
- **Uncertain is not failed.** A send that timed out may have gone. It is
  reported that way and not retried.

## Doing it later

`schedule_task` takes the name of another operation, its parameters, and a time:
`in_minutes`, or `run_at` in the user's local time, with an optional repeat. So
every operation that changes something can be scheduled, except those that need
a file, a device step, or are themselves about scheduling.

Names are worked out and the question is asked when the task is **made**: nobody
is there to be asked when it runs. The question carries the other operation's
own question, and what runs is exactly what it named. "Allow always" covers that
one operation when scheduled, not scheduling as a whole.

`list_scheduled_tasks`, `reschedule_task` and `cancel_scheduled_tasks` manage
them. `remind_me` sends the person a notification, and is there to be scheduled.

The client sends `timeZone` (`"+02:00"` or `"Africa/Cairo"`) with `/message` and
`/confirm`. The local time goes to the model on every turn, because a provider
that keeps the conversation only sees the context once.

The timer and the saved tasks are in `features/scheduled_tasks`; see its README.

## Answering without asking the model

"Show me the BM logo" used to cost three round trips: `find_company_by_name`,
then all seventeen companies, then the logo. Three questions put to a model
across the network to answer one the database could answer alone.

Two things were wrong, and only one of them was the model's doing.

**The tool descriptions pointed the wrong way.** `list_companies` said, in its
own description, "use this … to find a company id by name". The model did
exactly as it was told. `get_company_logo` and `find_company_by_name` both take
a name and search for it themselves, and now say so; `list_companies` now says
plainly not to use it for that.

**And a plain request should not need a model at all.** The user sends the
backend a sentence; when the sentence is unmistakable, the backend just does
the thing. `core/ai_agent/agentFastPath.js` matches a few phrasings in English
and Arabic and runs the tool directly — **zero** model round trips.

What keeps that safe is narrow, and none of it is a tuning parameter:

- **Reads only.** A sentence opening with a verb that changes something never
  reaches the fast path. "Create a company called Logo" ends in the word
  "logo" and matched the logo pattern until that rule existed. A wrong answer
  can be corrected; a thing created by a regular expression cannot.
- **A miss is free.** No match returns null and the turn goes to the model
  exactly as before, so this can only ever skip work, never change an answer.
- **Same gate, same actor.** It runs the tool through the registry with the
  run's own actor, so what it can reach is what the model could have reached.
- **Anything other than a plain answer goes to the model.** No company
  matched, several matched, or the company has no logo — those are the start
  of a conversation, and the observation is already in the transcript, so the
  model picks up from the result rather than fetching it again.

One trap worth recording: a word boundary in JavaScript is defined against
`\w`, which is ASCII. `اعمل\b` never matches after an Arabic letter, so for a
while every Arabic verb in the exclusion list was dead and "اعمل شركة اسمها
لوجو" was fast-pathed. It is `(?!\p{L})` now.

It answers three things today: a company's logo, the list of all companies, and
how many there are. A list with any condition on it ("in Cairo", "with no
logo") goes to the model.

## Attendance, and steps only the device can take

### `check_in` drives it, not the model

The order of the steps is fixed, so nothing asks a model for it. "حضرني" or
"check me in" runs `check_in` straight away (`core/ai_agent/attendancePhrases.js`
reads the request), and each tool's outcome names the call that follows it:

- `next: { tool, arguments }` — what comes next, when there is nothing to decide;
- `say: { en, ar }` — what to tell the person.

`AgentRunner._follow` goes on by those two. Every call it makes still meets the
gate, the validation, `prepare`, and the stop for the device.

| Where they are | What happens |
|---|---|
| Nothing recorded, place not said | Asked: office or outside |
| Office, on a phone / on a computer | Scan the code / use the enrolled machine |
| Face needed, not registered or rejected | `register_my_face` opens the camera and sends the request |
| Face needed, awaiting approval | Told so, and that it is not recorded yet |
| Face needed, on a computer | Told to carry on from the phone |
| Face approved | Face scan, then location, then done |

A master may approve their own face, and is asked right after registering it.
Anybody else needs a second person: a master, the company's creator, or whoever
holds `attendance: update` (the "Attendance approver" preset). An approver uses `list_face_registrations` and
`decide_face_registration`; a master sees every company's requests.

The client sends `platform` ("android", "windows"...) with `/ai/message` and
`/ai/confirm`, and answers a `face_enroll` step with
`{ "enrolled": true, "photo": {...} }` after enrolling the photo with the face
service.

If the model answers that a tool "is not available" when none failed, the runner
sends that back to it once instead of showing it.

Checking in is three things, and this process can do none of them. The office
code is on a wall, the face is in front of a phone, the location is a radio
reading. So the assistant does not record attendance on the model's say-so; it
**drives the flow** and stops at each step that needs the device.

### The flow

The three verifications refine one record, which is why `verificationMethod`
reads as a position rather than a label:

```
offline (phone)    check_in_offline (qr) ─────┐
offline (desktop)  check_in_with_device ──────┼──▶ submit_attendance_face ──▶ submit_attendance_location
online                                        ┘    (face)                     (location)
```

`attendance_status` returns that position already worked out, as `next_step`.
It exists because the order is the one thing a model cannot read off a record
and gets wrong in both directions — asking for a scan after a scan, or skipping
to the end. One call answers "where do I stand", "offline or online" and "what
now" together.

It also carries the **face gate**: whether an approver has accepted this
person's face registration, and if not, which of the three states they are in.
That belongs in the status rather than in a failed write, because "your
registration is still awaiting approval" is something to say before the camera
opens, not after somebody has photographed their own face.

### Why the model never sees a QR token

A model asked for a QR token will write one. Not maliciously — filling
parameters is its job — and a plausible hex string is exactly what it would
produce. That string would then go to the lookup that decides whether somebody
was in the building.

The fix is not to instruct it not to. A parameter of type `PARAM_TYPES.DEVICE`
is **left out of the catalogue entirely**: `describeTool` omits it, so there is
no field to fill, and a model that writes one anyway is told "unknown
parameter" and tries again without it. Whether it has been collected is the
runner's question, asked just before the handler runs.

The value a handler receives came from the client or it does not exist.

### The suspension

A tool with an unfilled device step stops the turn, exactly as an upload does,
and for the same reason: the value is not here and nothing in this process can
fetch it. **Whatever the confirmation mode says** — under `never`, under a
standing `allowAlways`, under anything. Running regardless would mean failing
with "no code was scanned" however many times it was tried.

It is not a confirmation, though it travels the same way. The person is not
being asked whether to proceed; scanning the code *is* proceeding. So the
answer comes back as its own type:

```jsonc
{
  "type": "collect_request",
  "confirmation": null,
  "collect": {
    "confirmationId": "…",
    "tool": "check_in_offline",
    "message": "Scan the attendance code posted at the office.",
    "steps": [
      { "parameter": "qr_token", "kind": "qr_token", "prompt": "Scan the …" }
    ]
  }
}
```

and is answered through `POST /ai/confirm` with `values`, keyed by parameter:

```jsonc
{ "chatId": "…", "confirmationId": "…", "values": { "qr_token": "a1b2c3…" } }
```

**A completed set of steps is itself the approval**, so no `approved` is
needed beside it — and a *partial* set is not an approval at all, because a
client that sent one of two steps has not finished and an unfinished scan is
not a go-ahead.

`kind` is a name both sides agreed on, never a route or a widget: `qr_token`,
`face_scan`, `location`, `device_identity`. The client maps each to whatever it
uses today and can change that freely.

### Two whitelists, not one

`pendingAction.collect` is stored on the chat for the same reason
`pendingAction.attachments` is, and does the same job at answering time: it is
the list of parameters an answer may fill. A value for anything else is not
accepted. Then each value is read through **its own kind's reader**, which
builds the result field by field rather than passing an object through — so
`userId`, `companyId`, `verified` and anything else are not dropped so much as
never copied.

A face scan, for instance, keeps exactly `similarity` and `photo`, and refuses
a score outside 0–1. The service behind it re-checks the registration approval
and the score floor regardless, so a flattering number does not get past it
either.

### The desktop: the enrolled machine instead of a code

A desktop has no camera, so there is no code for it to scan. Three answers were
possible and only one of them is good:

| | proves whose | proves where | can be forwarded |
|---|---|---|---|
| typing the code in | no | weakly | **yes** — read out over the phone |
| geofence on a PC | no | address-derived: hundreds of metres, or a VPN away | n/a |
| **enrolled device** | **yes**, cryptographically | the company's own machine | **no** — it holds a secret |

`features/device_control` already makes a machine an authentication principal:
a record tied to one company and one employee, holding a bcrypt-hashed secret
handed out once, with `credentialVersion` rotated on re-enrollment. That cannot
be sent to a friend in a chat message, which a photograph of a QR code can.

So `check_in_with_device` collects `device_identity` and
`features/attendance/deviceCheckInGuard.js` checks it: enrolled, to **this**
employee, in **this** company, `active`, and seen within
`ATTENDANCE_DEVICE_FRESHNESS_HOURS` (12 by default — a machine that has not
synced for days is switched off, and whatever is checking in is not it). The
employee comes from the verified token and the company from the user's own
relationships, so a device id is only ever usable by the person it was enrolled
for.

**What it does not prove**, said plainly: that the laptop is in the building. An
enrolled laptop carried home is still an enrolled laptop. The row therefore
records `verificationMethod: "device"` — its own value, not `qr`'s — so nobody
reading an attendance list later has to wonder which proof was behind it.

Tying it to the office *network* as well, by registering an address the request
must arrive from, is the piece that would prove the building. It is deliberately
not here: it needs an office address somebody has to configure and `trust proxy`
set on the app, and that is a deployment decision rather than a default.

### Minting the office code

`generate_attendance_qr` creates the token employees scan. Whoever can mint one
decides who counts as having been at the office, so the tool is gated on the
authority Attendance already uses for its own decisions —
`canApproveForCompany`: an `attendance:update` grant on the company, being its
creator, or master.

That gate is **not** staged behind `ACCESS_ENFORCE`, which is otherwise the
rule here. `ACCESS_ENFORCE` stages *scope* — which company's rows you may touch
— and the assistant stages it with the routes, because being stricter than the
route would be a second set of rules. This is not scope. `POST /attendance/qr`
has no check at all: not a staged-off one, a missing one, marked `TODO` in the
route. Staging with it would mean minting office codes for anybody with an
account.

**So the route is still open.** Any authenticated user can `POST
/attendance/qr`, mint a code, and check themselves in as QR-verified from
anywhere. The assistant refuses; the route does not. Closing it would change
what the app's own code-generator screen allows, which is not this feature's
decision to make.
