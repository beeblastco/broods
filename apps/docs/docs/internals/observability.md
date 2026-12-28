# Observability

The log and trace pipeline: where each line goes, how it is redacted, and how the dashboard and `broods logs` read it back. What users see is in the [observability guide](../guides/observability.md). Paths are relative to `apps/core/`.

## Pipeline

```mermaid
flowchart LR
  subgraph Platform["platform services"]
    Core["core<br/>log.ts emit()"]
    NATS[("NATS JetStream<br/>OBSERVABILITY")]
    Coll["OTLP collector<br/>OTEL_EXPORTER_OTLP_ENDPOINT"]
    Loki[("Loki")]
    Tempo[("Tempo")]
    GW["gateway<br/>observability socket"]
  end
  subgraph AWS["AWS, per stage"]
    VM["MicroVM guests"] --> CW["CloudWatch<br/>/broods/stage/microvms"]
    CW -->|"subscription filter"| Fwd["sandbox-log-forwarder<br/>Lambda"]
  end
  Core -->|"stdout, all levels"| Std["container logs"]
  Core -->|"OTLP logs + spans"| Coll
  Core -->|"INFO, WARN, ERROR<br/>with a deployment context"| NATS
  Fwd -->|"OTLP /v1/logs"| Coll
  Coll --> Loki
  Coll --> Tempo
  NATS -->|"replay 30 min, then live"| GW
  Loki -->|"backfill, sandbox poll"| GW
  Tempo -->|"backfill, fetchTrace"| GW
  GW --> Clients["dashboard Monitoring + Tracing<br/>broods logs, stream, dev"]
```

`emit()` in `src/shared/log.ts` is the one place every core line is redacted, then written to three sinks. A failing sink never blocks the others or throws into the agent path.

| Sink   | Levels            | Role                                                                                                                   |
| ------ | ----------------- | ---------------------------------------------------------------------------------------------------------------------- |
| stdout | all               | CloudWatch fallback and the source for metric filters                                                                  |
| OTLP   | all, best effort  | long-term store in Loki and Tempo. Gen-AI spans come from `@ai-sdk/otel` on the same tracer, without inputs or outputs |
| NATS   | INFO, WARN, ERROR | the live path. Only with an observability context, so channel and cron runs skip it                                    |

`console.*` in a code hook comes back as a `log` frame on the NDJSON protocol, and the host re-emits it through `emit()` with the run's context, tagged `source: "user-code"`. Stderr would be lost, because the pooled worker discards it.

## Tenant scoping

Logs and spans carry the same attributes, so a span, its logs and the live stream correlate: `account_id`, `project`, `stage`, `endpoint_id`, `agent_id`, `conversation_key`, `trace_id`. NATS subjects encode the routable part (`src/shared/nats.ts`):

```text
<env>.v1.<accountId>.<project>.<base64url(stage)>.{logs|traces}.<endpointId>
```

`<env>` is the deployment's `DEPLOYMENT_ENVIRONMENT`, so dev and production never share a subject. The `OBSERVABILITY_<env>` stream binds `<env>.v1.*.*.*.logs.>` and `<env>.v1.*.*.*.traces.>`, file-backed, keeping 2 hours, 512 MiB and 20,000 messages per subject. Nothing purges it early. Loki and Tempo own everything older.

## The observability socket

The dashboard Monitoring and Tracing tabs and `broods logs`, `broods stream` and `broods dev` read through the gateway (`apps/gateway/src/observability.ts`):

```mermaid
sequenceDiagram
  participant C as dashboard or CLI
  participant G as gateway
  participant Core as core
  participant N as NATS OBSERVABILITY
  participant L as Loki

  C->>G: WS upgrade to /v1/projects/:project/stages/:stage/observability/ws
  G->>Core: POST /v1/internal/observability-scope
  Core-->>G: account, project, stage, ticket expiry
  G->>G: 403 scope_mismatch if the path differs
  C->>G: subscribe logs, backfill: n
  G->>N: ordered consumer, last 30 minutes
  N-->>C: replayed lines, then live lines
  G-->>C: ready
  G->>L: stepped query: 1 h, then 1 day, then 30 days
  L-->>G: older lines
  G-->>C: closing backfill message, error set on failure
```

