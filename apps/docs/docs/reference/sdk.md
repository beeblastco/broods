---
title: TypeScript SDK
---

# TypeScript SDK reference

The `broods` package ships three clients:

| Client                | Import           | Credential                  | Use it to                                    |
| --------------------- | ---------------- | --------------------------- | -------------------------------------------- |
| `BroodsClient`        | `broods`         | Runtime key                 | Run agents over HTTP and SSE                 |
| `WebSocketClient`     | `broods`         | Runtime key                 | Run and steer agents over one socket         |
| `BroodsAccountClient` | `broods/account` | Account key or role session | Create and change config while your app runs |

For Python, use the [Python SDK](python-sdk.md). `broods/tools` gives an agent built with another framework file tools on a workspace, see [other agent frameworks](../guides/agent-frameworks.md), and `workspaceSqlite` queries a SQLite file on a workspace, see [databases](../guides/databases.md).

## Install

```bash
bun add broods     # or: npm install broods
```

The package ships ESM and CommonJS, so `require("broods")` works as well as `import`.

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
| `retries`   | `2`. Further tries, with backoff and jitter, see below                                |
| `timeoutMs` | `60000`. How long to wait for the response's headers; a stream may then run longer    |

Both clients retry a 429 or a 503 on any method, honouring `Retry-After`, because the server refused before doing anything. A lost answer (502, 504 or a network failure) is retried only for `GET`, `HEAD`, `PUT` and `DELETE`, which repeat safely; a run's `POST` is not, so reuse its `eventId` if you retry it yourself. A request with no answer in `timeoutMs` throws `BroodsTimeoutError`.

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
| `agent(ref)`                                   | `AgentHandle`                     | Binds `run`, `stream`, `runAsync`, `continue`, `answer` to one agent         |
| `channelWebhookUrl(ref)`                       | `string`                          | Webhook URL for a generated channel reference                                |
| `accountWebhookUrl(accountId, type)`           | `string`                          | Production webhook URL for a channel type                                    |
| `stageWebhookUrl(accountId, endpointId, type)` | `string`                          | Webhook URL pinned to one non-production stage                               |

`AsyncAgentRun` has `runId`, `eventId`, `statusUrl`, `conversationKey`, `poll()` and `wait(options)`. `wait` and `waitForAsyncStatus` take `intervalMs`, default 2000, `timeoutMs`, default 180000, and `signal`, and return on `completed`, `failed`, `expired`, `awaiting_approval`, `awaiting_input` or `not_found`.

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
      if (message.type === "text-delta") process.stdout.write(message.text);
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
| `retries`       | `2`, as for `BroodsClient`                                            |
| `timeoutMs`     | `60000`, as for `BroodsClient`                                        |

The entry point has no dependencies and uses plain `fetch`, so it runs in Convex actions, Cloudflare Workers and other edge runtimes where the main `broods` entry cannot load.

