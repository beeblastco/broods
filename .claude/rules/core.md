---
paths:
  - "apps/core/**"
  - "apps/lambda/**"
---

# apps/core and apps/lambda

Request flow: `src/server.ts` (one `Bun.serve`, routes by path) → `harness/integrations.ts` (normalize channel, webhook or direct payload) → `harness/handler.ts` (orchestration only, keep it thin) → `harness/session.ts` → `harness/harness.ts` (model and tool loop) → the channel's `ChannelActions` for a reply. `src/accounts/handler.ts` is the admin half; `routesToAccountManage` picks between them. Design records: `apps/docs/docs/internals/` (architecture, tools-and-mcp, sandboxes, channels, security).

## Where things are not

- Route by path only, because Traefik does not pass the Host header (`passHostHeader: false` in `apps/edge/src/traefik.ts`).
- Most CRUD is not in core. Account, agent, skills, MCP, workspace files, cron, workspace, sandbox config, policy and channel record CRUD live in the Convex config plane (`packages/convex/config/http.ts`), and Traefik sends those paths there (`apps/edge/src/routes.ts`). Core keeps the runtime side: invocation, skill and MCP bundle loads, workspace mounts and file reads, sandbox lifecycle verbs, `/v1/cron-runs`, account-delete cleanup.
- `src/shared/` is only for code both handlers use; harness-only code stays in `src/harness/`.
- Never compile or import user code in core. `/v1/apply-runs` runs `bun install` and `broods deploy` in the `APPLY_SANDBOX` sandbox instead.
- `/mcp` (`harness/mcp-tasks.ts`) is a stateless translator that replays through core's router as `POST /v1/runs` or `GET /v1/runs/{runId}`. Put run or auth rules in `integrations.ts`, never there.
- The `machine` daemon socket is the only WebSocket core serves. `shared/machine-socket.ts` is its one wire contract, bundled by the CLI and the gateway, so zod stays its only import.

## Runs and leases

- Core runs a single replica: the machine registry and the worker queue are in memory. Scale by `MAX_INPROCESS_WORKERS` and pod size, never replicas.
- Every run, channel turns and sync SSE runs included, goes through `dispatchInProcessWorker`. Never run the agent loop inline in a webhook: a burst would OOM the 1 GiB pod. Pass the run's lease: a freed slot goes to the account with the fewest running, one account never holds the last slot, and runs without a lease count as one account. A channel webhook awaits admission, then acks within `CHANNEL_ACK_BUDGET_MS`.
- Every lease take and give-back goes through `harness/ingress.ts` (`acceptIngress`, `takeNextIngress`, `releaseIngressOwner`, `recoverQueuedIngress`), because that is how the pod knows which leases it holds for SIGTERM recovery. A lease taken around it is locked 15 minutes on a restart.
- The ingress drain mutates ownership: emit an owner-gated side effect before you dispatch the next ingress, never after.
- Keep the SSE path alive when simplifying: handlers return a streaming Web `Response`, and work after the response goes through `ctx.waitUntil(...)`.
- A run 3 minutes from its slot deadline yields at a step boundary (`context.yieldSlot`), keeping its lease, up to `MAX_RUN_SLOTS`; only its last slot ends with a tool-free answer.
- A cron run's stored instructions never reach the model bare: `withScheduledRunContext` frames them with what fired and when.
- A cron-fired run (`session.trigger === "cron"`) withholds every schedule tool, because it reads its own instructions as a fresh request and would act on its own job; subagents inherit the flag. An `at(...)` job deletes its row when its run settles, so never assume a cron row survives a run.

## Tools

