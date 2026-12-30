---
title: TypeScript SDK reference for Broods AI agents
description: Use BroodsClient, WebSocketClient, BroodsAccountClient and registerBroodsTools from the broods TypeScript SDK to run, steer and manage agents.
sidebar_label: TypeScript SDK
---

# TypeScript SDK reference

The `broods` package ships three clients:

| Client                | Import           | Credential                  | Use it to                                    |
| --------------------- | ---------------- | --------------------------- | -------------------------------------------- |
| `BroodsClient`        | `broods`         | Runtime key                 | Run agents over HTTP and SSE                 |
| `WebSocketClient`     | `broods`         | Runtime key                 | Run and steer agents over one socket         |
| `BroodsAccountClient` | `broods/account` | Account key or role session | Create and change config while your app runs |

`broods/mcp` exports one more function, [`registerBroodsTools`](#mcp-tools-on-your-own-server). Deploying, deploy history and hand changes have no SDK client: use the [CLI](cli.md), or read deploys and hand changes over the [HTTP API](/api-reference).

There is no Python SDK yet. Call the [HTTP API](http-api.md) directly.

## Install

```bash
bun add broods     # or: npm install broods
```

`ai` is the Vercel AI SDK and a peer dependency. npm and bun install it for you. On a package manager that skips peers, add it yourself, or valid agent configs fail to compile.

## Generated references

`broods dev` and `broods deploy` write typed references to `broods/_generated/api.ts`. The folder is empty until the first sync.

```ts
import { api } from "./broods/_generated/api";

api.agents.myAgent; // AgentReference: id, project, stage, endpoint
api.channels.myTelegram; // ChannelReference: type, agent, webhook path
api.workspaces.notes; // workspace id
api.sandboxes.lambda; // sandbox id
```

Pass an `AgentReference` to the client. It carries the routing metadata, and the gateway rejects a reference whose scope does not match the key.

## BroodsClient

```ts
import { BroodsClient, signUserToken } from "broods";

const client = new BroodsClient({
  userToken: await signUserToken({ userId: "me" }),
});
```

| Option      | Default                                                                               |
| ----------- | ------------------------------------------------------------------------------------- |
| `apiKey`    | The runtime key. `BROODS_API_KEY`, loaded from `.env` and `.env.local`                |
| `baseUrl`   | `BROODS_BASE_URL`, then `BROODS_HOST`, then `https://gateway.broods.app`              |
| `host`      | Hostname form of `baseUrl`. `gateway.broods.app` becomes `https://gateway.broods.app` |
| `userToken` | None. The signed-in user's token, or a function that returns a fresh one per call     |
| `fetch`     | Global `fetch`                                                                        |

The runtime key, `bsk_...`, is scoped to one project and stage. It reaches only agents with `publicAccess: true` in that stage.

### User tokens

An agent created now requires a user token beside the runtime key, so a visitor cannot read or steer another user's conversation by guessing its key. Sign one on your server with the stage's signing secret, and hand it to the client.

```ts
import { signUserToken } from "broods";

const token = await signUserToken({ userId: "user_123" });
```

| Field           | Default                                                                   |
| --------------- | ------------------------------------------------------------------------- |
| `userId`        | Required. Your id for the user. Letters, digits and `._@+=-`, 128 at most |
| `conversations` | Any key. Or the only conversation keys this user may use                  |
| `credential`    | None. The user's own bearer, sent to hosted MCP servers only              |
| `ttlMs`         | 10 minutes. 60 at most                                                    |
| `secret`        | `BROODS_USER_TOKEN_SECRET`, which `broods dev` and `deploy` write         |

Never call `signUserToken` in a browser: the signing secret speaks for every user of the stage. Conversation keys and event ids come back under the user, as `bsu:<userId>:<key>`; pass either form back. See [Users behind the runtime key](../guides/security.md#users-behind-the-runtime-key).

### Methods

| Method                                         | Returns                           | What it does                                                                 |
| ---------------------------------------------- | --------------------------------- | ---------------------------------------------------------------------------- |
| `run(agent, input)`                            | `{ text, events, output }`        | Streams a run and collects the text, parts and structured output             |
| `stream(agent, input)`                         | `AsyncGenerator<AgentStreamPart>` | Yields AI SDK stream parts, plus `structured-output`, as they arrive         |
| `runAsync(agent, input)`                       | `AsyncAgentRun`                   | Starts a background run, returns `runId` and `statusUrl`                     |
| `continue(agent, { conversationKey })`         | `AsyncAgentRun`                   | Re-enters a run that stopped on the step cap or a provider fault             |
| `answer(agent, { conversationKey, answers })`  | `AnswersAccepted`                 | Answers an `awaiting_input` run's prompts; the run resumes in the background |
| `getAsyncStatus(runOrUrl)`                     | `AsyncStatus`                     | One status snapshot. `{ status: "not_found" }` on 404                        |
| `waitForAsyncStatus(runOrUrl, options)`        | `AsyncStatus`                     | Polls until a settled status or timeout                                      |
| `stopRun({ runId })`                           | `{ runId, stopping, status }`     | Stops a run at its next model step. Also takes `{ agentId, eventId }`        |
| `agent(ref)`                                   | `AgentHandle`                     | Binds `run`, `stream`, `runAsync`, `continue`, `answer` to one agent         |
| `channelWebhookUrl(ref)`                       | `string`                          | Webhook URL for a generated channel reference                                |
| `accountWebhookUrl(accountId, type)`           | `string`                          | Production webhook URL for a channel type                                    |
| `stageWebhookUrl(accountId, endpointId, type)` | `string`                          | Webhook URL pinned to one non-production stage                               |

Without generated references, `run`, `stream`, `runAsync`, `continue` and `answer` also take one object with an `agentId` in it, and `agent(name, agentId)` binds an id.

`AsyncAgentRun` has `runId`, `eventId`, `statusUrl`, `conversationKey`, `poll()` and `wait(options)`. `wait` and `waitForAsyncStatus` take `intervalMs`, default 2000, `timeoutMs`, default 180000, and `signal`, and return on `completed`, `failed`, `expired`, `awaiting_approval`, `awaiting_input` or `not_found`. The API key only goes to the origin of the client's `baseUrl`: a run is polled there by its run id, and a status URL on another origin throws. When core's public URL differs from your `baseUrl`, pass the run id.

```ts
const result = await client.run(api.agents.myAgent, { input: "Hello" });

for await (const part of client.stream(api.agents.myAgent, {
  input: "Tell me a story.",
})) {
  if (part.type === "text-delta") process.stdout.write(part.text);
}

const job = await client.runAsync(api.agents.myAgent, {
  input: "Write the report.",
});
const status = await job.wait({ timeoutMs: 300_000 });
```

### Run input

Pass exactly one of `input` or `events`.

| Field             | Description                                                                                                                                                                                                                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `input`           | One user text message                                                                                                                                                                                                                                                                            |
| `events`          | AI SDK model messages, for images, files, tool approval responses                                                                                                                                                                                                                                |
| `conversationKey` | Conversation to continue. Omit for a new one                                                                                                                                                                                                                                                     |
| `eventId`         | Correlation id. Generated when omitted                                                                                                                                                                                                                                                           |
| `idempotencyKey`  | Retry identity within the conversation. Defaults to `eventId`, bound for 7 days                                                                                                                                                                                                                  |
| `mode`            | What to do when the conversation is busy. `steer` is the default, then `followup`, `collect`, `reject`                                                                                                                                                                                           |
| `system`          | One-turn system message or messages, not persisted                                                                                                                                                                                                                                               |
| `model`           | Per-run call settings such as `temperature`, `maxOutputTokens`, `reasoning`, `providerOptions`                                                                                                                                                                                                   |
| `tools`           | Per-run tool limits: `activeTools`, `denyTools`, `needsApproval` and `requireHook`, each a list of tool names                                                                                                                                                                                    |
| `signal`          | `AbortSignal`. On `run` and `stream`, aborting closes the stream and core fails the run when it next writes a frame, so a running tool call finishes first. On `runAsync` it cancels only the request: a run core already accepted keeps going, so pass an `eventId` and retry with the same one |

Runs and `defineCron` accept `model` and `tools`. When the agent has an enforcing policy, a provider or model ID change, tool limits or any scheduled override need an `agent.invoke` allow rule that matches; a plain run is refused only by a matching deny. Keep credentials and output contracts on the agent. With a runtime or scoped key, `system`, `tools` and `model` need `allowRunOverrides: true` on the agent, or the run fails with `403 run_overrides_disabled`.

Check `trigger` on invocation and tool calls for `channel`, `direct` or `cron`. For scheduled work check both `cronName` and `cronManagedBy` (set to `cli` for project schedules). On direct or scheduled invocation, conditions can inspect `override.model.modelId`, `override.model.provider`, `override.tools.activeTools`, `override.hasModel`, `override.hasTools` and `override.hasSystem`. A broad allow also allows selection, so scope the rule to approved values.

`tools: { activeTools: ["read"], needsApproval: ["read"] }` keeps only an already available read tool and requests approval. An empty active list removes all tools. Agent and channel denials still apply. Requests with model or tool changes run separately when a turn is busy.

```ts
await client.run(api.agents.myAgent, {
  events: [
    {
      role: "user",
      content: [
        { type: "text", text: "What is in this image?" },
        { type: "image", image: "data:image/png;base64,iVBORw0KGgo..." },
      ],
    },
  ],
  model: { temperature: 0.3, reasoning: "high" },
});
```

### Stream parts

`stream` yields `AgentStreamPart` values: the AI SDK `TextStreamPart` types such as `text-delta`, `reasoning-delta`, `tool-call`, `tool-result`, `finish`, `error` and the rest, plus `{ type: "structured-output", output }` at the end of a run whose agent sets `model.output`. An `error` part throws. Closing the stream before the run finishes aborts the run and marks it failed. Steps that already finished stay in the conversation. Use `runAsync` when the caller may disconnect.

Upgrading from a release where `stream` and `run().events` were typed `TextStreamPart<ToolSet>`: code that assigns parts to that type, or switches over `part.type` exhaustively, no longer compiles. Type it `AgentStreamPart` (exported from `broods`), or skip `structured-output` first:

```ts
for await (const part of client.stream(api.agents.myAgent, input)) {
  if (part.type === "structured-output") continue;
  handle(part); // TextStreamPart<ToolSet>
}
```

### Async status

| `status`                                      | Meaning                                                             |
| --------------------------------------------- | ------------------------------------------------------------------- |
| `accepted`, `queued`, `applied`, `processing` | Not finished                                                        |
| `awaiting_approval`                           | A tool needs approval. `approvals` lists them                       |
| `awaiting_input`                              | The agent asked with `ask_questions`. `questions` lists the prompts |
| `completed`                                   | Done. `response` and `result` hold the answer                       |
| `failed`                                      | `error` explains. `stoppedByUser: true` means a deliberate stop     |
| `expired`                                     | Queued work was never run                                           |

Answer an `awaiting_input` run with `answer`, one entry per prompt. The conversation resumes in the background as a new turn, named by `eventId` and `runId` in the result; pass `runId` to `waitForAsyncStatus` to follow it. `runId` is present only when a turn was started or queued, and names the last turn an answer started or queued when one call answers several prompts. `answer` and `continue` take `signal` like `runAsync`: it cancels only the request, and answers core already accepted still resume the run. Pass your own `eventId` and reuse it when you retry after an abort, so the retry cannot start a second run. Approve an `awaiting_approval` run by sending the responses as `events`:

```ts
const status = await job.wait();
const prompt = status.questions?.[0];
if (status.status === "awaiting_input" && prompt) {
  const answered = await client.answer(api.agents.myAgent, {
    conversationKey: job.conversationKey,
    answers: [{ statusId: prompt.statusId, answers: { color: ["Blue"] } }],
  });
  if (answered.runId) await client.waitForAsyncStatus(answered.runId);
}
if (status.status === "awaiting_approval") {
  await client.runAsync(api.agents.myAgent, {
    conversationKey: job.conversationKey,
    events: [
      {
        role: "tool",
        content: (status.approvals ?? []).map((approval) => ({
          type: "tool-approval-response",
          approvalId: approval.approvalId,
          approved: true,
        })),
      },
    ],
  });
}
```

Every status core returns also carries the owning `agentId`, plus `requestedMode`, `appliedMode` and `appliedToEventId`, which say whether a busy request steered the live run or became a follow-up. See [Conversations](../guides/conversations.md).

### Errors

A refused request throws `BroodsApiError` with the server's error as fields, from a JSON body, the SSE `error` frame a streamed run is refused with, or a WebSocket `error` frame that carries a `status`. Branch on `code`, which stays stable across releases. A core older than the SDK sends no `code` on a streamed refusal, so `code` is then undefined. The message reads `Run failed: 403 This agent needs a user token. (user_token_required)`, so code that matched the code in the message text keeps working. `broods/account` exports the class too.

| Field           | Description                                                    |
| --------------- | -------------------------------------------------------------- |
| `status`        | HTTP status                                                    |
| `code`          | Stable error code, such as `user_token_required`               |
| `type`          | Error class, such as `permission_error`                        |
| `serverMessage` | The server's message, or the raw body when it sent no envelope |
| `body`          | The raw response body                                          |

```ts
import { BroodsApiError } from "broods";

try {
  await client.run(api.agents.myAgent, { input: "Hello" });
} catch (error) {
  if (error instanceof BroodsApiError && error.code === "user_token_required") {
    // sign a user token and retry
  }
}
```

### Busy conversations

A `stream` call that lands on a busy conversation and is queued instead of streamed throws `IngressAcceptedError`. Its `accepted` field holds the run id, so you can poll it:

```ts
import { IngressAcceptedError } from "broods";

try {
  for await (const part of client.stream(api.agents.myAgent, {
    conversationKey,
    mode: "followup",
    input: "Then summarize.",
  })) {
    // ...
  }
} catch (error) {
  if (!(error instanceof IngressAcceptedError)) throw error;
  const final = await client.waitForAsyncStatus(error.accepted);
}
```

## WebSocketClient

Runs agents over one socket with durable replay, steering and cancel. Also exported as `BroodsWebSocketClient`.

```ts
import { WebSocketClient } from "broods";

const ws = new WebSocketClient();
```

| Option             | Default                                            |
| ------------------ | -------------------------------------------------- |
| `apiKey`           | The runtime key. `BROODS_API_KEY`. Required        |
| `userToken`        | None. A user token every socket opens with         |
| `baseUrl`, `host`  | As for `BroodsClient`. `https` becomes `wss`       |
| `WebSocket`        | `globalThis.WebSocket`. Pass one on older runtimes |
| `connectTimeoutMs` | 2000                                               |

The key travels as the `Sec-WebSocket-Protocol` entries `broods.v1` and `broods.token.<key>`, never in the URL, and a user token as `broods.user.<token>`. `subscribe` and `attach` also take `userToken`, over the client's, since a token outlives no more than an hour.

| Method                        | What it does                                            |
| ----------------------------- | ------------------------------------------------------- |
| `subscribe(input, handlers)`  | Starts a run and calls handlers. Returns a subscription |
| `stream(input)`               | Same run as an async generator of messages              |
| `attach(input, handlers)`     | Reattaches to a running event and replays from a cursor |
| `subscription.sendControl(m)` | Sends more input to the live run. Steers by default     |
| `subscription.close()`        | Closes the socket                                       |

`subscribe` takes the run input fields above plus `agent`, a reference, `sessionId`, the conversation key, and `signal`. An aborted signal sends `cancel`. `attach` also takes `signal`; aborting it closes the socket and calls `onError` once, but sends no `cancel`, so the run keeps going. Pass `answers` instead of `input` to answer an open `ask_questions` prompt; the resumed run streams back on the same socket.

| Handler     | Receives                                                                       |
| ----------- | ------------------------------------------------------------------------------ |
| `onMessage` | Every message, with output envelopes unwrapped to the stream part              |
| `onOutput`  | The raw output envelope `{ cursor, replay, data }`. Store `cursor` to resume   |
| `onMeta`    | `{ sessionId, taskId }` once the socket is ready. Safe point for `sendControl` |
| `onDone`    | The run finished                                                               |
| `onError`   | An error frame or a socket failure                                             |

```ts
const sub = ws.subscribe(
  {
    agent: api.agents.myAgent,
    sessionId: "ticket-42",
    input: "Investigate the failure.",
  },
  {
    onMeta() {
      sub.sendControl({
        requestId: "c1",
        eventId: "turn-2",
        input: "Check the gateway first.",
      });
    },
    onMessage(message) {
      if (message.type === "text-delta")
        process.stdout.write(`${message.text}`);
    },
  },
);
```

`attach` takes `agentId`, `conversationKey`, `eventId`, `runId`, `requestId` and an optional `afterCursor`. It closes its socket after `onDone`. When the gateway answers `replay_unavailable` (no such run for this caller, or a cursor it no longer keeps), it calls `onError` and closes; poll the run's status instead. See the [WebSocket protocol](http-api.md) for frames, and the [`websocket` demo](https://github.com/beeblastco/broods/tree/dev/packages/demos/websocket).

## BroodsAccountClient

Creates and changes config at runtime, for example one agent per customer. Resources you declare in `broods/` belong to `broods dev` and `broods deploy`; use this client for everything created on the fly.

```ts
import { BroodsAccountClient } from "broods/account";

const account = new BroodsAccountClient({
  accountSecret: process.env.BROODS_ACCOUNT_SECRET,
});
```

| Option          | Default                                                               |
| --------------- | --------------------------------------------------------------------- |
| `accountSecret` | The account key. `BROODS_ACCOUNT_SECRET`, a `bask_...` value          |
| `sessionToken`  | `BROODS_SESSION_TOKEN`, a `bsts_...` value. Wins over the account key |
| `baseUrl`       | `BROODS_BASE_URL`, then `https://gateway.broods.app`                  |
| `fetch`         | Global `fetch`                                                        |

The entry point has no dependencies and uses plain `fetch`, so it runs in Convex actions, Cloudflare Workers and other edge runtimes where the main `broods` entry cannot load.

| Resource      | Methods                                                                                                                                                                                                                                                                                                               |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Account       | `getAccount`, `updateAccount`, `rotateSecret`, `deleteAccount`, `assumeRole`, `createStageKey`, `getStorageTrust`, `webhookUrl`                                                                                                                                                                                       |
| Agents        | `listAgents`, `createAgent`, `getAgent`, `updateAgent`, `deleteAgent`, `listDreams`, `startDream`, `undoDream`                                                                                                                                                                                                        |
| Env           | `listEnvVars`, `setEnvVar`, `deleteEnvVar`                                                                                                                                                                                                                                                                            |
| Connections   | `listConnections`, `getConnection`, `startConnection`, `connect`, `disconnect`                                                                                                                                                                                                                                        |
| Crons         | `listCrons`, `createCron`, `getCron`, `updateCron`, `deleteCron`, `runCron`, `listCronRuns`                                                                                                                                                                                                                           |
| Workspaces    | `listWorkspaces`, `createWorkspace`, `getWorkspace` (with its disk's `status`), `relistWorkspace`, `updateWorkspace`, `deleteWorkspace`                                                                                                                                                                               |
| Files         | `listWorkspaceFiles`, `listWorkspaceFilesPage`, `readWorkspaceFile`, `statWorkspaceFile`, `writeWorkspaceFile`, `appendWorkspaceFile`, `getWorkspaceFileUrl`, `createWorkspaceDownloadLink`, `createWorkspaceUploadLink`, `uploadWorkspaceFile`, `renameWorkspaceFile`, `deleteWorkspaceFile`, `deleteWorkspaceFiles` |
| Checkpoints   | `listWorkspaceCheckpoints`, `createWorkspaceCheckpoint`, `listWorkspaceChanges`, `restoreWorkspaceCheckpoint`, `forkWorkspaceCheckpoint`, `deleteWorkspaceCheckpoint`                                                                                                                                                 |
| Mount         | `createWorkspaceMountToken`, `listWorkspaceMountTokens`, `revokeWorkspaceMountToken`: mount a workspace outside Broods with `file-system mount`                                                                                                                                                                       |
| Sandboxes     | `listSandboxes`, `listSandboxInstances`, `createSandbox`, `getSandbox`, `updateSandbox`, `deleteSandbox`, `suspendSandbox`, `resumeSandbox`, `terminateSandbox`, `snapshotSandbox`, `openSandboxTerminal`                                                                                                             |
| MCP           | `listMcp(scope)`, `createMcp`, `uploadMcpBundle`, `getMcp`, `updateMcp`, `deleteMcp`                                                                                                                                                                                                                                  |
| Policies      | `listPolicies`, `createPolicy`, `getPolicy`, `updatePolicy`, `deletePolicy`                                                                                                                                                                                                                                           |
| Machines      | `listMachines`, `registerMachine`, `setMachineAgents`, `revokeMachine`                                                                                                                                                                                                                                                |
| Roles         | `listRoles`, `createRole`, `getRole`, `updateRole`, `deleteRole`                                                                                                                                                                                                                                                      |
| Logs and runs | `readLogPage`, `readLogs`, `listRuns`, `readTrace`, `openRunSession`, `openObservabilitySession`. See [Logs and runs](#logs-and-runs)                                                                                                                                                                                 |
| Usage         | `readUsage`, `readResourceUsage`, `readBill`. See [Usage, cost and audit](#usage-cost-and-audit)                                                                                                                                                                                                                      |
| Audit         | `readAudit`, `audit.list`, `audit.verify`, `audit.getSink`, `audit.setSink`, `audit.deleteSink`                                                                                                                                                                                                                       |
| Channels      | `listChannels`, `createChannel`, `getChannel`, `updateChannel`, `deleteChannel`                                                                                                                                                                                                                                       |
| Skills        | `listSkills`, `createSkill`, `getSkill`, `uploadSkill`, `deleteSkill`                                                                                                                                                                                                                                                 |

Upgrading a deployment to workspaces on the file system: update the SDK with it. `GET /v1/workspaces/{id}/files?path=` answers `downloadPath` where it answered `url`, so an older `getWorkspaceFileUrl` returns null for every file.

Use `listSandboxInstances({ project, stage })` for the dashboard’s last recorded status of up to 100 instances. Pass the returned `sandboxId` and `reservationKey` to lifecycle methods. Temporary instances omit both fields. The caller needs permission to list sandbox configurations across the account. A role pinned to one stage cannot list this collection.

Behavior shared by every method:

- On a 404, `get*` and `update*` return `null` and `delete*` returns `false`, so upserts need no try/catch. `getAccount` and `getStorageTrust` throw instead, `deleteAccount` returns `{ deleted: false }`, and `deleteWorkspaceFile` returns how many files it deleted.
- Other failures throw `BroodsAccountApiError`, a `BroodsApiError` (see [Errors](#errors)).
- Updates deep-merge `config` into the stored config. A `null` value deletes a key. A channel's `config`, a policy's `document` and a role's `policy` are replaced whole.
- Secrets inside configs are encrypted at rest and come back as `********`. Sending `********` back keeps the stored value. `envPlaceholder("NAME")`, also exported from `broods/account`, returns the reference to an account env var.

```ts
const existing = await account.getAgent(savedAgentId);
const agent = existing
  ? await account.updateAgent(savedAgentId, { config: config })
  : await account.createAgent({ name: `tenant-${customerId}`, config: config });

const role = await account.createRole({
  name: "agents-reader",
  policy: {
    version: 1,
    rules: [{ id: "r1", effect: "allow", actions: ["agents:read"] }],
  },
});
const session = await account.assumeRole(role.roleId, { ttlSeconds: 900 });
const scoped = new BroodsAccountClient({ sessionToken: session.token });
```

`createStageKey(scope, { expiresInSeconds, name })` returns a scoped key in `token`. It may start and read its own runs on one stage, for a script or MCP client that runs without you, and lasts at most a year. It needs the account key, or the login of an owner or admin. `runCron(cronId)` dispatches a saved job once, also when its timer is paused, and takes no input overrides; check the outcome with `listCronRuns`.

The connection methods need the account key, or the login of an owner or admin. [`broods connect`](../guides/connections.md) runs the whole sign-in for you. `startConnection` and `connect` are its two halves, and their redirect must be a loopback address such as `http://127.0.0.1:1455/auth/callback`.

See [Security](../guides/security.md) for roles and sessions, and the [API reference](/api-reference) for request and response schemas.

## Logs and runs

These methods only accept a `broods login` token whose user may read the stage's runs. Pass it as `sessionToken`; the CLI stores it in `~/.broods/config.json`. An account key or role session gets a `403`. They read over a WebSocket and need Node or Bun, not an edge runtime. `scope` is `{ project, stage }`.

| Method                                     | Returns                                 | What it does                                                                                                                   |
| ------------------------------------------ | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `readLogPage(scope, options)`              | `{ logs, range, nextTo?, incomplete? }` | One page of log lines. `range` is required; also `level`, `limit`, `sandboxId` and `allSandboxes` (what background jobs print) |
| `readLogs(scope, options)`                 | `LogLine[]`                             | The newest lines, with the same options and `range` optional. Throws when the read fails                                       |
| `listRuns(scope, options)`                 | `{ runs, nextTo?, incomplete? }`        | Runs, newest first, with status, duration, tokens and trace id. Takes `range`, `limit`, `agentId` and `status`                 |
| `readTrace(scope, traceId, { reveal })`    | `TraceStep[]`                           | One run's model steps and tool calls in order                                                                                  |
| `openObservabilitySession(project, stage)` | Base URL, credential and scope          | The short-lived read-only ticket the methods above open for themselves                                                         |

`openRunSession(scope)` is the one to run agents with: it returns the options a `BroodsClient` takes for that stage. A login gets a short-lived ticket. An account key or role session is used as it is. Each run in `listRuns` has the `agentId` and `eventId` that stop it, whatever started it:

```ts
import { BroodsClient } from "broods";

const client = new BroodsClient(await account.openRunSession(scope));
const { stopping, status } = await client.stopRun({ agentId, eventId });
```

`stopping: false` means nothing was stopped: `status` says the run had finished, waits on input, or is still queued and will run. A `joinedRunId` names the busy run that took the message in: stop that one instead.

`level` defaults to `INFO`. `limit` defaults to 50 log lines or 20 runs. `reveal: true` opens the content of [sensitive tools](../guides/observability.md#sensitive-tools) when the login may see it, and writes an audit row per step.

```ts
const { runs } = await account.listRuns(scope, { status: "error", limit: 5 });
for (const run of runs) {
  const steps = await account.readTrace(scope, run.traceId);
  console.log(run.error, steps.at(-1)?.name);
}
```

### Paging through history

Pass a `range` to `readLogPage` or `listRuns` to read history in pages. The range uses epoch milliseconds: `from` is inclusive, `to` exclusive, and the maximum width is 30 days. Each page searches at most the newest hour of that range. `listRuns` can search a shorter window in a busy stage.

```ts
const to = Date.now();
const range = { from: to - 24 * 60 * 60 * 1000, to: to };
const page = await account.readLogPage(scope, { range: range, limit: 50 });
if (page.incomplete) throw new Error(page.incomplete);
if (page.nextTo !== undefined) {
  const older = await account.readLogPage(scope, {
    range: { from: range.from, to: page.nextTo },
    limit: 50,
  });
  if (older.incomplete) throw new Error(older.incomplete);
  console.log(older.logs);
}
```

`nextTo` means more of the requested range remains to be searched, even when the page has no matching rows. Keep the original `from` and pass `nextTo` as the next `to`. Do not advance after `incomplete`; retry the same range. Status filters apply to the fetched page, so a filtered page can contain fewer than `limit` runs.

The MCP tools `read-logs` and `list-runs` use these bounded pages, default to the last hour, and return the requested `range` plus `nextTo` when available. Pass `from` and `to` to query older history.

## Usage, cost and audit

These take the account key, a `broods login` token, or a role session whose role is not pinned to a stage and allows `account:read`, or `audit:read` for `readAudit`.

| Method                                | Returns                        | What it does                                                                                                             |
| ------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `readUsage(scope, range)`             | `StageUsage \| null`           | Tokens, invocations, model calls, run time and sandbox CPU. `range` is `1h`, `3h`, `1d`, `7d` (default), `30d` or `1y`   |
| `readResourceUsage(project, options)` | `ResourceUsage \| null`        | Sandbox and hosted MCP hours, storage and traffic per UTC day, one row per agent and service                             |
| `readBill(scope)`                     | `StageBill \| null`            | This month's plan price, model cost so far and forecast, how close each plan limit is, and what extra usage costs so far |
| `readAudit(options)`                  | `{ scanned, matched, events }` | The newest 500 audit events, newest first, filtered by `action` and `agentId`. `limit` defaults to 30                    |

- The first three return `null` when the project or deployed stage does not exist.
- `readResourceUsage` covers the last 30 days. Set `from` and `to` to UTC days such as `2026-01-31` for another range, at most 366 days long. `resource`, `agent` and `service` filter the rows.
- `readAudit` leaves out the hash chain. To export or check the whole log, page with `audit.list` and `audit.verify`.

```ts
const usage = await account.readUsage(scope, "30d");
const bill = await account.readBill(scope);
console.log(usage?.totals.totalTokens, bill?.modelCost.forecastUsd);

const resources = await account.readResourceUsage(scope.project, {
  from: "2026-01-01",
  to: "2026-01-31",
  resource: "sandbox",
});
for (const row of resources?.rows ?? []) {
  console.log(row.agent?.name, row.service?.name, row.totals.sandboxHours);
}
```

## MCP tools on your own server

`registerBroodsTools(server, client, scope, login)` from `broods/mcp` adds the config, usage, log and run tools of [`broods mcp`](cli.md) to an MCP server you run. It needs `@modelcontextprotocol/server` in your project. The tools act with the client's credential, so give it a role session with only the rights they need. `agent-run` starts real runs, which spend the agent's own model key, for any credential with `runs:write`.

```ts
import { McpServer } from "@modelcontextprotocol/server";
import { BroodsAccountClient } from "broods/account";
import { registerBroodsTools } from "broods/mcp";

const server = new McpServer({ name: "my-tools", version: "1.0.0" });
registerBroodsTools(server, new BroodsAccountClient(), {
  project: "my-app",
  stage: "development",
});
```

`scope` is the project and stage a tool uses when a call names none. `login` is a second client, on a `broods login` token, for the log, run and trace tools; it defaults to `client`.
