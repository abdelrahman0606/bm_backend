# Scheduled tasks

Something to be done later, once or again and again. The app, another service
and the AI agent all use the same API and the same saved tasks.

## How it waits

There is **one timer**, not one per task. It is set to the earliest task in the
database and sleeps until then.

| What happens | What it does |
|---|---|
| The timer goes off | Runs what is due, then sets itself to the next task |
| A new task is due **later** than the timer | Nothing: no query, no timer |
| A new task is due **sooner** | Moves the timer to it |
| The server restarts | Reads the earliest task and sets the timer again |

It also looks once every five minutes whatever happens, for a task saved by
another server. Up to five tasks run at once.

## A task

```json
{
  "title": "Tell Ahmed",
  "delaySeconds": 300,
  "action": { "type": "agent_tool", "tool": "send_whatsapp_message",
              "arguments": { "to": "Ahmed Ali", "message": "On my way" } }
}
```

**When:** `delaySeconds`, or `runAt` (`"2026-12-25T09:00"`, read in `timeZone`).

**Again:** `repeat`: `{ "unit": "week", "interval": 1, "weekdays": ["sun", "wed"],
"until": null, "maxRuns": null }`. Units are `minute` (5 at least), `hour`,
`day`, `week`, `month`. "Every day at nine" stays at nine when the clocks change.

**What:** `action.type` is one of

| Type | Does | Needs |
|---|---|---|
| `api_call` | Calls one of our own endpoints | `method`, `path`, and optionally `service` (`bm` or `whatsapp`), `query`, `body` |
| `agent_tool` | Anything the AI agent can do that changes something | `tool`, `arguments` |

The saved task carries the endpoint or operation in `action.name` and
`create`, `update`, `delete`, `read` or `run` in `action.operation`.

`api_call` takes a path, never an address, so a task cannot make this server
call somewhere else. The body is saved as it is: do not put a password in it.

## The API

`/api/v1/scheduled-tasks`, behind the user token. Everybody sees only their own.

| | |
|---|---|
| `POST /` | Make one |
| `GET /?status=scheduled,paused` | List |
| `GET /:id` | One, with its last 20 runs |
| `PATCH /:id` | New `title`, time or `repeat` |
| `DELETE /:id` | Cancel (kept, marked `cancelled`) |
| `POST /:id/pause`, `/resume`, `/run` | |

## Who it runs as

The person who made it, **as they are when it runs**. Their role is read again,
the permission is asked again, and a blocked or inactive account runs nothing.
No token is saved: a five-minute one is made for each run.

## When it goes wrong

| Result | Meaning | Tried again |
|---|---|---|
| `failed` | It was refused, or never arrived | Only if nothing was changed: after 1, 5, 15 minutes, up to `maxAttempts` (3) |
| `uncertain` | It may have been done: no answer, or the server stopped in the middle | Never. A message sent twice is worse |
| `missed` | More than `graceMinutes` (60) late | No |

Two servers never run the same task: each run is claimed in the database first.
A repeating task that fails five runs in a row is paused. The person gets a
notification for a one-off, and for anything that went wrong.

## Settings

| `config.env` | |
|---|---|
| `SCHEDULER_TIMEZONE` | For a client that sends no zone, e.g. `Africa/Cairo`. Set it on the server, whose own clock is probably UTC |
| `SCHEDULER_GROUP` | Servers in one group share tasks. Defaults to `NODE_ENV`, so a development machine on the live database does not run the live server's tasks |
| `SCHEDULER_DISABLED=true` | Runs nothing here, and refuses new tasks |

## Adding a kind of task

A module in `actions/` with `type`, `prepare(input, identity)` and
`run({ payload, identity })`, a line in `actions/index.js`, and its type in
`ACTION_TYPES`. The timer, repeats, retries and API are shared.

A new AI tool needs nothing: `agent_tool` can already run it.

## Tests

`npm run test:scheduler`. The ones that need MongoDB are skipped unless
`SCHEDULER_TEST_MONGO_URI` names a local database with `test` in its name.