- A new tool must be registered in `src/harness/tools/index.ts`, or it silently does not exist in the compiled binary. Logic goes in the tool's `execute`. Option validation goes in `normalizeToolsConfig` (`packages/convex/model/agentRules.ts`) only when the tool takes `config.tools.<name>` options.
- Never wrap a tool `execute` in a plain `async` function. The AI SDK streams a tool only when `execute` returns an AsyncIterable; an async wrapper returns a Promise and the tool silently returns `{}`. Every wrapper goes through the shape check in `harness/tool-execute.ts`.
- `denyTools` applies to the finished ToolSet in `tools/index.ts`. A sandbox tool name written into `config.tools` throws "not a supported tool" and kills the run.
- A client-executed provider tool must stand in for a sandbox tool (`tools/sandbox-stand-in.ts`), and approval and OPA judge it as that tool (`asSandboxToolCall`), or a `workspace.exec` deny never sees it.
- One duration per tool call: `toolSpanDurationMs`. Span, observability row, event, summary and logs all quote it.

## Workspace mounts

- Every workspace is a file system disk (`harness/sandbox/file-system-mount.ts`), and every sandbox drives its mount with `file-system session` through `harness/sandbox/file-system-session.ts`. Never guess a mount's state in shell: a new need is a flag of that command. The token rides only the env of `up`, an exec of its own, so it never reaches the agent's command or its `/proc` environ.
- Whatever runs in a sandbox runs inside `inSandbox`, and its script through `inWorkspace`, or it can write to the bare folder under the mount. A capture or a pause runs inside `closeSandbox`, a delete through `deleteSaved`. Never call one of these from inside another for the same sandbox.
- A run's `notice` says writes were lost. Read it only with `tellNotice`, where a model or a person gets the text: that acknowledges it. Drop the result and it comes back with the next command.
- A `lambda` MicroVM runs the same commands itself, from its image's `/run` hook on (`fileSystemMountTarget`).
- A `worker` sandbox has no FUSE: its Worker reads the disk over `/v1/file-system` (`src/file-system-files.ts`), core's pass-through to the file server's API, with a per-command `aud: "files"` token for that disk and account (a mount token is refused there). That route is read before the body is turned into text, because uploads are bytes.
- Core reads workspace files over the file server's admin API only, never a bucket.

## Hosted MCP and isolates

- `harness/frames.ts` is the NDJSON frame protocol shared with `apps/lambda`, `apps/cloudflare-mcp` and `hook-runner.ts`. `t` first and `id` second on every frame is load-bearing: the handler finds the terminal frame by byte prefix. Core and the runners roll together.
- One invoke carries a batch keyed `accountId:agentId:sha256`, and the warm child is keyed the same, so two agents never share a child. A tenant bundle must build a fresh MCP server per request, because requests in a batch run concurrently and the SDK aborts every in-flight handler on a shared instance.
- Placement: a `workersCompatible` row goes to Cloudflare when `CLOUDFLARE_MCP_URL` and `CLOUDFLARE_MCP_API_KEY` are set, the row is not pinned to Lambda, and the Worker has not answered 422 for that bundle in the last 10 minutes. Only an answer tagged `x-broods-nothing-ran` or a connection that never opened is rerun on Lambda; anything after the Worker answered is never retried, because a tool may have acted.
- A tenant bundle is never imported from a `data:` URL (`createRequire` rejects it); `child-runner.mjs` serves it under a synthetic `file:` URL via `module.registerHooks`. The bundle arrives raw on fd 3 and frames leave on fd 4, so a bundle's stdout never reaches the parser. Secrets ride request headers; there is no `process.env` in the child.
- The MCP child's `cpuUsec` is metered as `type: "mcp-sandbox"`, never as the `lambda` sandbox provider, which would bill it as the agent's own MicroVM.
- The isolate tier is neither Node nor a browser: a hook bundle reaches only `isolate/runner/web-globals.mjs` plus the timers, fetch and console in `runner.mjs`. Widen it together with `isIsolateSafeBundle` (`packages/convex/model/isolateSafety.ts`), or an upload check turns into a runtime ReferenceError. Never pre-fill the isolate pool; the pod has 1 GiB.
- Keep MCP host code out of `src/harness/sandbox/`; the MicroVM sandbox is a different plane.

## Channels and records