| Resource       | Methods                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Account        | `getAccount`, `updateAccount`, `rotateSecret`, `deleteAccount`, `assumeRole`, `getStorageTrust`, `getBilling`, `webhookUrl`                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Keys           | `listKeys`, `createKey`, `revokeKey`, `createStageKey`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| SSO            | `getSso`, `updateSso`, `addSsoConnection`, `removeSsoConnection`, `ssoPortalLink`. A member's own `broods login` only                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| GitHub runners | `githubRunners`, `addGitHubRunner`, `removeGitHubRunner`. A `broods login` token only; changes need an org admin                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Agents         | `listAgents`, `createAgent`, `getAgent`, `updateAgent`, `deleteAgent`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Env            | `listEnvVars`, `setEnvVar`, `deleteEnvVar`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Crons          | `listCrons`, `createCron`, `getCron`, `updateCron`, `deleteCron`, `listCronRuns`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Workspaces     | `listWorkspaces`, `createWorkspace`, `getWorkspace` (with its disk's `status`), `relistWorkspace`, `searchWorkspace`, `readWorkspaceUsage`, `updateWorkspace`, `deleteWorkspace`                                                                                                                                                                                                                                                                                                                                                                                  |
| Files          | `listWorkspaceFiles`, `listWorkspaceFilesPage`, `readWorkspaceFile`, `statWorkspaceFile`, `writeWorkspaceFile`, `appendWorkspaceFile`, `getWorkspaceFileUrl`, `createWorkspaceDownloadLink`, `createWorkspaceUploadLink`, `uploadWorkspaceFile`, `renameWorkspaceFile`, `deleteWorkspaceFile`, `deleteWorkspaceFiles`                                                                                                                                                                                                                                             |
| Checkpoints    | `listWorkspaceCheckpoints`, `createWorkspaceCheckpoint`, `listWorkspaceChanges`, `restoreWorkspaceCheckpoint`, `forkWorkspaceCheckpoint`, `deleteWorkspaceCheckpoint`                                                                                                                                                                                                                                                                                                                                                                                             |
| Exec           | `execWorkspace`, `execWorkspaces`, `execWorkspaceStream`: one command on a fresh sandbox with workspaces mounted                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Mount          | `createWorkspaceMountToken`, `listWorkspaceMountTokens`, `revokeWorkspaceMountToken`: mount a workspace outside Broods with `byeol mount`                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Git            | `listRepos`, `createRepo`, `getRepo`, `forkRepo`, `deleteRepo`, `createRepoToken`, `listRepoTokens`, `revokeRepoToken`, `repoRefs`, `repoTree`, `readRepoFile`, `repoLog`, `compareRepo`, `commitRepo`, `listGitWebhooks`, `createGitWebhook`, `deleteGitWebhook`; a refusal throws `BroodsGitError`                                                                                                                                                                                                                                                              |
| Signup         | `signupAgent` (no credential): a capped account and a claim code; `claimAgentSignup` under a person's login                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Sandboxes      | `listSandboxes`, `createSandbox`, `getSandbox`, `updateSandbox`, `deleteSandbox`, `listSandboxInstances`, `execSandbox`, `startSandboxProcess`, `readSandboxProcess`, `attachSandboxProcess`, `writeSandboxProcessStdin`, `killSandboxProcess`, `exposeSandboxPort`, `listSandboxPorts`, `getSandboxServices`, `unexposeSandboxPort`, `createSandboxPortToken`, `listSandboxPortTokens`, `revokeSandboxPortToken`, `forwardSandboxPort` (Node), `refreshSandbox`, `suspendSandbox`, `resumeSandbox`, `terminateSandbox`, `snapshotSandbox`, `openSandboxTerminal` |
| MCP            | `listMcp(scope)`, `createMcp`, `uploadMcpBundle`, `getMcp`, `updateMcp`, `deleteMcp`                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Policies       | `listPolicies`, `createPolicy`, `getPolicy`, `updatePolicy`, `deletePolicy`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Machines       | `listMachines`, `registerMachine`, `setMachineAgents`, `revokeMachine`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Roles          | `listRoles`, `createRole`, `getRole`, `updateRole`, `deleteRole`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Audit          | `audit.list`, `audit.verify`, `audit.getSink`, `audit.setSink`, `audit.deleteSink`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Channels       | `listChannels`, `createChannel`, `getChannel`, `updateChannel`, `deleteChannel`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Skills         | `listSkills`, `createSkill`, `getSkill`, `uploadSkill`, `deleteSkill`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

Behavior shared by every method:

- `get*` returns `null` on 404 and `delete*` returns `false`, so upserts need no try/catch.
- Other failures throw `BroodsAccountApiError`, a `BroodsApiError` (see [Errors](#errors)).
- Updates deep-merge `config` into the stored config. A `null` value deletes a key.
- Secrets inside configs are encrypted at rest and come back as `********`. Sending `********` back keeps the stored value.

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

See [Security](../guides/security.md) for roles and sessions, and the [API reference](/api-reference) for request and response schemas.

## Log and run history pages

With a logged-in `BroodsAccountClient`, use `readLogPage(scope, { range, limit })` or `listRuns(scope, { range, limit })`. The range uses epoch milliseconds: `from` is inclusive, `to` exclusive, and the maximum width is 30 days. Each page searches at most the newest hour of that range. `listRuns` can search a shorter window in a busy stage.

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

`nextTo` means more of the requested range remains to be searched, even when the page has no matching rows. Keep the original `from` and pass `nextTo` as the next `to`. Do not advance after `incomplete`; retry the same range. `readLogPage` accepts `level` and `sandboxId`; `listRuns` accepts `agentId` and `status`. Status filters apply to the fetched page, so a filtered page can contain fewer than `limit` runs.

The MCP tools `read-logs` and `list-runs` use these bounded pages, default to the last hour, and return the requested `range` plus `nextTo` when available. Pass `from` and `to` to query older history. The array-returning `readLogs` and unbounded `listRuns` remain available for existing SDK callers.

Use `account.runCron(cronId)` to dispatch a saved recurring job once, including a paused timer. It takes no input overrides. Use `listCronRuns` to check completion.