Traces take the same path with a Tempo search in place of the Loki query. A traces subscribe may carry `agentId`: the search then adds an `agent_id` tag, and `ready` echoes `agentId`. With `dreams: true` it adds `task.kind="dream"`, which only a dream's root carries, so a busy agent's chats do not bury its dreams. A gateway that predates the field ignores it and sends no echo, so `broods runs --agent` falls back to scanning the newest 500 traces and filtering them itself.

For traces with `backfill`, the gateway sends the tasks that are still running first. It reads the 30 minute replay before it sends it, for at most 2 seconds or about 16 MB, and sends the tasks still running at the end of what it read, those that started last first, up to about 1 MB, without a `seq`; the replay sends the same rows again in their turn. The first history trace and the closing message wait for them: for the reading, and until a slow client has room for what goes ahead. After 5 seconds of sending no further task goes ahead. So a client on a slow link sees a run in progress at once, also behind a proxy that buffers megabytes. It reads old rows first, so with a larger replay the tasks that just started come in their turn. All tabs of a gateway together hold back about 64 MB, because a slow client keeps its part until its rows are sent; past that no tab reads further ahead, so one that opens then gets every row in its turn, and one that was still reading sends the running tasks it has found. Core publishes a running row when the run starts, once more a moment later with the tools, and again after a step only when there is sandbox CPU to report, so a run of more than 30 minutes without a sandbox is not sent ahead. A failed Tempo search does not wait for them; single trace lookups that failed are counted in the closing message, which does. With `afterSeq` the rows after the cursor are the replay, so a list that reopens gets its new running tasks first too. When `range` ended before the replay starts, nothing is sent ahead and the history does not wait. The closing message ends the history alone: live rows of the replay can still be on their way.

Each core log line carries a `logId`, so a client drops the Loki copy of a line it already got live and keeps two lines that only look alike.

