---
title: Schedule AI agent cron jobs in TypeScript
description: Run AI agents on a cron schedule with defineCron, create jobs dynamically from the SDK, deliver outputs to chat channels or let agents schedule work.
sidebar_label: Scheduling
---

# Scheduling

Run an agent on a schedule with a cron job. Declare it in code, create it at runtime from the SDK, or let the agent schedule its own work.

## Declare a cron job

```ts title="broods/index.ts"
import { defineAgent, defineCron, env } from "broods";

export const maintainer = defineAgent({
  name: "maintainer",
  provider: { openai: { apiKey: env("OPENAI_API_KEY") } },
  model: { provider: "openai", modelId: "gpt-5.5" },
});

export const dailyDigest = defineCron({
  name: "daily-digest",
  agent: maintainer,
  input: "Summarize yesterday's activity.",
  scheduleExpression: "cron(0 9 * * ? *)",
  timezone: "Europe/Amsterdam",
});
```

Use `events` instead of `input` for images or several messages:

```ts
events: [{ role: "user", content: [{ type: "text", text: "Check status." }] }],
```

A cron job belongs to the stage of the agent it targets, so each stage can have its own `daily-digest`.

## Schedule expressions

| Cadence                 | Expression                |
| ----------------------- | ------------------------- |
| Every hour              | `rate(1 hour)`            |
| Every Monday 09:00      | `cron(0 9 ? * MON *)`     |
| 1st of each month 08:00 | `cron(0 8 1 * ? *)`       |
| Yearly, Jan 1 09:00     | `cron(0 9 1 1 ? *)`       |
| Once                    | `at(2027-01-01T09:00:00)` |

The cron form is `cron(minutes hours day-of-month month day-of-week year)`. One of day-of-month and day-of-week may be `?`, and year must be `*`. `L`, `W`, `#` and pinned years are rejected.

`timezone` is an IANA name and handles daylight saving. Without it, schedules run in UTC.

A one-time `at(...)` job deletes itself, and its run history, once its run finishes. Read its result from the conversation, not the job. Recurring jobs live until you delete them.

On broods.app an organization on Hobby can have 1,000 scheduled jobs, paused ones included. Pro and a self-hosted Broods have no limit.

## Where the answer goes

`conversationKey` decides which conversation the run continues:

- Give the key of an existing channel conversation, such as a Slack thread the agent already answered in, and the run continues that conversation with the same channel rules. The reply goes to that thread.
- Any other key, including the default `cron:<cronId>`, gives the run its own conversation. Read the result through the run status API. Nothing is posted unless the agent sends it: a job with no `conversationKey`, or with `context: "inherited"`, on an agent with a channel, gets [`send-message`](../channels/index.md).

A run that fires while its conversation is busy is skipped and recorded as failed. So is a run whose worker died. A run that stops for an approval stays `started` until someone answers it, then records that turn's result; one nobody answers within 7 days is recorded as failed. On Deep Agents and OpenCode, later runs in the same conversation are refused while the approval waits, for at most a day. In a channel conversation nobody can answer it, so there the next message or run gives the waiting turn up.

## Let a job read a chat

By default a job either runs inside a conversation or knows nothing about it. With `context: "inherited"` it runs on its own, starting from a copy of the conversation `conversationKey` names:

```ts title="broods/index.ts"
export const morningCheck = defineCron({
  name: "morning-check",
  agent: maintainer,
  conversationKey: "tg:123456789",
  context: "inherited",
  input: "List what is still open. Use send-message if something is due today.",
  scheduleExpression: "cron(0 8 * * ? *)",
});
```

| `context`         | The job sees                                                               | Its answer goes                                                                     |
| ----------------- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `"new"` (default) | The history of the conversation it runs in                                 | To that conversation                                                                |
| `"inherited"`     | What the chat's agent would see now: its latest summary and newer messages | To the run status API. The chat stays as it is unless the job calls `send-message`. |

- Every run starts from a fresh copy in a conversation of its own, so it does not see the job's earlier runs, and two runs of one job can overlap.
- The chat is read, not duplicated. A run that waits for an approval reads it again when it resumes, so if the chat was cleared meanwhile, the run loses it too. What a long run already summarized for itself stays with the run.
- Each run pays to read the chat again. A 65,000-token chat costs 65,000 input tokens per run, on the job's own `model`, before it does anything. Keep frequent jobs on `"new"`.
- The job keeps its own `model` and `tools`, and the agent's own config. The chat's [channel record](../channels/channel-records.md) does not apply.
- Everyone who can write in the chat can influence the job, so give it only the tools it needs.
- A chat that holds a sensitive tool's content hides the content of the job's traces too.
- `conversationKey` is required. A run fails when that conversation does not exist. An agent with a [`harness`](../reference/configuration.md) cannot use it.

## What the agent sees

A scheduled run starts with a note before the instructions. It names the task, the schedule and timezone, when it fired, when it was created, whether it fires again, and that nobody is waiting for a reply. In traces the run is labelled `cron`.

Scheduled runs never get the scheduling tools below, so a task cannot reschedule itself by reading its own instructions.

## Manage jobs at runtime

Cron jobs are config, so managing them needs the account key, not the runtime key. Use `BroodsAccountClient` from a backend:

```ts
import { BroodsAccountClient } from "broods/account";
import { api } from "./broods/_generated/api";

const account = new BroodsAccountClient(); // reads BROODS_ACCOUNT_SECRET

const cron = await account.createCron({
  name: "weekly-digest",
  agentId: api.agents.maintainer.id,
  input: "Summarize this week.",
  scheduleExpression: "cron(0 9 ? * MON *)",
  timezone: "Europe/Amsterdam",
});

await account.updateCron(cron.cronId, { status: "paused" });
const runs = await account.listCronRuns(cron.cronId, { limit: 10 });
await account.deleteCron(cron.cronId); // deletes its run history too
```

Jobs report `status`, `lastInvokedAt`, `lastStatus` and `lastError`. Paused jobs are skipped. A disabled account's jobs do not run either, and `lastError` shows the latest miss. Once the account is active, repeating jobs run again at their next time. A one-time job that was missed is paused: resume it to run it at once, or delete it. The same operations are on `/v1/crons`. See the [API reference](/api-reference).

## Let the agent schedule work

```ts
export const assistant = defineAgent({
  name: "assistant",
  scheduler: { enabled: true },
});
```

This is off by default, because a scheduled task starts billable runs long after the request. Turning it on gives the agent four tools and a clock with the current UTC time on every run:

| Tool              | Input                                                                   | Does                                                      |
| ----------------- | ----------------------------------------------------------------------- | --------------------------------------------------------- |
| `schedule`        | `name`, `instructions`, `schedule`, `timezone?`                         | Creates a job for this agent in this conversation         |
| `list_schedules`  | none                                                                    | Lists this agent's jobs                                   |
| `update_schedule` | `cronId`, `name?`, `instructions?`, `schedule?`, `timezone?`, `status?` | Changes only the given fields. `status: "paused"` pauses. |
| `cancel_schedule` | `cronId`                                                                | Deletes the job and its history                           |

An agent can only schedule itself and only manage its own jobs. A job answers in the conversation that created it, so "summarize every morning" asked in Slack is answered in that Slack thread. Instructions can only be changed from that same conversation, and never on an inherited job. Renaming, retiming and pausing work from anywhere.

These are ordinary cron jobs. They show on the dashboard scheduler page, where changing them needs the org admin role. Withhold a tool in one channel with `denyTools` on its [channel record](../channels/channel-records.md).

The [`cron` demo](https://github.com/beeblastco/broods/tree/dev/packages/demos/cron) is a runnable example.
