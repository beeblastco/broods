# Tools and MCP

How core builds a run's tool set, how a tool call executes, and where MCP servers run. What users configure is in the [tools guide](../guides/tools.md). Paths are relative to `apps/core/`.

## Registry

`harness.ts` calls `createTools()` in `src/harness/tools/index.ts` once per run, then wraps the result before it reaches `streamText()`:

```mermaid
flowchart TD
  subgraph Create["createTools()"]
    direction TB
    Sbx["sandbox tools"]
    Ch["channel tools"]
    Sub["subagent tools"]
    Sk["load_skill"]
    Sch["schedule tools"]
    Prov["config.tools<br/>provider-defined"]
    Ask["ask_questions"]
    Mcp["MCP tools<br/>server__tool"]
    As["async_status"]
  end
  Create --> Deny["withholdTools<br/>config.denyTools"]
  Deny --> Hooks["wrapToolsWithHooks<br/>tool.call.started, tool.result"]
  Hooks --> Fence["wrapToolsWithOwnerFence<br/>lease still ours?"]
  Fence --> ST["streamText<br/>+ toolApproval"]
```

| Group     | Tools                                                                        | Registered when                                                                                                                                                                                                                                                                                                                      |
| --------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Sandbox   | `bash`                                                                       | any sandbox or sandbox-backed workspace                                                                                                                                                                                                                                                                                              |
|           | `computer`                                                                   | a machine sandbox                                                                                                                                                                                                                                                                                                                    |
|           | `browse`                                                                     | `browser.enabled`; CLI sync refuses the agent, and core fails the run, unless the first sandbox can run Obscura                                                                                                                                                                                                                      |
|           | `read`, `glob`                                                               | any workspace (mount when it has a sandbox, else S3 or a read-only mount)                                                                                                                                                                                                                                                            |
|           | `write`, `edit`, `grep`                                                      | a workspace with a sandbox                                                                                                                                                                                                                                                                                                           |
|           | `memory_save`, `memory_delete`                                               | a sandbox-backed workspace with the memory harness on                                                                                                                                                                                                                                                                                |
| Channel   | `send-files`, `send-images`, `send-reactions`, `send-sticker`, `send-update` | a channel turn. `send-update` always; `send-files` also needs a workspace; the rest are gated on adapter capabilities. See [channels](channels.md)                                                                                                                                                                                   |
|           | `send-message`                                                               | the agent has a channel, on a channel turn, a firing job with no `conversationKey` or an inherited one, or a later turn in a `cron:` conversation, which only account keys and the dashboard can write                                                                                                                               |
| Subagent  | `run_subagent`; persistent mode adds `stop_subagent`, `message-agents`       | `subagent.enabled` and a dispatcher; the persistent controls also need the run's account and session; a persistent subagent run gets `message-agents` to `"parent"`                                                                                                                                                                  |
| Skills    | `load_skill`                                                                 | `skills.enabled` with `allowed` paths                                                                                                                                                                                                                                                                                                |
| Scheduler | `schedule`, `list_schedules`, `update_schedule`, `cancel_schedule`           | `scheduler.enabled`, not on a cron-fired run                                                                                                                                                                                                                                                                                         |
| Provider  | every enabled `config.tools` key                                             | a descriptor names its tool by `id` on the provider's `tools` namespace (a bare entry by its key), else the run fails listing the ids; a client-executed tool runs as the sandbox tool it stands for (`tools/sandbox-stand-in.ts`), approval and OPA judge the call as that tool, and a `tool.call.started` hook gets it as `runsAs` |
| Questions | `ask_questions`                                                              | the session has a delivery (channel, WebSocket or direct API polling), so not a subagent, and is not cron-fired                                                                                                                                                                                                                      |
| MCP       | `<server>__<tool>`                                                           | each enabled `config.mcp` server                                                                                                                                                                                                                                                                                                     |
| Async     | `async_status`                                                               | a workspace on a persistent sandbox, where `bash` starts background jobs; `logs` and `stop` only with live job controls                                                                                                                                                                                                              |

`withholdTools` runs after every group is registered, so a channel record's `denyTools` also covers sandbox and MCP tools.

### Provider-defined tools