| Limit               | Value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Credential          | stage ticket `bdts_` (15 min), or a read-only `bdob_` (5 min at most, [the dock agent](security.md#the-dock-agent-reading-logs)). The runtime key is refused. Closes `4419` at expiry; reconnect fresh                                                                                                                                                                                                                                                                                                                                                                                                  |
| Revalidation        | core asked again every minute; a refusal closes `4401`, an outage keeps the socket                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Loki backfill steps | 1 h in 5 s, 1 day in 10 s, 30 days in 15 s. Stops at the first step that fills a page or times out                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Tempo backfill      | 7 day search in 15 s, then 6 trace lookups at a time, 5 s each, sent newest first in chunks of 12                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `fetchTrace`        | one trace by id, filtered to the socket's scope (Tempo's lookup is not tenant-scoped), shared 5 min                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Backpressure        | over 512 KiB unsent: a live row waits up to 5 s, then it is dropped; a live log also as soon as 10,000 rows or about 32 MB are queued. Later rows of that subscription carry no `seq`, so a resume brings it back. The gateway drops no history: a trace waits up to 5 s until nothing is unsent, so live rows go between two traces, then until at most 512 KiB is, for 2 minutes in all. The closing message of traces and the error of a log page wait for the same 512 KiB; a page of logs does not wait. After 2 minutes without room they are sent anyway, which can close a socket that is stuck |

`ready` carries `seq`, a cursor for the point the live relay starts after, and each live `log` and `span` carries its own. The cursor is the stream sequence sealed under a key for that stage: the stream is shared by every tenant, so a raw sequence would show its gaps, and with them other tenants' traffic rate. A client that kept its entries reconnects with `{ afterSeq }` in place of `backfill`: the relay starts after that point, so nothing is replayed and no history is read again. The dashboard does this when its history loaded and its cursor is under 30 minutes old (the stream keeps 2 hours); a DEBUG view and a sandbox tail always load in full, since their lines never ride NATS. A list reopened within 30 minutes sends `afterSeq` together with `backfill`: its history page is read again, but the rows it still holds are not replayed. It loads in full when it dropped a row the cursor covers because that row was outside its range. An `afterSeq` the gateway cannot open or the stream cannot vouch for falls back to the 30 minute replay: one sealed for another stage, one past the stream's last sequence, one whose next entries were already evicted, or any cursor when the stream is under 30 minutes old (it was recreated).

A live list holds 5,000 rows, plus room for the history it loaded: the newest page, older pages and lookups. A reload caps that room at the rows its range holds and counts its newest page once, so a list left open does not grow without end. Past that the oldest rows leave it, a task only as a whole. These stay on top of that number: a task that waits or is open, a run or step still going for 45 minutes after it started, and the drawn rows while someone reads further down or filters. Tokens Usage keeps only the runs still going. The chosen range comes first: "Last hour" moves with the clock, so a row that turns an hour old leaves the view, also when it is open.

A dropped run that began before the next older page comes back with that page. When a newer one was dropped, the end of the list says to choose a time range. While that run lies in the range the list asks for no older page, or a tab nobody looks at would ask for one with every new row. Choosing another range keeps the rows that both ranges show, unless the list dropped rows of the new range or holds more than 5,000 of them: then that range loads anew.

Frames to a browser are compressed with `permessage-deflate`: a trace backfill is about a fifth of its JSON on the wire. The gateway tells a browser by its `Origin` header. Other clients still negotiate the extension but get plain frames, because Node's built-in WebSocket reads the gateway's deflated frames as empty text. The terminal and machine relays are sent as they come.

A subscribe with `backfill` always gets a closing `backfill` message, with `error` set when Loki or Tempo failed, so a client can tell an empty stage from a failed query. When the same span arrives from NATS and Tempo, the dashboard keeps the richer or terminal copy, since Tempo truncates large attributes.

## Bounded history

A subscribe can carry `range: { from, to }` in epoch milliseconds, with `from < to` and a maximum width of 30 days. Each bounded backfill frame echoes `range` so clients reject a gateway that ignored it; the closing frame carries `nextTo` when older history remains in that range. Continue with the original `from` and the returned `to`; an empty page is not necessarily the end. An error preserves partial rows but does not certify coverage, so retry the same page.

The dashboard requests 50 rows and starts at one hour. Loki receives one backward query covering at most one hour, with a 10-second budget and one extra row to detect truncation. Tied millisecond groups stay on the next page; a group larger than the page fails explicitly instead of skipping records. Sandbox history uses the same bounded path without opening its live poll for a history-only read.

Tempo 2.7 returns arbitrary matches when a search fills its limit. Bounded searches halve the newest one-hour window until all matches fit, with a 12-second budget for the page. Older traces overlapping the window can consume search slots: the gateway increases the summary limit up to 501 to establish complete coverage before filtering by start time. If coverage remains uncertain, it returns an error without advancing the cursor. The budget counts the time Tempo takes for the search and the trace lookups, not the time the client takes to read: once it is spent, no further batch starts and the page ends with an error. A batch that started before that is still sent, so a last batch can run over it and the page then ends without an error. Full trace details still load in batches of six, using the existing shared cache. A saturated one-second window returns an explicit error. Older clients without `range` retain the widening Loki and seven-day Tempo behavior above.

The SDK waits up to 15 seconds for `ready`, then allows 45 seconds between history frames so a backend failure can reach the caller. This does not extend the hosted MCP runner's own execution limit. Bounded queries reduce the backend work; increasing the SDK timeout alone does not fix it.

## Traces

Every top-level run is its own trace: `agent.task` for a request, `agent.cron` for a scheduled run, `agent.subtask` for a subagent, `agent.dream` for a [dream](../guides/memory-and-sessions.md#dreaming). The root span closes in one of these states:

```mermaid
stateDiagram-v2
  [*] --> running
  running --> ok: completed, nothing open
  running --> error: failed
  running --> needs_input: open question or approval
  running --> waiting: subagent, async tool or background job
  needs_input --> [*]
  waiting --> [*]
  ok --> [*]
  error --> [*]
```

OTel only has ok and error, so the state rides in `task.state` with `task.waiting_on` (`question`, `approval`, `subagent`, `tool`), and the gateway restores it on backfill.

- The root and every model step record `model.system`, the whole assembled prompt, with `model.system_part_count` and `model.system_chars`.
- `agent.environment` is the live `<environment>` block (clock, reply target, where `bash` can run). It is added after the history, never stored in it, and recorded on the trace. The system prompt has no clock, so it stays a cached prefix. On Anthropic and on the `openai` provider from GPT-5.6, a prompt cache breakpoint ends the stored system prompt and the history, right before this block, so the next run reads both from cache. Azure and ChatGPT plan runs get no OpenAI breakpoint. A `custom` endpoint serving a GPT model (`gpt-6-luna`, or a proxy id like `openai/gpt-6-luna`) gets the conversation's `prompt_cache_key` in the request body, so a long run keeps landing on the server that holds its prefix. A custom endpoint serving Claude (`anthropic/claude-sonnet-5`) gets Anthropic's `cache_control` on the same two breakpoints and on each step's latest message, the convention Claude proxies such as LiteLLM follow. Other custom models get neither, since their servers cache prefixes on their own. Each step's `model.cached_input_tokens` shows what was read.
- `tool.input` and `tool.output` hold at most 32,000 characters. Images and files show type and size, not bytes.
- Each model step splits into time to first token, streaming and tool wait.
- A compaction is a `phase.compaction` span with the messages it folded and its summary calls' `model.*` tokens, priced like a step. An auto-compaction sits under the turn that triggered it and adds its tokens to that run's usage row. `/compact` never runs the model loop, so it is a root of its own with a usage row of its own. Both log `session.compacted` with the same counts.
- A dream is a `task` root on the conversation `dream:<dreamId>`, with one `model.step` per model call and one `phase.dream.<kind>` span per memory change. Its `task.input` is the subject the model gave the night. It records no chat text and no memory file, only the title and the note of each change. The Tracing tab marks dreams and scheduled runs with a color, and finds dreams under `channel:dream`.
- The Tracing tab shows one row per request: runs sharing its `task.id`, runs it resumed (`task.root_id`) and its subagents (`parent.trace_id`) nest under it. A failed `task` or `cron` root has a Continue button that posts `continue: true`.
- A scheduled run's root carries `cron.name`, `cron.schedule` and, when the schedule has one, `cron.timezone`, so a reader can name the run without the `<scheduled-task>` wrapper the model reads. The Tracing tab shows the name and the cadence in words, and "Scheduled run" for a run recorded without them; the SDK's run list returns the name as `schedule`.
- The selected run's waterfall has a time axis. While the run is live, its clock ticks every second, so bars grow toward a now line. A failed span turns red, with its `error` on a line under it. A span with `model.attempts` above 1 or a `tool.retry.count` reads Retried, with its `model.retry_wait_ms` at the start of its bar. Each parent counts the issues under it, the header counts failed and retried spans, and the axis marks when each issue happened.
- Config mutations and run completion go to the audit ledger; see [security](security.md#audit-ledger).

## Sandbox output

Sandbox output takes three roads. Only the second is a log stream.

```mermaid
flowchart TD
  subgraph core["core"]
    Exec["sandbox tool result"] --> Span["tool.call span<br/>tool.output, 32k cap"]
    Life["reserve, exec, terminal, terminate"] --> Audit["Convex sandboxAuditEvents"]
  end
  Span --> Tempo2["Tempo, Tracing tab"]
  Audit --> Sheet["Instances sheet Activity"]

  subgraph microvm["lambda provider"]
    VM["guest stdout and stderr"] --> CW["CloudWatch<br/>/broods/stage/microvms"]
  end
  CW -->|"subscription filter"| Fwd["sandbox-log-forwarder"]
  Fwd -->|"OTLP"| Loki2["Loki, service broods-sandbox"]

  subgraph workdir["sandbox provider host"]
    Sbx["sandboxd journald, firecracker.log"] --> Coll["host collector, not built"]
  end
  Coll -.-> Ops["Grafana, operators only"]
```

1. Tool output, every provider. The harness puts the redacted result on the `tool.call` span instead of logging it. Lifecycle actions go to `sandboxAuditEvents`. The Logs tab sees almost none of this.
2. Background job output, on `lambda`, workdir and Daytona. Core reads it from the machine (`src/harness/job-watch.ts`, see [sandboxes](sandboxes.md)) and posts whole lines to `OTEL_EXPORTER_OTLP_ENDPOINT` under service `broods-sandbox`, `source` `sandbox-job`, after removing the run's secret values. Labels are the account, project and stage; the sandbox, job, command and trace id are structured metadata. It waits for the collector, not for Loki, and sends a refused batch again; a batch the collector calls invalid or too large (400, 413) is dropped with a warning. A run that holds sensitive content ships nothing. A takeover ships only when a keyed hash of the rebuilt secret values matches the launch's and the launching run is marked as ended without sensitive content (`isRunClean`). A line's time is an estimate between two reads.
3. MicroVM guest output. What else the guest writes (the `/run` hook) goes to `/broods/<stage>/microvms` (`MICROVM_LOG_GROUP_NAME`) and through the forwarder to Loki.
4. The `sandbox` provider's host is not wired yet. Its journald and Firecracker logs carry no tenant, so a future host collector would ship them to operators only.

How a guest line earns tenant labels:

```mermaid
sequenceDiagram
  participant Core as core microvm-executor
  participant VM as guest
  participant CW as CloudWatch
  participant F as sandbox-log-forwarder
  participant O as OTLP collector

  Core->>Core: stream name accountId/project/stage/uuid/mac,<br/>mac = HMAC keyed by OTEL_EXPORTER_OTLP_HEADERS
  Core->>VM: launch with logStream, stored on the instance row
  VM->>CW: stdout and stderr lines
  CW->>F: gzipped batch via subscription filter
  F->>F: verify mac, redact patterns
  alt mac valid and scope not "-"
    F->>O: account_id, project, stage labels,<br/>sandbox_id as structured metadata
  else forged or unscoped name
    F->>O: line shipped unlabeled
  end
```

A guest can read the VM role and create any stream in the group, so only a name core signed earns tenant labels. The VM id rides as structured metadata, so an ephemeral VM never becomes a new Loki stream. The forwarder and its filter deploy only when the stage has `OTEL_EXPORTER_OTLP_HEADERS`, the same credential core ships with.

The Sandbox page's Logs tab and `broods logs --sandbox all` subscribe with `{ allSandboxes: true }`, which reads only `source` `sandbox-job` lines. The Instances sheet Logs tab and `broods logs --sandbox <uuid>` subscribe with `{ sandboxId }`. Sandbox lines never pass through NATS, so the gateway polls Loki every 2 s over a 3 minute lookback (the newest 5,000 lines, 5 s per poll; a stage that prints more between two polls has the rest in Loki, not in the live tail), dropping lines it already sent; CloudWatch redelivery can land lines a minute or two late. Sandbox backfill reads one day in 15 s, because the structured-metadata filter scans every chunk in the window. The deployment stream's backfill excludes `broods-sandbox`, so the Monitoring tab matches its live relay.

## Runtime telemetry

Core writes compact JSON lines for metric-bearing events, so CloudWatch Logs Insights and metric filters can graph usage:

| `eventType`                            | Carries                                                                                        |
| -------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `model.step.finished`                  | per-call `durationMs`, `usage`, response id, model, provider metadata, warning and tool counts |
| `model.invocation.finished`, `.failed` | status, run `durationMs`, total `usage`, step and tool counts, `toolsUsed`, `toolUsage`        |
| `tool.call.finished`, `.failed`        | `toolName`, `toolCallId`, `durationMs`                                                         |
| `model.step.warnings`                  | provider warnings                                                                              |
| `session.compacted`                    | summary `usage` over all its calls, `modelCalls`, messages folded, `durationMs`                |

Common fields: `accountId`, `agentId`, `conversationKey`, `eventId`, `modelProvider`, `modelId`, `stepNumber`, `durationMs`.

A `tool.call` span for off-process work carries `tool.compute.type` and `tool.compute.cpu_usec`: `sandbox` (host cgroup), `lambda` (image `getrusage`) or `mcp-sandbox` (hosted MCP, an even share of its batch's CPU; Cloudflare reports none). The same samples sum per task into the `sandboxUsage` field of `taskUsage`.

A rate-limited MCP call waits out the window and retries inside the call, up to three times. Its span then carries `tool.retry.count` and `tool.retry.wait_ms`, so a slow call shows whether the server or the waits took the time. A failed `tool.call` has no `tool.output`; its error text is the span's `error` (the OTel status message).

Prompts, full tool payloads, request and response bodies and response headers are not logged by default.

## Security

- One chokepoint. `log.ts` redacts by key name with `isSecretName` (`packages/convex/model/secretNames.ts`) and scrubs every string against sensitive env values and the run's own secret values. Every log line and span attribute (`task.input`, `model.input`, `tool.input`, ...) goes through it. A run's secret values include every `envVars` and `runtimeVariables` value, except one named `GIT_AUTHOR_NAME`, `GIT_COMMITTER_NAME` or ending in `EMAIL` that is not secret by `isSecretName`, so a commit author is not scrubbed from every line. Pattern rules also catch `Bearer` and `Basic` values, query-string secrets, every `b`-prefixed Broods credential (`bsk_`, `bask_`, `bpdk_`, `bcli_`, `bcode_`, `bsts_`, `bdts_`, `brt_`) and well-known third-party credentials pasted into a message: GitHub (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`), OpenAI and Anthropic `sk-`, AWS access key ids (`AKIA`, `ASIA`), Slack `xox*-` and `xapp-`, Google `AIza` keys and `ya29.` access tokens, and JWTs.
- Sensitive MCP tools. `createTools` maps the model-facing name of every tool on a row with `sensitive` set to its mark: `true` (revealable) or `"hash-only"`. The run's `Session.holdsSensitiveContent` takes that mark when one starts or appears in a step's tool calls, when a loaded history row carries `sensitive`, or when the parent session held it at a subagent's start; a child that held it sets it on its parent when it completes, and a late answer that resumes the parent carries `sensitive` on its ingress message, which marks the session that stores it. `markSensitive` never lowers `"hash-only"` back to `true`, so a hash-only mark wins for the rest of the conversation. A listed tool name the server does not offer hides every tool of that server. From then on `runAgentLoop` writes every content attribute (`task.input`, `model.input`, `model.system`, `model.response`, `model.reasoning`, `model.tool_calls`, `model.tool_results`, `tool.input`, `tool.output`, `task.questions`) as `hmac-sha256:<hex>` (`src/harness/trace-content.ts`): HMAC-SHA256 of the sorted-key JSON, keyed by HKDF-SHA256 of `STAGE_TICKET_SECRET` with the account id as salt and info `broods-trace-content`. Rotating that secret changes every later hash. While the mark is `true`, the run also keeps each value's text, redacted and capped like a plain attribute, until its span has an id; then `sealHashedAttributes` writes `<key>.sealed` beside the hash: AES-256-GCM under a second per-account key (same HKDF, info `broods-trace-content-seal`), as `aes-256-gcm:` and then one `<iv>.<ciphertext+tag>` pair in base64url per 1480 bytes of text, joined by `,`, so a value cut at Tempo's default 2048 bytes still opens its first chunk, with the account id, the stage's `endpointId` (`stage-<stage id>`, so a renamed stage keeps it and a stage recreated under the same names does not), trace id, span id, attribute key and, after the first, the chunk's index as additional data, so a value opens for no other step, field or stage. An empty text always seals to `SEALED_EMPTY_CHARS` characters, so the dashboard, the CLI and the SDK show it as empty without a reveal; an error with an empty message keeps its recorded type and hash. A recorded error seals its message the same way as `error.sealed` (key `error`), and `model.attempt_errors` is content like any other. Only `POST /v1/traces/{traceId}/reveal` (`src/harness/trace-reveal.ts`) opens one: it takes the step's sealed values from the caller, calls Convex `audit.ledger.recordTraceReveal`, which reads the viewer's current `traces:reveal` (owner and admin tiers, or a role policy scoped like any dashboard permission) and writes `trace.revealed` or `trace.reveal_refused` in the same commit, then answers each field's text, ending in `...[truncated]` when storage cut it short, or `null` when nothing opens (another scope, a rotated secret, or a value cut short before text was sealed in chunks). The viewer is the `viewer` the dashboard's or `broods login`'s `bdts_` ticket carries; any other credential (deploy key, role token, account secret, agent token, the operator admin key) is refused with a 403 before the audit call, so a looping caller cannot fill the log. Core opens the fields before the audit call only to log which ones opened (`opened` in the row's details). A failed audit write reveals nothing. Trace spans in Gateway, NATS, Tempo and Grafana only ever hold hash and ciphertext for these attributes, and PostHog gets neither (its attribute allowlist); the response stream is not a trace and keeps its text. Every event the session stores carries the mark (`sensitive: true` or `"hash-only"`), so a compaction summary and every later turn inherit the mark. The policy decision log drops `toolInputPreview` for those calls. Every recorded error (span error, root span, `Tool call failed` and run failure logs) becomes `<type>: hmac-sha256:<hex>` (`hashedErrorText`), the type read from the error's `code`, `type` or `name`, never its message, and the log's `errorDetails` is dropped; on a span, a revealable run also writes `error.sealed`. What the model gets as the tool result, the response stream, stored history, webhooks and hooks are untouched.
- The forwarder applies only the pattern half: it cannot know a run's secret values. A guest that echoes an injected secret shows it to its own account and to operators. Treat sandbox stdout as untrusted.
- A sandbox tail is scoped like any socket: the Loki selector comes from the ticket's account, project and stage, and `sandboxId` only narrows it. It must be the UUID shape core mints.
- Retention: CloudWatch keeps the MicroVM group 30 days, Loki keeps 30.