- Webhook URLs never name an agent: `/v1/webhooks/{acct}/{channel}` (production) and `/v1/webhooks/{acct}/dev/{endpointId}/{channel}` (one stage). The verifying agent config parses and replies; the `channelRecords` row then picks who runs. A stage URL with no agent is a 404, never a fall back to the account scan. A `routesEachEntry` adapter (WhatsApp, Messenger, Instagram) drops entries it does not own instead of returning 401.
- A channel record narrows and adds, never grants. Only `applyChannelRecord` (`shared/domain/channel-record.ts`) applies one, so every channel gets the same checks. Instructions and policies may be added; a workspace the agent does not already attach is dropped, because attaching one creates file tools.
- `replyIn` is reply placement, not policy: it rewrites the message `source` once, right after the record resolves. Only Slack implements `applyReplyIn`.
- A new channel: `src/shared/<channel>-channel.ts` implementing `ChannelAdapter`, wired into `integrations.ts`; replies stay in its `ChannelActions`. A bot command is an entry in `src/shared/commands.ts` and never imports a channel module.
- Format replies with the channel SDK's formatter; hand-roll only when the provider ships no SDK.

## Models and stored state

- A new model provider: add it to `packages/convex/model/modelProviders.ts` (the source of truth), then the `@ai-sdk/*` dependency and one line in `modelProviderFactories()` (`harness/provider.ts`); the return type fails the build on drift. Write no per-provider settings validation.
- On a `STORED_ITEM_PROVIDERS` provider (OpenAI, Azure) an assistant message replays as a reference to the provider's stored item, so reasoning must be persisted and pruned all or nothing, and every tool call kept. Reasoning and item ids replay only to the same model.
- A tool call with no result is dropped with its reasoning and item ids on every provider (`withoutUnresolvedToolCalls`), not only stored-item ones.

## Identity and secrets

- Every run acts as a principal (`shared/domain/principal.ts`): one agent of one account plus the delegation chain. The chain is never guessed. The `brt_` run token is minted per sandbox exec and may only read its own agent's runs.
- Four secrets, one job each, no fallback, all required at boot: `SERVICE_AUTH_SECRET`, `STAGE_TICKET_SECRET` (also derives run-token, trace-content and harness-checkpoint keys by HKDF; rotating it makes older sealed values unreadable and starts harness chats fresh), `TERMINAL_TICKET_SECRET`, `MEDIA_TICKET_SECRET`. `ADMIN_ACCOUNT_SECRET` and `ACCOUNT_CONFIG_ENCRYPTION_SECRET` are env vars on core and Convex, not SST secrets.
- `opa/broods_authz.rego` is the policy source of truth but deploys from `../infra`, not with the container: a rego change also needs an infra PR, and `opa-policy-check.yaml` checks the deployed copy.

## Build and tests

- Run tests from `apps/core`: `bunfig.toml` preloads `tests/helpers/no-network.ts`, so an unstubbed fetch off loopback throws. `bun run test` isolates each file; a plain `bun test` over many files shares one module registry and leaks mocks.
- `tests/agent-context-budget.json` pins the bytes core sends the model and is asserted equal. Touch prompt or tool text, rerun it and write the new numbers.
- Never annotate a Convex result type at the call site; the static generated API types it.
- Reach the Convex API only through `adminQuery` / `adminMutation` (or `runtime.query` / `runtime.mutate`), never `getConvexClient().query(...)` with a cast. A `v.any()` result is typed `any`; tighten the validator instead.
- A type the SDK reaches through `shared/domain/*` must resolve to source, or `npm i broods` degrades it to `any`.
- `src/shared/.generated/compaction-prompt.ts` is generated by `scripts/compaction-prompt.ts` (`COMPACTION.md`); never hand-edit.
- The harness-v1 adapters (`deepagents`, `opencode`) read bridge files the binary does not embed; root `patches/` fixes that per exact version. Bumping one: `bun scripts/harness-bridge-patches.ts`, then `bun install`.
- File header comment only when path and exports do not tell the file's role: three lines at most, never a function list, one blank line before the first import.