A provider tool serializes to `{ type: "provider", id: "google.google_search", args }`, which loses its schemas, so `provider-tool.ts` rebuilds it from the live provider factory with those `args`. Core keeps no list of names.

## A tool call

A sync tool runs inside the model step:

```mermaid
sequenceDiagram
  participant M as model
  participant ST as streamText
  participant AP as toolApproval
  participant W as wrappers
  participant T as tool execute

  M->>ST: tool call
  ST->>AP: needsApproval, sandbox rules, OPA policy
  alt user-approval
    AP-->>ST: user-approval
    ST-->>M: run ends waiting on the person
    Note over ST: direct API resumes with tool-approval-response.<br/>Channel turns deny it.
  else denied
    AP-->>ST: denied
    ST-->>M: tool denied
  else approved or not applicable
    ST->>W: execute
    W->>W: owner fence, tool.call.started hook
    W->>T: input, maybe rewritten by the hook (checked against the tool's input schema when it has a validator)
    T-->>W: output
    W->>W: tool.result hook
    W-->>ST: output
    ST-->>M: tool result, next step
  end
```

Two tools return a status id at once and settle outside the model step: `bash` with `background: true` and `ask_questions`. Each writes a detached row (`async-tool-result.ts`). A background job settles it through `POST /v1/sandbox-jobs/:resultId/complete` (see [sandboxes](sandboxes.md#background-jobs)), an answer through `questions.ts`. Either way `continueAfterAsyncToolSettlement` in `handler.ts` resumes the conversation with the result; an answer joins a live run at its next step boundary. The model can read a row early with `async_status`.

- A settled row carries `handback`, the same field a subagent result row has (see [subagents](subagents.md#late-results-are-told-once-and-survive-a-restart)): `pending` from the settle, `stored` once the conversation's saved history holds the result. `async_status` writes nothing when it reads a finished row: it always answers the result and records the call's id with the row's id in the turn's read ledger (`Session.recordToolResultRead`), and a call whose output a hook turned into an error or a denial stores nothing. A read never stores the row itself, not even in a session that saves no history: an ephemeral subagent child's reads ride the write of its answer to the parent (`updateAsyncAgentResult` with `toolResultIds`, the rows of the child's own conversation only), and a child that fails or dies first leaves them to the sweep. The write that saves the call's tool message (the step boundary, or the turn's last append) carries the id as `toolResultIds` on the row, and `insertConversationEvents` marks the result `stored` in the same transaction, only when the row's conversation is the one being written, and `insertOwnedEvents` completes any continuation of it still queued there, with the queue counters; so does a write that stores it under its key. So a turn that dies between the read and the save leaves the row as it was, and the continuation or the sweep tells it once.
- A continuation (`continueAfterAsyncToolSettlement`, admitted once per result as `<root event>:async-tools:<resultId>`) passes the row as `toolResultId` to `runtimeIngress.accept`, which refuses it as a duplicate once the row is stored or while another continuation of it is queued or applied. Its message carries the result's key (`async-tool:<resultId>:<status>`), so the write that saves that message stores the row, once even when a retry follows a lost reply; handing it to an owner stores nothing. A continuation that ends before it is saved, expired, failed or settled, leaves the row for the sweep, whose retry replaces that envelope. The ingress recovery sweep's `resumeLostAsyncToolResults` (`async-tools.ts`) runs after the subagent pass, over rows `pending` for longer than one run budget plus wind-down plus the 2 minute grace, each written within a day; each resumes its conversation through the same continuation, a `capacity` or `duplicate` admission keeps the row for the next pass (admission stores the row of a result the conversation has), and a row refused as a conflict or with nothing to resume is marked `stored` and logged once.

## MCP servers

Core is a stateless MCP client over Streamable HTTP only (`src/harness/mcp/client.ts`). As a client, core and the `broods machine --mcp` host negotiate: 2026-07-28 when the server offers it, else the older `initialize` handshake, since nobody here controls third-party servers. A hosted row stays pinned to 2026-07-28. An older server's verdict is cached so it is probed once. As a server, Broods speaks only `MCP_PROTOCOL_VERSION` (`src/shared/mcp-protocol.ts`): `/mcp`, `broods mcp` and hosted templates all pass `legacy: "reject"`. The MicroVM host behind `mcp/sandbox.ts` lives in the `lambda-sandbox` submodule and still speaks 2025-06-18 until it moves there. Each run lists tools (cached per row for the listing's `ttlMs`; an expired list up to a day old still answers the run while one background fetch replaces it, and a failed fetch drops it; when a run itself waited more than 5 s for a hosted or HTTP list that then failed, the failure is remembered for as long as it took, so turns close together do not each wait on a server that hangs) and registers them as `<server>__<tool>`. Against a 2026-07-28 server every `tools/call` is one POST with no session; an older server gets its `initialize` handshake first. The row's transport decides where that POST goes:

```mermaid
flowchart LR
  Call["server__tool call<br/>client.ts"] --> T{"row transport"}
  T -->|http| Ext["external URL<br/>publicHostFetch"]
  T -->|hosted| Hosted["hosted.ts<br/>Workers or Lambda"]
  T -->|"sandbox on a machine"| Mach["machine socket<br/>broods machine --mcp"]
  T -->|"sandbox on persistent lambda"| VM["mcp/sandbox.ts<br/>MicroVM POST /mcp"]
```

- External URLs: the host is resolved first and private, loopback, link-local and metadata addresses are refused, as are redirects. The OAuth `tokenUrl` gets the same check (`oauth.ts` mints and caches refresh-grant tokens).
- Sign-in: `mcp/connection.ts` serves `/v1/mcp-connections/{serverId}`. Core discovers the authorization server, registers a public client, and holds the PKCE verifier sealed inside the OAuth `state` (AES-GCM, key HKDF-derived from `MEDIA_TICKET_SECRET`), so a sign-in in progress has no row. The callback first serves a confirm page (`mcp/sign-in-page.ts`, framing refused) and trades the code only when it comes back with `answer=connect` and the page's `confirm` tag (an HMAC over state and code, HKDF info `broods-mcp-oauth-confirm`), so a link someone else started or edited cannot quietly connect the person's account to their agent. A connect then redirects to `answer=done`, off the single-use code. Tokens live sealed on the server's own `mcp` row (`connection` plus the `connectionCiphertext` columns), so they go when the row goes. The `<server>__sign_in` tool (`mcp.tool.ts`) starts the same sign-in from inside a run, only when an account key started it. `connections.ts` `tokenFetch` refreshes ahead of expiry and once on a 401, for ChatGPT plan connections too. `account/mcp.ts` clears them when the URL changes or the server is removed.
- Headers: a credential-bearing header must be a `${NAME}` env ref. Inline secrets and URL userinfo are refused at registration.
- Every remote request carries `X-Broods-Agent-Id` and, when the chain is known, `X-Broods-Principal`. See [security](security.md#agent-principal-and-run-tokens). A hosted request also carries `X-Broods-User-Credential` when the run came with a user token holding a `credential`; see [end-user tokens](security.md#end-user-tokens). All three names are reserved and a tenant copy is dropped.
- Results: `structuredContent`, or the text blocks. Images reach the model only within `withImageLimits` in `tools/utils.ts` (PNG, JPEG, GIF or WebP, at most 8000 px a side, 8 images and 6 MB per result). An image `resource_link` over http(s) is read by core with the same address checks and limits, and keeps its link line. Stored history keeps each picture in the attachment store behind a sealed link (`sealConversationMedia` in `channel-media.ts`); later turns read the newest back as images, up to 20, and older ones become a line of text ten at a time, so the prompt prefix stays cached.
- Not supported: `subscriptions/listen`. MRTR `input_required` surfaces as a tool error.

### Server on a lambda sandbox

When a `sandbox` row names a persistent `lambda` sandbox, the VM's image runs the stdio server and keeps it for the VM's lifetime:

```mermaid
sequenceDiagram
  participant M as model
  participant SB as mcp/sandbox.ts
  participant E as microvm-executor
  participant VM as guest image, port 8080
  participant S as stdio server

  M->>SB: server__tool call
  SB->>E: postReserved /mcp on the key bash uses
  E->>E: cached endpoint up to 3 min, else acquire
  E->>VM: poll GET /healthz until it serves
  E->>VM: POST /mcp once, with command, env and message
  alt first call, or env changed
    VM->>S: spawn command, MCP handshake
  end
  VM->>S: JSON-RPC request
  S-->>VM: result
  VM-->>E: JSON-RPC reply, refused past 16 MB
  E-->>SB: JSON-RPC reply
  SB-->>M: result, or a tool error
```

The POST is resent only when the connection never opened, because a later 502 may hide a tool that already ran. The body carries the sandbox env without the `BROODS_*` run identity. A call gets the sandbox `timeout`, default 120 s. `sandboxMcpTarget` resolves the row for runs and for the dashboard explorer; `explorerSandboxTarget` in `src/accounts/mcp-service.ts` picks the explorer's VM. The explorer takes headers and oauth from the first connected agent by id whose entry carries the row's `${NAME}` refs resolved at sync, as a run does.

### Hosted servers

A `hosted` row runs an account-uploaded bundle on one of two runtimes. Both take the same `McpHostPayload` and answer with the same NDJSON frames (`src/harness/frames.ts`), so `hosted.ts` reads either one the same way.

```mermaid
flowchart LR
  subgraph Plane["config plane"]
    CLI["broods deploy"] --> Put["putMcpBundle<br/>convex/aws/bundles.ts"]
  end
  Put --> S3[("S3 ToolBundles<br/>account-mcp/<br/>source of truth")]
  subgraph Core["core pod"]
    H["mcp/hosted.ts"]
  end
  subgraph AWS["AWS Lambda tool-runner, no VPC"]
    LH["handler.mjs"] --> Child["child-runner.mjs<br/>one child per tenantId:sha256"]
  end
  subgraph CF["Cloudflare Worker, apps/cloudflare-mcp"]
    WK["src/index.ts"] --> Iso["Dynamic Worker isolate<br/>per tenantId:sha256"]
    WK --> R2[("R2 BUNDLES<br/>sha256.mjs, 30 day expiry")]
    Iso --> Out["TenantOutbound<br/>egress gate"]
  end
  H -->|"InvokeWithResponseStream"| LH
  H -->|"POST /mcp, bearer"| WK
  LH -->|"presigned GET, 120 s"| S3
  WK -->|"presigned GET on R2 miss"| S3
  Child --> Net(("public internet"))
  Out --> Net
```

A sync sends a bundle once. `GET .../manifest`, which `dev` reads first, and `GET .../hand-changes`, which `deploy` reads first, both answer `heldMcpBundles`, the `sha256` per server name of each row on the stage that has a `bundleStorageKey` and a `workersCompatible` verdict, and `BroodsSyncClient` sends a matching server with its `sha256` and no bundle. The config plane judges that claim from the same rows before it claims the stage's revision. When a row does not hold the bundle it answers 409 `mcp_upload_required` with the names in `mcp`, having written nothing, and the CLI sends those bundles once more, with the same revision. It checks again once it holds the stage, so a row that changed in between gets the same 409, after the revision moved: the retry of `deploy`, which sends no revision, lands, and that of `dev` gets `manifest_conflict`, so `dev` reads the stage again and syncs anew. A server without `heldMcpBundles` gets every bundle.

| Limit        | Lambda (`apps/lambda`)                       | Cloudflare (`apps/cloudflare-mcp`)        |
| ------------ | -------------------------------------------- | ----------------------------------------- |
| Bundle       | 50 MB (`MAX_MCP_BUNDLE_BYTES`)               | 10 MB                                     |
| Batch in     | 6 MiB invoke payload                         | 6 MiB                                     |
| Batch out    | 16 MiB of frames                             | 16 MiB of frames                          |
| Deadline     | 30 s for the batch, child aborts 2 s earlier | 30 s per request, 5 s CPU, 50 subrequests |
| Core timeout | 45 s request timeout                         | 45 s                                      |
| CPU reported | yes, split evenly across the batch's calls   | no                                        |
| Warm unit    | one child process per `tenantId:sha256`      | one isolate per `tenantId:sha256`         |

`tenantId` is `accountId:agentId` (the account alone for a probe), so two agents never share a child or isolate. Both runtimes are metered on wall time at the Lambda memory size (`HOSTED_MCP_MEMORY_GB`), one request per batch.

#### Which runtime a row uses

```mermaid
flowchart TD
  Dep["broods deploy"] --> RT{"runtime"}
  RT -->|lambda| Node["ship Node build"]
  RT -->|auto| WB["try Workers build"]
  WB --> Ok{"10 MB or less,<br/>passes isWorkersSafeBundle,<br/>loads as a handler?"}
  Ok -->|yes| WShip["ship Workers build"]
  Ok -->|no| Node
  WShip --> Up["putMcpBundle"]
  Node --> Up
  Up --> Mark["workersCompatible =<br/>10 MB or less and scan passes"]
  Mark --> Call(["each batch: workersUrl()"])
  Call --> Recent{"Worker 422'd this<br/>bundle in the last 10 min?"}
  Recent -->|yes| Lam["Lambda"]
  Recent -->|no| Cond{"runtime is not lambda,<br/>workersCompatible,<br/>CLOUDFLARE_MCP_URL and<br/>CLOUDFLARE_MCP_API_KEY set?"}
  Cond -->|yes| Wk["Cloudflare Worker"]
  Cond -->|no| Lam
```

The scan in `packages/convex/model/isolateSafety.ts` refuses `require`, `node:` imports, `process` and `Buffer` members, `setImmediate`, `__dirname`, bare package imports, `eval` and `new Function`. Every upload path goes through `putMcpBundle`, so a row's flag never depends on which client uploaded it. Bundles over 10 MB upload through `POST /v1/mcp/uploads` instead of the request body. A self-hosted stack without the Worker runs everything on Lambda, see [self-hosting](self-hosting.md#cloudflare-mcp-runtime-optional).

#### One batch

The parallel calls of one model step reach `hosted.ts` together. `enqueueCall` parks them under `tenantId:runtime:sha256` for `MCP_BATCH_WINDOW_MS` (10 ms) or until `MCP_BATCH_MAX` (8) calls, then `flushBatch` sends one invoke. `MCP_BATCH_MAX=1` turns batching off.

```mermaid
sequenceDiagram
  participant M as model step
  participant H as hosted.ts
  participant W as Cloudflare Worker
  participant R2 as R2 BUNDLES
  participant S3 as S3 ToolBundles
  participant L as Lambda handler.mjs

  M->>H: calls A and B
  H->>H: batch, presign bundleUrl for 120 s
  alt row routes to Workers
    H->>W: POST /mcp, bearer, batch
    W->>W: bearer, schema, bundleUrl origin
    W->>R2: get sha256.mjs
    opt miss or R2 error
      W->>S3: GET bundleUrl
      W->>R2: keep a copy
    end
    W->>W: sha256 check, ensureLoaded
    alt bundle failed to load
      W-->>H: 422, or 504 on a load or download timeout,<br/>x-broods-nothing-ran
      H->>H: 422 marks bundle Lambda-only for 10 min
      H->>L: same batch on Lambda
    else Worker unreachable
      H->>L: same batch on Lambda
    else other non-200, such as 401 or 503
      H-->>M: A and B fail
    else loaded
      W-->>H: 200, one frame per request as it settles, then end
    end
  else row routes to Lambda
    H->>L: InvokeWithResponseStream, mode mcp
  end
  opt batch ran on Lambda
    L-->>H: frames, end frame with batch CPU
  end
  H-->>M: resolve A and B by id
```

- Only the Worker's own `x-broods-nothing-ran` tag, or a connection that never opened, proves no tool ran. Fallback logs `hosted MCP batch fell back to Lambda`.
- A timeout, an abort, or a broken stream after a 200 fails the batch and is never retried, because a tool may already have acted.
- A batch that ends on a batch-level `error` frame, or without a terminal frame, fails every call it has no answer for.
- The handler factory must build a fresh server per request. One process or isolate serves a batch's calls concurrently, and a shared instance would be aborted when one request's transport closes.

#### Lambda warm child

```mermaid
stateDiagram-v2
  [*] --> Spawning: no warm child for this tenant and sha256
  Spawning --> Serving: bundle on fd 3, sha256 checked, imported from memory
  Serving --> Warm: clean end frame
  Warm --> Serving: same key, under 64 batches,<br/>idle under 300 s
  Warm --> Retired: other key, or a bound reached
  Warm --> Spawning: child retired itself<br/>before reading the batch
  Serving --> Retired: error frame, timeout, crash,<br/>output over 16 MiB
  Retired --> [*]: process group SIGKILLed
```

Answers leave the child on their own pipe, fd 4. What a bundle prints to stdout is dropped, and its stderr shows up only in the error of a batch the child died in.

An unhandled rejection retires the child. Between batches it exits with code 113, which tells the handler that a waiting batch never started, so that batch goes to a new child. Both children share the batch's 30 s. Before it calls the bundle's fetch handler for a batch, the child writes a start marker (one newline) to fd 4, which the handler removes. A batch with a marker is never rerun, whatever the exit code, because a tool may have acted; neither is one that ended with any other code.

A warm child whose pipe has ended is not reused, even if its exit is not reported yet.

Before every spawn the handler also kills every other process of its user (`reapStrays`), so a bundle that escaped its group never sits next to the next child. It does so only inside Lambda (`LAMBDA_TASK_ROOT` set): on a dev box or CI runner that user owns the shell and everything else. `MCP_CHILD_MAX_CALLS` and `MCP_CHILD_IDLE_SECONDS` set the bounds, and `MCP_CHILD_REUSE=0` makes every child one-shot. The isolation model is in [security](security.md#hosted-mcp-servers).

`defineTool` and `POST /v1/tools` are retired; hosted MCP servers replace them.

## MCP Tasks server

Core is also an MCP server: `POST /mcp` (`src/harness/mcp-tasks.ts`) serves the account's agents through a fixed set of tools: `list_agents`, `ask_agent` and, for a client without tasks, `get_run`, `continue_run` and `stop_run` in place of `tasks/*`. The tool list reads nothing, so it is the same for every caller; `list_agents` joins each agent to its project and stage (`agents.scopes`). A client declaring `io.modelcontextprotocol/tasks` gets a task handle back from `ask_agent`; any other polls inline up to 50 s (`waitForRun`) and gets `continue_run` for what is left. It is a translator with no state of its own. A low-level SDK `Server` behind `createMcpHandler(factory, { legacy: "reject" })` answers each request; `McpServer` would reshape the `resultType: "task"` result. Every run read and write is replayed through core's own handler as `POST /v1/runs` or `GET /v1/runs/{runId}` with the caller's resolved credential, so stage scope, public access, user tokens, plan limits and the run-token rules stay in `integrations.ts`. A scoped key or role session gets the agents of its pinned stage that its policy allows `runs:write` on (`roleMayRun`), and its runs go under the user namespace `bsu:#<role id>:` (a key's role id is its own id), so it reads and cancels only its own.

```mermaid
sequenceDiagram
  participant C as MCP client
  participant M as mcp-tasks.ts
  participant H as handler (/v1/runs)
  C->>M: tools/call agent_1 {prompt}
  M->>H: POST /v1/runs background, fresh conversation mcp-uuid
  H-->>M: 202 runId
  M->>H: GET /v1/runs/:runId
  M-->>C: resultType task, taskId = runId
  C->>M: tasks/get
  M->>H: GET /v1/runs/:runId, then each run that carried it on
  M-->>C: working, input_required, completed or cancelled
```

- Task id: the run id, 122 random bits. There is no `tasks/list`, and every task call replays the caller's credential, so a task one key cannot read is `-32602` like an unknown one.
- Tools: `tools/list` reads `agents.listForAccount` for an account key and `listForEndpoint` for a stage key, filtered to public agents for the embeddable key. A `brt_` run token lists none until peer calls land with their own allow-list and cycle guard.
- Questions: an answer goes back as `POST /v1/runs {answers}`. Core continues the run under `<root eventId>:async-tools:<statusId>` (`asyncToolContinuationEventId`), and the asking run's row keeps saying `awaiting_input`, so `tasks/get` follows that id to the continuation.
- Approvals: a reply is a new run with nothing pointing back. `tasks/update` sends it under the event id `<waiting eventId>:approval`, and `tasks/get` follows that id.
- Both links are found with `getIngressStatusByEventId` from run to run. No row or schema field records them, and the fixed approval id makes a retried update a duplicate admission.
- Cancel: `POST /v1/runs/stop` on the task's current run, which calls `stopIngressOwner`, the path `/stop` and `stop_subagent` take. The run ends `failed` with `stoppedByUser`, which maps to `cancelled`.
- Timestamps: `createdAt` and `lastUpdatedAt` come from `GET /v1/runs/{runId}`. `lastUpdatedAt` is the later of the envelope and its polling row, since an answered question moves only the row.

- Sign-in: WorkOS AuthKit is the authorization server, the same login as the dashboard and `broods login`. `src/harness/mcp/authkit.ts` serves the RFC 9728 metadata at `/.well-known/oauth-protected-resource/mcp`, names it in every 401, and verifies an AuthKit JWT against `<WORKOS_AUTHKIT_DOMAIN>/oauth2/jwks`, audience `<PUBLIC_BASE_URL>/mcp`. With the Connect Login URI set to it, WorkOS hands the browser step to the dashboard's `/mcp-auth/start` (Standalone Connect), which lists the orgs the signed-in user belongs to (`cli.auth.mcpSignInOrgs`), checks the pick again on the server, and completes the sign-in with that org's slug as the token's `urn:broods:org` claim (`apps/dashboard/app/lib/mcpSignIn.ts`). The browser then leaves for AuthKit from the page itself (meta refresh, through a 1-minute `__Host-` cookie), never from the form's redirect, which `form-action 'self'` blocks before hydration. WorkOS matches the user by external id, so the page first sets it to the user's own WorkOS id when it is empty. The token's `sub` and org map through `cli.auth.resolveUserLogin` (`cliLoginTarget`, the `broods login` rule) to an account for an owner or admin, or for another member to their role as one unpinned policy (`memberRolePrincipal`: every deny, only org-wide unconditional allows), read again on every request. The Login URI replaces the hosted sign-in for every app in the environment, so it stays empty while the dashboard signs in through AuthKit. A token without the claim falls back to `?org=<slug>`, else the one org the user administers; a URL naming another org than the claim is refused. The dashboard's active org plays no part, so switching there never repoints a client. The token is good at `/mcp` only: its replays carry the resolved credential, and no other route accepts it.

Not built: client-side elicitation pushed to the caller mid-run, and Broods calling remote task servers.

## Add a built-in tool

Most integrations belong in an MCP server, external or hosted. Add a built-in tool only for behavior that needs core internals: the session, a sandbox or a channel.

1. Create `src/harness/tools/<name>.tool.ts` with a header comment, the model-facing schema and the execution logic.
2. Export a factory that takes only the context it needs and returns a `ToolSet`.
3. Register it in `createTools()` behind the config or session condition that enables it. `config.tools` is only for provider-defined tools.
4. If users configure it: add the field to `AgentConfig` in `src/shared/domain/agent-config.ts`, validate it in `packages/convex/model/agentRules.ts`, expose it in `packages/broods/src/resources.ts`, run Convex codegen.
5. Update the [API reference](/api-reference), the [tools guide](../guides/tools.md) and focused tests.

```ts
/**
 * Example lookup tool. Keeps the model-facing schema and the service call together.
 */

import { tool, type ToolSet } from "ai";
import { z } from "zod";

interface ExampleLookupContext {
  apiKey: string;
}

export default function exampleLookupTool(
  context: ExampleLookupContext,
): ToolSet {
  return {
    example_lookup: tool({
      description: "Look up Example records.",
      inputSchema: z.object({ query: z.string().min(1) }),
      execute: async ({ query }) => {
        const response = await fetch("https://api.example.com/search", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${context.apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ query: query }),
        });
        if (!response.ok) {
          throw new Error(`Example lookup failed: ${response.status}`);
        }

        return response.json();
      },
    }),
  };
}
```

Rules:

- One tool per `<name>.tool.ts`. Orchestration stays in `harness.ts`.
- No new Lambda, queue or worker for an ordinary external-service tool. Use an MCP server.
- Reuse provider or service SDK types. Return structured data, not prose.
- Per-account credentials live in encrypted agent config or account env vars. SST secrets are only service-wide fallbacks.
- Approval goes through `needsApproval` ([AI SDK tool approval](https://ai-sdk.dev/docs/ai-sdk-core/tools-and-tool-calling#tool-execution-approval)), never a question inside the tool.
