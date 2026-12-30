# Sandboxes

How core runs sandbox tools on each provider. Users configure sandboxes through the [sandboxes guide](../guides/sandboxes/index.md). Paths are relative to `apps/core/src/harness/sandbox/` unless noted.

## Where sandboxes run

Core owns every call. Providers only run commands; reservations, ids, env and limits stay in core and Convex.

```mermaid
flowchart TB
  subgraph core["apps/core"]
    TOOLS["sandbox tools<br/>bash read write edit glob grep"] --> REG["EXECUTORS registry<br/>index.ts"]
  end
  REG -->|"reservations, instance rows"| CVX[("Convex")]

  REG -->|"RunMicrovm, POST /exec"| MVM["lambda: AWS Lambda MicroVM<br/>lambda-sandbox server"]
  REG -->|"workdir API"| WD["sandbox: workdir node<br/>Firecracker"]
  REG -->|"SDK"| DAY["daytona"]
  REG -->|"SDK"| E2B["e2b"]
  REG -->|"SDK"| VER["vercel"]
  REG -->|"HTTPS, bearer"| CFW["cloudflare: bridge Worker<br/>apps/cloudflare-sandbox"]
  CFW --> DO["Sandbox Durable Object<br/>one per sandbox id"] --> CT["Container"]
  REG -->|"HTTPS, bearer"| WRK["worker: fast Cloudflare V8 Worker<br/>apps/cloudflare-worker"]
  ISO --> DW["Dynamic Worker per sandbox id<br/>just-bash"]
  ISO --> R2[("R2: stored disks")]
  REG ---|"machine frames"| GW["apps/gateway"]
  GW ---|"/v1/machines/ws"| DAEMON["machine: broods machine daemon"]
  REG -->|"POST :endpoint/exec"| CUSTOM["custom: account server"]

  WD -->|"file-system mount"| FS[("The file server")]
  DAY -->|"file-system mount"| FS
  VER -->|"file-system mount"| FS
  DAEMON -->|"file-system mount"| FS

  MVM -.->|"guest stdout, stderr"| CW["CloudWatch<br/>/broods/:stage/microvms"]
  CW -.->|"subscription filter"| FWD["apps/lambda<br/>sandbox-log-forwarder.mjs"]
  FWD -.->|"OTLP"| COL["OTLP collector"] -.-> LOKI[("Loki")]
```

- `lambda` is the provider string for the AWS Lambda MicroVM backend. Its guest image is the Rust server in the `lambda-sandbox` submodule (`beeblastco/lambda-sanbdox`).
- Only MicroVM guest logs take the CloudWatch path. The forwarder labels a line by tenant only when core signed its stream name, see [observability](observability.md#sandbox-output).

## Executor model

Every sandbox tool compiles to one `run` on the provider's executor. `index.ts` maps provider name to factory in `EXECUTORS`. The names are `SANDBOX_PROVIDERS` in `packages/convex/model/sandboxProviders.ts`, the one list the Convex validator, core and the SDK derive from.

```mermaid
flowchart TD
  T["sandbox tool"] --> RS["runSandbox()<br/>tools/filesystem-utils.ts"]
  RS --> ON["runSandboxOn(config)"]
  ON --> CE["createSandboxExecutor()"]
  CE -->|"platform credentials"| BUD["assertSandboxBudget()"]
  CE -->|"ownCredentials"| EX
  BUD --> EX["executor.run()<br/>namespace or reservationKey"]
  EX -->|"result"| T
  EX -.->|"SandboxCapacityError"| FB{"fallbackProvider?"}
  FB -->|"no"| ERR["tool error"]
  FB -->|"yes, once"| ON2["runSandboxOn(fallback)<br/>options, snapshot dropped<br/>platform credentials"]
  ON2 --> CE
```

- The budget wrapper also guards `runBackground`, `resume` and `postReserved`.
- The same wrapper holds an account to `MAX_ACCOUNT_SANDBOXES` (200) running sandboxes (`account-limit.ts`). A call on a sandbox that already runs always passes; a call that would start or resume one more is refused. Core counts in memory and reads `sandboxInstances` (`listRunningKeys`) once per account after a start, then only when the count looks full, so a reused sandbox adds no Convex call. A suspended or idle sandbox does not count, nor does one on the account's own provider key or on `machine`, `custom` or `worker`. When the read fails, the call goes through.
- `SandboxCapacityError` comes only from a refused create: MicroVM `InsufficientCapacityException`, `ServiceQuotaExceededException`, `ThrottlingException`, `TooManyRequestsException`, and the workdir and Daytona admission refusals. Validation refuses a fallback on a `persistent` config, a fallback equal to `provider`, and a `machine` or `custom` fallback.
- Limits come from `packages/convex/model/sandboxRules.ts`: `timeout` 30 s default, capped by `WORKSPACE_SANDBOX_MAX_TIMEOUT_SECONDS` and `WORKSPACE_SANDBOX_LAMBDA_MAX_TIMEOUT_SECONDS`; output capped by `WORKSPACE_SANDBOX_MAX_OUTPUT_LIMIT_BYTES`. A blocking call also stays inside `REQUEST_TIMEOUT_BUDGET_MS` in `src/server.ts`. Background jobs are bound by neither.
- Env: `mergeSandboxEnv()` in `utils.ts` starts from the account's `envVars`. Only a harness shell command on `lambda` adds a per-call layer (`requestEnv`), and `RESERVED_SANDBOX_ENV_KEYS` (`PATH`, `HOME`, `LD_PRELOAD`, `NODE_OPTIONS`, the `__CB_*` callback slots and the rest) are dropped from it. The `BROODS_*` identity names are dropped from both, then the run's `BROODS_*` identity is set on top.
- The exec wire contract a MicroVM image, the Cloudflare bridge and a `custom` server share is `SandboxExecRequest` / `SandboxExecResponse` in `src/shared/domain/sandbox-config.ts`. `parseExecResponse` and `execRunResult` in `utils.ts` read it.
- CPU: `sandbox` reports CPU from the workdir cgroup and `lambda` from the image's `getrusage`. `src/harness/usage-metering.ts` sums it per task into the `sandboxUsage` field of the run's `taskUsage` row and puts `tool.compute.type` and `tool.compute.cpu_usec` on the `tool.call` span. Other providers report none.

### Contribute a provider

1. Write `src/harness/sandbox/<name>-executor.ts` implementing `SandboxExecutor` from `types.ts`. Only `run` is required; reservation, jobs and lifecycle methods are feature-detected.
2. Add the name to `SANDBOX_PROVIDERS`. Add it to `STATELESS_SANDBOX_PROVIDERS` too if Broods never reserves it.
3. Import the file in `index.ts` and add it to `EXECUTORS`. The build fails until you do, and the import is what pulls the file into the compiled binary.
4. Put option validation in `sandboxRules.ts`, and say in `runsOnOwnCredentials` (`src/shared/workspaces.ts`) whether the platform meters it.

### Capability matrix

| Provider     | Executor                 | Workspace mount                                | Persistent                         | Suspend, resume | Snapshot | Background jobs                    |
| ------------ | ------------------------ | ---------------------------------------------- | ---------------------------------- | --------------- | -------- | ---------------------------------- |
| `lambda`     | `microvm-executor.ts`    | `file-system mount` in the image's `/run` hook | idle suspend, 8 h max              | yes             | yes      | yes, logs and stop                 |
| `sandbox`    | `workdir-executor.ts`    | `file-system mount`, a setup exec per run      | native pause, resume, standby      | yes             | yes      | yes, logs and stop                 |
| `daytona`    | `daytona-executor.ts`    | `file-system mount`, a setup command per run   | native idle stop                   | no              | yes      | yes, logs and stop                 |
| `e2b`        | `e2b-executor.ts`        | rejected                                       | native pause on timeout            | no              | yes      | launch and callback, no logs, stop |
| `vercel`     | `vercel-executor.ts`     | `file-system mount`, a setup command per run   | named sandbox                      | no              | yes      | yes, logs and stop                 |
| `cloudflare` | `cloudflare-executor.ts` | rejected                                       | same Container while warm, no disk | no              | no       | no                                 |
| `worker`     | `worker-executor.ts`     | file API through core, per command             | files stored in R2 between calls   | no              | no       | no                                 |
| `machine`    | `machine-executor.ts`    | `file-system mount`, a setup exec per command  | no                                 | no              | no       | no                                 |
| `custom`     | `http-executor.ts`       | rejected                                       | no                                 | no              | no       | no                                 |

The detached workspace job needs a persistent workspace sandbox. E2B instead runs `background: true` natively on a persistent sandbox, with a completion callback but no logs or stop.

## Stateless call

A run with `persistent` unset creates a machine, runs once and tears it down. A platform-paid one gets an ephemeral `sandboxInstances` row for the length of the call, which is what the meter bills.

```mermaid
sequenceDiagram
  participant B as bash tool
  participant E as executor
  participant P as provider
  participant DB as Convex sandboxInstances

  B->>E: run(request)
  E->>P: create machine
  E-)DB: upsert ephemeral row, keyed by provider id
  E->>P: exec command
  P-->>E: stdout, stderr, exit code
  E-->>B: run result
  Note over E,P: teardown runs off the caller's clock
  E-)P: delete machine
  alt provider confirms it is gone
    E-)DB: remove row, which bills the time between
  else delete failed
    Note over DB: row keeps billing until sweepStaleEphemeral
  end
```

- Every write for an ephemeral row goes through its row lane (see [Instance row](#instance-row)), so a removal never lands before the upsert.
- Cloudflare writes the row before the exec that starts the Container, so its start is billed too. The MicroVM writes it after `RunMicrovm` returns.
- A lost row is billed no further than the provider's max call timeout plus 2 minutes (`ephemeralSandboxMaxMs` in `packages/convex/model/usageMeter.ts`). `sweepStaleEphemeral`, started by the hourly `accrueRecent` cron, deletes it after that.
- An `worker` row bills no time at all. Nothing runs between its commands, so the executor meters each command as it ends, the way a hosted MCP invoke is: its time on the Worker, waits included, as `workerMs` and one `workerRequests`, priced at Cloudflare's CPU-ms and request rates (`packages/convex/model/pricing.ts`, a slightly high estimate since a Worker cannot read its own CPU time) and shown inside Sandbox time. A call the Worker refused before its isolate ran (a 400, 401 or 404, a 410 for a released sandbox, or Cloudflare's own error) is not metered; a 409 means the command ran and lost the store race, so it is.
- A sandbox on the account's own credentials gets no row. No lifecycle verb accepts an ephemeral row.

## Reservations

A `persistent: true` config reserves one machine per key. Keys are hashed and account-scoped in `src/shared/workspaces.ts`, so no key an author writes can name another account's machine. Every key names its sandbox config: one machine never serves two configs, which may differ in network, image or credentials. A workspace's key is `<namespace>@<sandboxConfigId>` (`configScopedKey`), and `keyNamespace` reads the namespace back for the mount folder, the job markers and the file system disk, so paths do not depend on the config.

```mermaid
flowchart TD
  CFG["agent sandbox, persistent: true"] --> AR["agentSandboxReservation()"]
  AR -->|"options.reservationKey set"| PIN["pinnedSandboxReservationKey()<br/>accountId:sandboxId:pinned:key"]
  AR -->|"unset"| AGT["agentSandboxReservationKey()<br/>accountId:agentId:sandboxId"]
  PIN --> OPT["options.reservationKey"]
  AGT --> OPT
  RUN["runSandboxOn()"] --> HAS{"workspace namespace?"}
  HAS -->|"yes"| NSK["request.namespace<br/>isolatedWorkspaceNamespace()"]
  HAS -->|"no"| RK["request.reservationKey"]
  OPT --> RK
  MCPR["lambda MCP row"] -->|"same target as bash"| HAS
  NSK --> KEY["sandboxReservationKey()<br/>reservationKey, else namespace@sandboxConfigId"]
  RK --> KEY
  KEY --> REG[("sandboxReservations<br/>provider and key")]
```

Harness adapters pick their own key, see [harness adapters](#harness-adapters).

### First call and resume

The MicroVM executor (`#acquire` in `microvm-executor.ts`) as the example. Workdir, Daytona, E2B, Vercel and Cloudflare follow the same claim and race rules.

```mermaid
sequenceDiagram
  participant T as bash tool
  participant E as microvm-executor
  participant R as Convex sandboxReservations
  participant CP as MicroVM control plane
  participant VM as guest

  T->>E: run(request)
  alt endpoint cached, under 3 min old
    E->>VM: onResume, then POST /exec, 1.2 s warmup budget
    Note over E,VM: VM never took it: drop cache, fall through
  end
  E->>R: getSandboxReservation(provider, key)
  alt reservation exists
    E->>CP: GetMicrovm
    opt SUSPENDED
      E->>CP: ResumeMicrovm
    end
    E-)R: saveSandboxReservation, refresh expiresAt
  else none, or VM terminal or on an old image
    E->>R: delete the stale row
    E->>CP: RunMicrovm
    E->>R: claimSandboxReservation(key, newId)
    alt claim lost to a concurrent create
      E->>CP: TerminateMicrovm, own duplicate
      E->>CP: GetMicrovm, winner's id
    end
  end
  E->>VM: first create: check the mount, else push fresh mount credentials
  E->>VM: onCreate once, under a marker and lock, then onResume
  E->>VM: POST /exec
  VM-->>T: stdout, stderr, exit code
```

- A slow resume or a control-plane error propagates. Only a VM unknown to the provider or terminal is replaced, since replacing a suspended one leaks it against the account's memory quota.
- A persistent MicroVM counts against that quota while running or suspended. Too many make every launch fail with `ServiceQuotaExceededException`, and a reserved sandbox has no fallback.
- `lifecycle.maxLifetimeSeconds` is checked on acquire, never on a timer, so it cannot interrupt a running command.

### Reservation row

`sandboxReservations` is the authoritative key to provider id map. Every write is conditional on the expected id, so a stale caller never removes a machine another run replaced.

```mermaid
stateDiagram-v2
  [*] --> claimed: claimSandboxReservation wins
  claimed --> claimed: each use refreshes expiresAt
  claimed --> expired: idle past its TTL
  expired --> claimed: a run reconnects first
  expired --> taken: sweeper deletes the row, only while expired and same id
  taken --> [*]: provider delete succeeds
  taken --> claimed: provider delete failed, claimed back
  taken --> kept: claim back failed or lost, re-reserved as teardown:id for 60 s
  kept --> taken: next sweep retries the delete
  claimed --> [*]: terminate, workspace or account delete
  claimed --> [*]: machine gone, next call claims a new one
```

- TTL: 7 days after last use (`SANDBOX_RESERVATION_TTL_SECONDS` in `packages/convex/runtime.ts`), one day for a harness reservation on a conversation key (`ISOLATED_SANDBOX_RELEASE_SECONDS` in `src/harness/ai-sdk-harness/session.ts`).
- `src/shared/sandbox-sweeper.ts` runs hourly (`SANDBOX_SWEEP_INTERVAL_SECONDS`) under a 5 minute lease, first after a random delay under 30 s. It pages expired reservations, plus mirror rows no reservation names, through `releaseExpiredSandboxes()` in `src/shared/sandbox-cleanup.ts`. The orphan scan reads idle mirrors oldest first, page by page, until it has a page of orphans or reaches rows still in use, so mirrors whose deferred reservation keeps them reserved cannot hide the orphans behind them.
- Deleting a stage or project moves its reservations to `teardown:<machine id>`, already expired with a 60 s retry TTL, so the next sweep ends those machines. Shared account-scoped `worker` workspaces are left alone, and a machine on the customer's own provider credentials has its Convex rows dropped without ending it, because its keys go with the stage.
- A release goes through the provider that reserved the machine, not the config's current one, so switching provider or turning `persistent` off strands nothing. It uses the reserving config's credentials when the instance row says `ownCredentials`, else the platform's.
- A sandbox config that still holds an instance is kept when its CLI resource or canvas card goes, so an instance never names a missing config.

### Instance row

`sandboxInstances` mirrors each reserved machine for the dashboard. Core writes the steady states. The dashboard's suspend action parks the row in `suspending` (`packages/convex/sandbox/public.ts`).

```mermaid
stateDiagram-v2
  [*] --> running: claim wins, row upserted
  running --> suspending: dashboard suspend
  suspending --> suspended: provider suspend done
  suspending --> running: suspend failed, rolled back
  running --> suspended: idle policy, seen on refresh
  suspended --> running: next use, resume verb, or terminal
  running --> error: refresh reads error or unknown
  suspended --> error: refresh reads error or unknown
  error --> running: next use, or refresh reads running
  running --> [*]: terminate, refresh finds it gone, or swept
  suspended --> [*]: terminate or swept
  error --> [*]: terminate or swept
```

- Refresh removes the row when the provider reports nothing or `terminating`, so `terminating` is never stored by core. The removal names the machine it read, so a replacement's row under the same key stays.
- Core sends every row write through `src/harness/sandbox/mirror-writes.ts`: executor upserts on start and on every command, E2B's size patch, MicroVM burst reports, the `exec`, `terminal`, `refresh`, `suspend` and `resume` status writes, and every removal. Executors never wait for their writes.
- Each row has a lane, keyed on the account and the reservation key (an ephemeral row's key is its sandbox id). A row's writes land in the order they were queued. A write of the same kind to the same machine as the lane's last pending write takes its place (an upsert keeps the run fields the newer one lacks; a status write never does, so a suspend and the resume after it both land), so a backlog holds only the latest; nothing else is dropped or reordered. Memory follows rows, not writes.
- An unchanged refresh is sent at most once a minute per row (`MIRROR_REFRESH_EVERY_MS`), or once per fifteenth of the sandbox's idle timeout when that is shorter. A Convex write costs about the same CPU whatever it changes (about 25 ms on the local stack), so at one command every 5 s core asks for 12 times fewer writes. 1,000 such sandboxes on one account would ask for 200 writes a second: sent one at a time, about 60 a second land and Convex uses about 1.5 cores; with unchanged refreshes skipped, 17 a second land and it uses about 0.4. A refresh that differs in any field (a new run, machine or size), or that follows a status write or a removal, is sent at once. A refresh counts as sent only once Convex wrote the row: one that failed, timed out or was refused is sent again on the next command. The row's last-used time can trail the last command by up to that window, so an idle tail bills up to that much less.
- An account sends one write at a time. Parallel writes on one account conflict on its shared usage rows in Convex (`OptimisticConcurrencyControlFailure`) and fail: on the local stack 158 of 200 first writes sent at once were lost, 3 of 200 with two in parallel, none one at a time (about 15 ms each). The account's lanes take turns, and a lane holding a status, a removal or a MicroVM burst report goes first, so a terminate waits for about two writes and a burst reaches its row before a removal queued after it. Under overload a row's refreshes get staler; the queue never grows past a few writes per row. Accounts run in parallel.
- A write that has not answered after 10 s (`MIRROR_WRITE_TIMEOUT_MS`) frees the account's sender and logs, with the lane count, pending writes and oldest pending age; so does one that waited over 2 s. Shutdown's `drainInFlight` waits for every account's sender.
- The sender only orders one pod's writes. The reservation check in `upsert` is what keeps a late write from another pod, such as the old pod of a rolling update, or one that timed out but landed, from bringing a released row back. A late write for an ephemeral row, which has no reservation, can bring it back until `sweepStaleEphemeral`.
- A reserved row is written only while its reservation still names the machine (`upsert` in `packages/convex/sandbox/instances.ts`). Every release drops the reservation before the row goes, so a write that lands after it, such as a Cloudflare or Worker command that answered core after a terminate, is dropped instead of bringing back a row that bills a machine that is gone, or pointing a key reserved again at its old machine. Ephemeral rows need no reservation.
- `specs` is what the meter bills. `specsVerified` is set only when the size is real: a provider report, which workdir gives on every use, or the size Broods sets on MicroVM and Cloudflare. Without it the dashboard shows `?`.
- Executors queue a refresh on every command, and core sends the unchanged ones once a minute. A refresh of a machine still running at the size, credentials and project it was last billed at bills at most once a minute (`REFRESH_BILL_EVERY_MS` in `packages/convex/sandbox/instances.ts`), so an owner's concurrent tasks write the shared usage rows about once a minute each, not on every command. The next bill, status change or removal covers the stretch, so nothing is lost; like the idle tail, it lands on the day and month of the bill that covers it, and live usage can trail by up to a minute.

## Lifecycle actions and terminal

The dashboard and the account API call `POST /v1/sandboxes/:id/:action` in `src/accounts/handler.ts`, with action `suspend`, `resume`, `terminate`, `snapshot`, `refresh`, `exec` or `terminal`. Each writes a `sandboxAuditEvents` row naming the actor. Only the config plane, on the service token, may name the dashboard user it acts for in the body's `actor`; any other caller is recorded as its own credential, `service`, with the role id for a scoped key or role session and the user's auth id for a `broods login`. `exec` takes at most 20,000 characters; the dashboard calls it with a 30 s timeout and 64 KiB output. It never makes the sandbox of a workspace: once that sandbox ended it answers `409` until the agent's next use starts one with the workspace mounted (`assertNamesWorkspace` in `harness/sandbox/utils.ts`). A `worker` sandbox has its workspace only while a command of its agent runs, so for one with a workspace `exec` always answers `409`.

`terminal` opens a real TTY on `sandbox`, `lambda` and `cloudflare`. Other providers answer it as unsupported and the dashboard keeps the bounded `exec` runner.

```mermaid
sequenceDiagram
  participant D as dashboard xterm.js
  participant C as Convex action
  participant Core as core
  participant G as gateway
  participant P as guest shell

  D->>C: openTerminal(sandboxId, reservationKey)
  C->>Core: POST /v1/sandboxes/:id/terminal, service auth
  Core->>Core: resume if suspended, seal ticket, 2 min TTL
  Core-->>D: sealed ticket
  D->>G: WS /v1/sandboxes/terminal/ws, broods.token.:ticket
  G->>G: open ticket, spend it once in TERMINAL_TICKETS_SPENT_<env> KV
  G->>P: upstream WS with the provider credential
  P-->>D: TTY bytes both ways
```

| Provider     | Upstream                                | Credential in the ticket                                      |
| ------------ | --------------------------------------- | ------------------------------------------------------------- |
| `sandbox`    | workdir PTY WebSocket                   | one-time terminal token the workdir host minted, as bearer    |
| `lambda`     | MicroVM native shell (`SHELL_INGRESS`)  | `CreateMicrovmShellAuthToken` JWE, 30 min, `X-aws-proxy-auth` |
| `cloudflare` | bridge `GET /v1/sandboxes/:id/terminal` | terminal token for that sandbox as bearer, ticket TTL         |

- The ticket is AES-256-GCM sealed (`src/shared/terminal-ticket.ts`), so the browser holds only an opaque token. If NATS is down the upgrade answers 502 rather than skip the spend check.
- A Cloudflare Container that is not running answers 409; a command has to start it first.
- The Cloudflare terminal token (`apps/cloudflare-sandbox/src/terminal-token.ts`) is an HMAC of the sandbox id and expiry, signed with the bridge API key. The bridge accepts it only on `/terminal` for that sandbox id and until it expires, so the gateway never holds the key that reaches every sandbox.
- For workdir, core asks the host for a token with `POST /v1/sandboxes/:id/pty-token`, on the same URL and API key as its other calls (an account's own `workdirUrl` and `apiKey` when set). The host keeps the token only in memory and accepts it once, on that sandbox's PTY, for 120 seconds; the ticket keeps its own two-minute life, whatever the host answers. A terminal token lets its holder run commands in that one sandbox for up to two minutes, once. A host without the route answers 404, and the terminal answers 409 saying the workdir host needs updating; core never falls back to the API key.

## Background jobs

`bash { background: true }` on a persistent workspace sandbox launches a detached `setsid` session and returns a `statusId`, the model-facing name of the `runtimeAsyncToolResults` row's `resultId`.

```mermaid
sequenceDiagram
  participant M as model
  participant B as bash tool
  participant CVX as Convex
  participant S as sandbox
  participant Core as core
  participant O as origin

  M->>B: bash, background: true
  B->>CVX: createDetachedAsyncToolResult, processing
  B->>S: runBackground, setsid job, __CB_TOKEN in exec env
  B-)CVX: bind the row to the machine that took it
  B-->>M: statusId, turn goes on
  S->>S: job writes .log and .exit
  S->>Core: POST /v1/sandbox-jobs/:resultId/complete, x-job-token
  Core->>CVX: verify token, settle completed or failed
  alt row already stored: a saved async_status read or the turn wrote it
    Note over Core: skip the continuation
  else
    Core->>CVX: admit continuation as a followup
    Core->>O: run the turn, reply by channel, NATS or async status
  end
  opt model polls
    M->>Core: async_status status, logs or stop
    Core->>S: jobStatus, jobLogs or stopJob
    Core->>CVX: settle if terminal
    Note over Core,CVX: the step save that carries the read stores the row
  end
```

The row exists before the launch, so a fast job's callback never arrives first. A settled row answers 409; an unknown id or wrong token answers 404, so the route is not a token oracle. The continuation queues behind any live turn, see [queue and steer](queue-and-steer.md).

The job as `statusScript` in `jobs.ts` reads its marker files:

```mermaid
stateDiagram-v2
  [*] --> running: launch writes .running with the boot id
  running --> completed: .exit is 0
  running --> failed: .exit non-zero, or stop writes 143
  running --> failed: boot id changed or pid dead, read as 137
  [*] --> unknown: no marker files
```

The `runtimeAsyncToolResults` row the model sees through `async_status`:

```mermaid
stateDiagram-v2
  [*] --> processing: created before launch
  processing --> completed: callback or poll reads exit 0
  processing --> failed: callback, poll, or launch error
  completed --> stored: saved history holds it, or a run that saves none read it
  failed --> stored: saved history holds it, or a run that saves none read it
```

- `lambda`, workdir, Daytona and Vercel keep markers under `<workspace root>/.fp-jobs/<namespace or key>`, at most 10 running (`MAX_CONCURRENT_BACKGROUND_JOBS`). E2B uses its native `background: true` command, so it has callback delivery but no logs or stop.
- A MicroVM resume keeps the boot id, so a resumed job still reads as running. A recreate or scale-to-zero changes it, so the job reads as failed. So does a job whose process died without an exit code, reaped or not.
- The callback runs the image's `python3` and needs egress to `PUBLIC_BASE_URL`. Without it the job still runs and polling still works.
- Core follows each `lambda`, workdir and Daytona job itself (`src/harness/job-watch.ts`). It reads `<job>.log` from the last byte it shipped through the executor's `readJob`, every 2 s while there is output and up to every 10 s when quiet, at most 16 reads at once, and settles the row when the job exits. So a `deny-all` job still reports back, unless it ends while its watch rests (below). `readJob` never resumes a paused machine.
- Those reads and the reservation renewal keep the machine up while a job runs. After 24 h core lets go and the idle timeout applies again.
- Daytona's idle stop does not see a detached job, so it is off while one runs. Core therefore follows a quiet Daytona job to its end instead of resting. Each read refreshes the usage row, and the read that sees the job end turns the idle stop back on, with or without a callback. A read that finds the machine stopped marks the row `suspended`, which ends its billing. After 24 h core lets go here too, and Daytona's own 24 h stop applies.
- Each read also reports the CPU time of the job's processes and the size of its output. After 15 minutes with no new output and under 9 s of CPU, the watch rests: every 30 s it asks the provider only whether the machine is up, runs nothing on it and does not renew the reservation, so the provider pauses the machine. A machine that cannot report this is followed as if busy.
- A resting watch reads again for 2 minutes when a run or a job call moves the reservation, checked every 20 s, or when a paused machine is up again. A MicroVM run on a cached endpoint does not move the reservation, so there it can take 3 minutes longer.
- A job that ends while its watch rests is settled by its callback. Without egress it is settled once the machine is used again, or failed when the machine is released first.
- The read position and a 60 s lease live on the row's `jobWatch`. Core saves them every 20 s, a shutdown hands them over, and another pod claims a lapsed lease with `claimJobWatches`. A takeover repeats at most 20 s of lines, under the same `logId`, and a watch that rested keeps resting unless the machine was used in between.

## Lambda MicroVM

Each reserved key runs in one AWS Lambda MicroVM, a Firecracker VM booting the `lambda-sandbox` image from the `lambda-sandbox` submodule as a long-lived HTTP server with `bash`, `python3`, Node 22, `uv` and `ripgrep`.

```mermaid
flowchart LR
  Core["core"] -->|"RunMicrovm"| CP["MicroVM control plane"]
  CP -->|"microvmId, endpoint"| Core
  Core -->|"CreateMicrovmAuthToken"| CP
  Core -->|"POST /exec<br/>X-aws-proxy-auth, port 8080"| VM["guest<br/>lambda-sandbox server"]
  VM -->|"/run hook: file-system mount"| B[("File system disk")]
  VM -.->|"suspend, resume"| Snap["Firecracker snapshot"]
```

- The auth token lives 15 minutes; core caches it per VM and port and reuses it until 5 minutes before expiry.
- A proxy 502 or 503 means the VM is still restoring its snapshot, so `/exec` retries for up to 30 s. A 504 fails the call, because the guest may already be running the command. Request errors come back as HTTP 200 with `ok: false`.
- `maximumDurationInSeconds` is the call timeout plus 60 s for an ephemeral VM, and `min(maxLifetimeSeconds, 28800)` for a persistent one. A persistent VM also gets an `idlePolicy` with auto-resume.
- The exec answer carries `burst`, vCPU-seconds and GiB-seconds above baseline since boot. Core forwards its growth to `sandbox.instances.recordBurst`, and the meter bills it at baseline rates.

A persistent VM as the control plane sees it. Core never extends a VM; a terminal one is replaced on the next call, so local disk and processes are gone while the workspace stays.

```mermaid
stateDiagram-v2
  [*] --> RUNNING: RunMicrovm
  RUNNING --> SUSPENDED: idle for maxIdleDurationSeconds
  SUSPENDED --> RUNNING: auto-resume on a request, or ResumeMicrovm
  RUNNING --> TERMINATED: maximumDurationInSeconds, at most 8 h
  SUSPENDED --> TERMINATED: suspendedDurationSeconds, maxLifetime or 7 days
  RUNNING --> TERMINATED: image changed, terminate or sweep
  SUSPENDED --> TERMINATED: image changed, terminate or sweep
  TERMINATED --> [*]: next call creates a new VM
```

### Lifecycle hooks and the workspace mount

The image serves hooks on port 9000 under `/aws/lambda-microvms/runtime/v1/:hook`. They are internal to the image, not account config.

| Hook                  | When            | Image does                                               |
| --------------------- | --------------- | -------------------------------------------------------- |
| `/ready`, `/validate` | image build     | return 200                                               |
| `/run`                | each VM start   | `file-system mount` the disk from the `runHookPayload`   |
| `/resume`             | resume          | nothing: the mount reconnects on its own                 |
| `/suspend`            | before snapshot | make the disk durable on the file system, then `sync(2)` |
| `/terminate`          | teardown        | make it durable, unmount, final `sync`                   |

```mermaid
sequenceDiagram
  participant E as microvm-executor
  participant CP as MicroVM control plane
  participant VM as guest
  participant B as File server

  E->>E: fileSystemMountTarget: disk ready, 24 h token
  E->>CP: RunMicrovm with runHookPayload {namespace, root, fileSystem}
  CP->>VM: /run hook
  VM->>B: file-system session up, token in its env only
  E->>VM: check the mount, up to 30 s
  Note over E,VM: a failed check releases the reservation
  loop later calls, at most every 12 h, never while idle
    E->>VM: POST /workspace/token {token}
    VM->>VM: file-system session up, no remount
  end
```

The payload carries `server` (`FILE_SYSTEM_MOUNT_ADDRESS`, or `FILE_SYSTEM_CLOSED_MOUNT_ADDRESS` on the [second closed network](operations.md#a-closed-lambda-network), without `tls://`), `tls`, `disk` and a write token for that one disk; core's file server secrets never enter the VM. The image runs `file-system session up` with it, and again before every command in the workspace: a healthy mount takes the latest token, one that died or lost its place is mounted again. `/workspace/token` hands the image the next token. Every token of one VM names the same session, kept on its reservation, so the live mount never moves to another one. What was lost comes back as `notice` with each answer until core sends its id as `ack` (see [What was lost](#what-was-lost)). When there is no mount to run on the image answers 409 and runs nothing. `workspace_unavailable` means not now: the mount may still hold unsaved writes, so core fails the command and keeps the VM. On `workspace_unmounted` core pushes a fresh token and tries once more, then releases the VM, saving what it can, and runs the command on a new one, whose first result says what was lost. A release posts `/workspace/end`, which stops the running command instead of waiting behind it, also in a VM without a workspace. When the config's image changed, core waits up to 30 s for a running command before it replaces the VM; one that goes on keeps the VM, and a later command replaces it. Stateless runs skip the mount and work in `/tmp`. See [storage](storage.md).

### Image, snapshots and network

- The image is built by AWS from an S3 zip of a Dockerfile (`create-microvm-image`), a versioned Firecracker snapshot of memory and disk. Core selects it with `MICROVM_IMAGE_IDENTIFIER`, optionally pinned by `MICROVM_IMAGE_VERSION`. `image: "obscura"` boots the `-obscura` variant next to the default. A `snapshot` ARN must be in the same account and region, and a `broods-snapshot-*` one boots only for a sandbox in the account and stage of its `sandboxSnapshots` row (see [Snapshot stage lock](#snapshot-stage-lock)).
- `apps/core/sst.config.ts` provisions the `MicrovmArtifacts` bucket, the `microvm-build` and `microvm-execution` roles, the `/broods/:stage/microvms` log group with its forwarder subscription, and the NAT-less `SandboxNetwork` VPC with the `microvm-egress` connector. Not in `ap-southeast-1` (`microvmPrereqsEnabled()`).
- Network: `allow-all` uses default internet egress. `deny-all` and `restricted` attach the shared egress connector, which has no NAT; its S3 gateway endpoint reaches only the managed workspace bucket. That connector has no way to the file server. A closed sandbox with a workspace therefore takes the second closed network, when the deployment names one, and dials the file server's address there. Without one the workspace does not mount: core asks for the mount for 30 s (`MOUNT_ASSERT_BUDGET_MS`), ends the VM and fails that command, and the error names the network. The next command starts a new VM and fails the same way. [Operations](operations.md#a-closed-lambda-network) has the two settings. Per-account allowlists cannot apply, so `allowDomains` and `allowCidrs` are rejected. Without `MICROVM_EGRESS_NETWORK_CONNECTOR_ARN`, `deny-all` fails to launch.

The second closed network, for closed sandboxes that mount a workspace, exists when the deploy had `FILE_SYSTEM_MOUNT_IPV6`, except in `ap-southeast-1`, where the deploy only warns that it ignores the variable. It has no internet gateway and no NAT. Its route table and its security group each allow one IPv6 address, the security group only on port 7070 (TLS), so the file server's mount port must be 7070, and its S3 gateway endpoint allows reads and writes in `sandbox-snapshots/` only. AWS does not let a security group filter its name server, so such a sandbox may still look up names. [Operations](operations.md#a-closed-lambda-network) says when core uses it.

There is no API to promote a running VM into an image, so a snapshot is an image build:

```mermaid
sequenceDiagram
  participant D as dashboard
  participant C as core snapshot verb
  participant CP as MicroVM control plane
  participant FS as filesystem bucket
  participant VM as guest
  participant A as artifact bucket
  participant DB as Convex sandboxSnapshots
  participant W as build watcher

  D->>C: POST /v1/sandboxes/:id/snapshot
  C->>CP: GetMicrovm, GetMicrovmImageVersion
  C->>FS: copy source zip to sandbox-snapshots/:id/
  C->>VM: capture script, presigned GET and PUT
  VM->>VM: tar files changed since startedAt, ADD in Dockerfile
  VM->>FS: PUT image.zip
  C->>A: copy to microvm-images/broods-snapshots/:id.zip
  C->>CP: CreateMicrovmImage, source version's settings
  C->>DB: row building
  loop every 60 s, SANDBOX_SNAPSHOT_POLL_SECONDS
    W->>CP: GetMicrovmImage
  end
  W->>DB: active or build_failed
```

The capture script is `microvm-snapshot.ts`. It unmounts nothing: the VM and its workspace go on. It skips `/proc`, `/sys`, `/dev`, `/run`, `/tmp`, `/mnt`, the workspace root and every `.<name>.file-system` folder, where the file server keeps a token and cache, refuses a clock more than 5 minutes off, changes over 4 GiB and a zip over 5 GiB. The tar only adds files, so a file deleted in the VM comes back from the source image.

### Isolation levels

A workspace's `isolation` picks the namespace a run mounts (`isolatedWorkspaceNamespace` in `src/shared/workspaces.ts`). The full namespace names the file system disk (`fileSystemDiskId`) and, with the sandbox config, the reservation, so each level is its own VM, disk and token.

| Level          | Namespace                             | Who shares it                                   |
| -------------- | ------------------------------------- | ----------------------------------------------- |
| unset          | `fs-<hash(account:workspace)>`        | every agent and conversation on the workspace   |
| `conversation` | `<base>/<alias>/<hash(conversation)>` | one conversation, per the channel's `partition` |
| `agent`        | `<base>/agent/<hash(agentId)>`        | one agent, across all of its conversations      |

- The folders stay under the base prefix, so a workspace purge, the storage meter and teardown by namespace prefix still cover them.
- `assumeScopedMountCredentials` in `s3-mount.ts` names the session `fp-sandbox-mount-<agentId>` on an `agent` mount and `fp-sandbox-mount-acct-<accountId>` on any other, since those outlive one run. On the platform `sandbox-s3mount` role it also sets `SourceIdentity` and the `broods:account` and `broods:agent` session tags, so CloudTrail ties each S3 call to an account and, on an `agent` mount, an agent. A bring-your-own role gets the session name only.
- The in-VM mount directory uses the base namespace by design; reservation, endpoint cache and disk key on the full one, so one VM holds one workspace folder.

### Security notes

- Child processes start from `env_clear()`, which does not hide IMDS. Code in the VM can read the execution role, which can only write logs in this stage's MicroVM group. It can create a stream named after another tenant, which is why the forwarder labels only stream names core signed.
- Persistent VMs attach `HTTP_INGRESS` and `SHELL_INGRESS` at `RunMicrovm`. Connectors cannot be added to a live VM, so an instance reserved before them must be terminated and re-reserved; the terminal route says so.

## Workdir (`sandbox` provider)

- Core reaches the workdir control plane at `WORKDIR_URL` with `WORKDIR_API_KEY`, unless `options.workdirUrl` and `options.apiKey` override them. An override must resolve to a public address (see [Outbound requests](security.md#outbound-requests)); `WORKDIR_URL` may be private. Images are referenced by name in `config.snapshot`. One node serves every account, so an image id another account or stage registered is refused before the create (see [Snapshot stage lock](#snapshot-stage-lock)).
- Sizes are create-time resources with vCPU clamped to 0.5, 1, 2 or 4; explicit `options.cpu`, `memoryMb` and `diskGb` win. The host fills in each part core leaves out from its default (1 vCPU, 2 GB, 8 GB), the size it keeps warm base VMs at; `WORKDIR_DEFAULT_SIZE` in `sandbox-sizes.ts` mirrors that default. The row takes the size workdir reports, on create, at each command and on a harness resume; a background job's check sends none. `options.docker: true` enables docker-in-sandbox, on this provider only.
- Every command runs as `timeout -k 5 :seconds bash -c ...`, since the workdir API has no exec timeout.
- Reconnecting to a reserved sandbox (get, then resume when stopped) gives up after 60 s (`RECONNECT_BUDGET_MS`), since the SDK sets no request timeout. The call fails before its command runs. The resume may still finish, and the next call on that sandbox waits for it first, since the host reports it as `resuming`.
- A self-hosted node needs `file-system` and `fusermount3` in the rootfs, a guest kernel with `CONFIG_FUSE_FS=y` (the prebuilt Firecracker CI kernels up to v1.13 ship without it), and `bash` plus GNU `timeout`. Without `file-system` every workspace command fails naming it. The workspace mount is its own exec before the command, with the token in that exec's env only, at the same `/mnt/workspaces/<namespace>` path; the egress allow-list gets the file server host.

## Daytona, E2B and Vercel

Credentials fall back to deployment env: `DAYTONA_API_KEY`, `DAYTONA_REGION`; `E2B_API_KEY`; `VERCEL_TOKEN`, `VERCEL_TEAM_ID`, `VERCEL_PROJECT_ID`.

| Topic             | Daytona                                                | E2B                                       | Vercel                                                              |
| ----------------- | ------------------------------------------------------ | ----------------------------------------- | ------------------------------------------------------------------- |
| Idle              | `idleTimeoutSeconds` to `idleExpirySeconds`, then stop | sandbox timeout with `onTimeout: "pause"` | session extended to idle past each call, 24 h cap (45 min on Hobby) |
| Max lifetime      | not mapped; the 24 h `timeoutSeconds` stop is re-armed | not mapped                                | checked at acquire, retires and recreates                           |
| `config.snapshot` | image name or `img_` id; `options.image` is pulled     | `template`                                | `source` snapshot for `snap_`, else image                           |
| Snapshot verb     | `sandbox.captureImage`, `broods-<uuid>` name           | `Sandbox.createSnapshot`                  | `sandbox.snapshot({ expiration: 0 })`                               |
| Network           | `networkPolicy`, domain and CIDR allowlists            | `allow-all` only                          | `allow-all`, `deny-all`, or domain and CIDR allowlists              |

- Daytona and Vercel mount a workspace in a setup command of their own, with the token in that command's env only. `file-system session up` names the folders root has to make, and only for those core runs `sudo mkdir` and `chown`. Their images need `file-system` and `fusermount3` on the `PATH`, and FUSE.
- Daytona create and wake queue waits are bounded in `daytona-executor.ts`: `create()` sets `createTimeoutSeconds: 45` / `waitSeconds: 60` (`25` / `30` with `fallbackProvider`) and caps post-create `wait()` at `15 s`; `start()` and `resume()` pass `queueTimeoutSeconds: 30` / `timeoutSeconds: 60`; `images.pull()` sets `createTimeoutSeconds: 60`. Create queue timeouts and `max_queued_vms` refusals map to `SandboxCapacityError`; wake queue timeouts propagate with the reservation kept intact.
- An ephemeral sandbox runs `file-system session down --stop-users` after the command and before it is deleted, also when the command or a hook failed (`inSandbox` in `file-system-session.ts`). A failure fails the run; after a failed command the command's error stays the error and names what may not be saved too.
- A `flush` or `down` may take 90 s for each mount and 105 s in all, as a safe save on a slow line is no faster than the line (`SAVE_WAIT_SECONDS`). Past that the call says to try again: a sandbox that stays goes on saving, and a release keeps it for up to an hour. A MicroVM ends its mounts itself, and its image gives that 30 s.
- Releasing a persistent one runs the same command (`deleteSaved` in `release-drain.ts`), and starts a sandbox that its provider stopped for it, as only the mount's own folder on its disk knows whether something was unsent: jobs and servers that use the workspace are stopped, it is saved and unmounted. While a retry could still save something the sandbox, its reservation and its mount session stay: the release fails with 409 `workspace_unsaved`, an audit event names the reason, and the reservation keeps the time (`unsavedSince`) and lapses within a minute, so the next sweep tries again. The delete goes on once nothing could ship any more (the writes are lost, the disk is gone, or the session is revoked), and an hour after the first failure, each with an audit event that says writes were lost. An image without `file-system` has nothing to save, unless a mount left its `.<name>.file-system` folder under the root, and a sandbox without a workspace is not started and is deleted also when it does not answer. A sandbox that does not start counts as one that cannot save yet, one that failed for good as one whose writes are lost. Only an answer of the provider's API makes a sandbox gone (`isSandboxGoneError`), never the text of a command. A run that uses the sandbox meanwhile resets the hour. An account delete and the end of a partitioned conversation delete the files too, so they skip it. A MicroVM's session is revoked only after its terminate.
- Commands and captures of one sandbox take turns (`inSandbox` and `closeSandbox`). A command is inside from before its token is minted until it, or its job's launch, returned. A snapshot, a pause and a release hold new commands back and wait up to 30 s for those inside: a snapshot or a pause then answers 409, a release stops them. So a snapshot a command takes of its own sandbox is refused. A snapshot also ends every mount and removes its token and cache from the disk (`file-system session down --clear`), and is refused while a job, a server or a terminal uses the workspace. The turns are those of one core pod, and every deploy runs two for a while, so a command of the other pod may mount again during the copy: once the copy is made core ends every token the sandbox got until then (`captureSandbox`), and deletes the copy when the file server does not end them. A mount that lost its token this way keeps what it holds until the next command brings a new one. Files such a mount cached can be in the copy.
- The state of the sandbox is read after its turn came, so one that a command just started is saved too. A snapshot starts a stopped one first.
- A reservation keeps the folder its workspace is mounted under (`mountRoot` on `sandboxReservations`), set by the run that brings the workspace. That is the only sign that a sandbox holds one: the keys of both kinds look alike. Everything after it looks there, also when the config's `workspaceRoot` changed or another config's credentials release it.
- Every command, hook and job of a sandbox that holds a workspace runs through `file-system session exec`, which does not start it when the workspace is not mounted: exit code 125 and `not run: the workspace is not mounted`. That includes the `exec` verb on such a sandbox: right after a restart or a snapshot nothing is mounted until an agent uses it.
- Daytona's network policy takes IPv4 CIDRs only, so it gets the file server host's IPv4 addresses as `/32`, and a host without one fails the command with a message that says so; Vercel's gets the host as a domain, or an IP as a subnet.
- Each snapshot verb finishes before it answers, so the row is `active` at once.

### What was lost

A mount can lose unsaved writes: another one wrote while it was cut off, or its process was killed. `file-system session` keeps that as a notice on the sandbox's disk and answers it with every command. `mountWorkspace` puts it on the run's result, and `tellNotice` is the only way to read it: it returns the sentence and remembers its id, which the next command acknowledges. A caller that drops the result, a hook say, leaves the notice for the next one. When a sandbox is deleted with writes it could not save, core owes that to the workspace (`oweNotice`) and the next run on it says so, until core restarts; the audit event stays. Files found in the folder where a workspace belongs are moved beside it, and the notice says where. A release that finds such files deletes them with the sandbox: they count as lost, and the audit event and the notice name them. Every tool a model reads puts it before its answer, as does the `exec` verb.

## Snapshot stage lock

A snapshot is a copy of one sandbox's disk, so it boots only where it was taken.

- The snapshot verb writes the `sandboxSnapshots` row with `scope`: the `{projectId, stageId}` of the sandbox config it ran on, or `"account"` for a config with no stage. Names are unique per account and scope. The row is the lock, so a capture whose row write fails answers an error rather than an unregistered image. Each image also gets a `sandboxSnapshotImages` row (account, scope, base image) on its first capture. A re-capture under the same name moves the snapshot row to the new image and leaves the old image's lock in place, and account deletion keeps the locks, so an image id never falls back to booting anywhere as a plain provider image. `findByImage` answers from the lock, as `inactive`, once no snapshot row names the image.
- `snapshotBootRefusal` (`packages/convex/model/sandboxRules.ts`) is the one rule: the row's account and scope must equal the booting sandbox's. A row with no `scope` (taken before the lock) is refused everywhere. No caller is exempt; an account key and a stage-pinned role session get the same answer.
- Writes: the config API (`POST` and `PATCH /v1/sandboxes`), a dashboard canvas save, a CLI sync and an env var refresh that changes `snapshot` all run `assertSnapshotInScope` and answer `400` with the refusal. An image id no account registered is a provider image or template and passes.
- Boots: every executor that creates a machine from `config.snapshot` calls `assertSnapshotBootable` first (`harness/sandbox/utils.ts`): lambda in `#runInput`, workdir in `#create`, Daytona in `daytonaCreateOptions`, E2B and Vercel before `Sandbox.create`. `findByImage` looks the image up across accounts (`by_externalImageId_and_accountId`, the caller's own row first), so another account's image is refused rather than booted as a provider image. A config with no control plane (no known account or stage) boots no registered snapshot. The dashboard lifecycle verbs (`exec`, `terminal` and the rest) build their executor with the sandbox config's control plane, so a machine they create boots the config's own snapshot. Cloudflare, machine and custom reject `snapshot` at validation.
- Vercel names a persistent sandbox with a prefix from the reservation key plus a random generation, stored as `externalId`, so a sweeper deleting an old machine never hits a new one under the same key. `onCreate` and `onResume` run as one script guarded by `.fp-lifecycle-created`.

## Cloudflare

The Container API only answers inside a Durable Object, so `cloudflare-executor.ts` calls the bridge Worker in `apps/cloudflare-sandbox` (`src/index.ts`). Each sandbox id is one `Sandbox` Durable Object owning one Container booted from the Worker's `Dockerfile`. The bridge stays dumb: ids, env, working directory and output limit all come from core.

```mermaid
sequenceDiagram
  participant E as cloudflare-executor
  participant R as Convex sandboxReservations
  participant W as bridge Worker
  participant DO as Sandbox Durable Object
  participant C as Container

  alt persistent
    E->>R: getSandboxReservation, else claim fp-p-:key-:rand
  else ephemeral
    E->>E: fresh fp-e-:uuid id
  end
  E->>W: POST /v1/sandboxes/:id/exec, Bearer key
  W->>W: SHA-256 and timingSafeEqual the header
  W->>DO: getByName(id).exec(argv, env, limits)
  opt not running, or internet or size changed
    DO->>C: destroy old, start(image, enableInternet, instance)
    DO->>C: setInactivityTimeout
  end
  DO->>C: exec timeout -k 5 :s argv
  C-->>DO: stdout, stderr, exit code
  DO-->>E: SandboxExecResponse, output capped per stream
  alt persistent
    E-)R: mirror instance row after the Container answered
  else ephemeral
    E-)W: DELETE /v1/sandboxes/:id, then remove the row
  end
```

| Route                            | Does                                                                           |
| -------------------------------- | ------------------------------------------------------------------------------ |
| `POST /v1/sandboxes/:id/exec`    | Starts the Container if needed, runs one argv, answers a `SandboxExecResponse` |
| `GET /v1/sandboxes/:id`          | `{ running }`                                                                  |
| `DELETE /v1/sandboxes/:id`       | Destroys the Container                                                         |
| `GET /v1/sandboxes/:id/terminal` | PTY WebSocket, raw bytes both ways, for a `terminal` ticket                    |

```mermaid
stateDiagram-v2
  [*] --> starting: first exec, shared by concurrent callers
  starting --> running: first exec gets through
  starting --> [*]: setup failed, destroyed
  running --> running: exec, same internet and size
  running --> starting: exec asks for other internet or size
  running --> stopped: inactivity timeout, disk lost
  running --> [*]: DELETE
  stopped --> starting: next exec, fresh disk
```

- A Durable Object exists once named, so a persistent reservation is only the claim. A run that loses the race uses the winner's id. An existing reservation is reused by key alone, which is how the dashboard console reaches it.
- A stopped Container lost its disk, so `getInstanceInfo` reports it gone, not suspended. There is no suspend, snapshot, workspace mount or background job, and harness adapters refuse the provider.
- `network.mode: "allow-all"` starts with `enableInternet: true`, anything else without; `restricted` is rejected. `size` maps to the nearest instance type, `standard-1` to `standard-4` (`CLOUDFLARE_INSTANCE_TYPES` in `apps/core/src/shared/sandbox-sizes.ts`).
- Limits are in `apps/cloudflare-sandbox/src/limits.ts`, which core imports to clamp: 1 MiB output per stream, 15 minute timeout, 6 hour idle (the `setInactivityTimeout` ceiling). An ephemeral Container idles only a minute past its command, so one whose `DELETE` failed stops soon.
- Exit 124 or 137 counts as a timeout only once the deadline passed; earlier it is the command's own exit or an OOM kill.
- `sst deploy` ships the bridge per stage with wrangler, as `cloudflareWorkers.sandbox`, when the deploy has `CLOUDFLARE_API_TOKEN`. Its Container image is built only when the registry lacks `broods-sandbox:<Dockerfile hash>` (the first deploy to an account, or a `Dockerfile` change), shared by every stage, so only that deploy needs Docker. The infra repo generates `SANDBOX_API_KEY`, puts it on the Worker and in core's `CLOUDFLARE_SANDBOX_API_KEY`, and points `CLOUDFLARE_SANDBOX_URL` at it. Each stage's bridge has its own Containers.

## Worker

Bash in a V8 isolate, no container and no Durable Object. `worker-executor.ts` calls the Worker in `apps/cloudflare-worker` (`src/index.ts`), which loads one Dynamic Worker per sandbox id running [just-bash](https://github.com/vercel-labs/just-bash), a bash written in TypeScript with its own in-memory disk and 81 commands (`cat`, `grep`, `sed`, `awk`, `jq`, `find`, `sort`, `gzip`, and `curl` with internet). No processes, no `python`, no `git`, no `eval`: a command is either a built-in or `command not found`. The Worker stays dumb: ids, env, working directory and output limit all come from core.

```mermaid
sequenceDiagram
  participant E as worker-executor
  participant W as V8 Worker
  participant R2 as R2 sandboxes/:id
  participant I as isolate (just-bash)
  participant C as core /v1/file-system
  participant B as File server

  E->>W: POST /v1/sandboxes/:id/exec, Bearer key
  W->>W: SHA-256 and timingSafeEqual the header
  opt persist
    W->>R2: get the stored disk
  end
  W->>I: LOADER.get(id:network:cpu).exec(script, disk)
  I->>I: restore disk, mkdir cwd, run script
  opt workspace
    I->>W: file call over RPC
    W->>C: the file server file API, Bearer disk token
    C->>B: same call, admin secret
  end
  I-->>W: result, disk after the command
  opt persist and the disk changed
    W->>R2: conditional put (an empty object when the disk emptied)
  end
  W-->>E: SandboxExecResponse, duration measured here
```

| Route                         | Does                                                                                   |
| ----------------------------- | -------------------------------------------------------------------------------------- |
| `POST /v1/sandboxes/:id/exec` | Runs one script in the sandbox's isolate, answers a `SandboxExecResponse`              |
| `GET /v1/sandboxes/:id`       | `{ exists }`: whether a stored disk is under the id                                    |
| `DELETE /v1/sandboxes/:id`    | Drops the stored disk, leaving an empty `released` marker that later calls get 410 for |

- Nothing runs between commands. A persistent sandbox is its stored disk: one gzip of a JSON header and the files' raw bytes, one R2 object per id, restored into a fresh shell on every call. The runtime packs the disk again after the command and answers "unchanged" when nothing differs, so a read-only command stores nothing. An ephemeral call runs on an empty disk and stores nothing. There is no idle, no suspend, no snapshot, no terminal and no background job.
- Billing follows: each command is metered as it ends (its time on the Worker plus one request), an ephemeral call keeps no instance row, and a reserved sandbox's row reads `suspended` while its disk is stored and bills nothing.
- The isolate is keyed by sandbox id plus what is fixed at load: its network (`globalOutbound: null` without internet, so `curl` is not even registered) and its CPU limit, `limits.cpuMs` from the call's timeout. That limit is the real guard for a busy command, because inside an isolate the clock moves only while the shell waits; just-bash's own deadline (exit 124) catches a `sleep` or a slow `curl`.
- The isolate runs with `nodejs_compat` for `node:zlib` (gzip and file sniffing, and the stored disk) and the `Buffer` global; nothing else from Node is in the build. `bun run build` in the workspace writes `.generated/runtime.txt` from `src/runtime.ts`, and the host ships it as a text module.
- Limits are in `apps/cloudflare-worker/src/limits.ts`, which core imports to clamp: 1 MiB output per stream, 60 s timeout, 16 MiB stored disk compressed. A command that leaves a disk past the cap fails with a 413, and the sandbox keeps the files it had before.
- `sst deploy` ships the Worker per stage with wrangler, as `cloudflareWorkers.worker`, when the deploy has `CLOUDFLARE_API_TOKEN`. The infra repo generates `WORKER_API_KEY`, puts it on the Worker and in core's `CLOUDFLARE_WORKER_API_KEY`, and points `CLOUDFLARE_WORKER_URL` at it. `bun test` there runs the Worker in Miniflare with a real Worker Loader and R2.
- A workspace is its file system disk, mounted in just-bash at the workspace path (`/workspace/<namespace>`) by `src/remote-fs.ts`, a just-bash filesystem over the file server's API; the rest of the shell's disk stays the in-memory one above, and only that is stored in R2. Within one command a file is read once and a folder listed once; every write goes to the file server before the shell moves on, so a mount of the same disk sees it within about a second, and what a command wrote before the CPU limit killed it is kept. The file server's API has no mkdir, so `mkdir` writes and deletes a marker file; there are no symlinks or hard links, and `touch` on an existing file changes nothing.
- The isolate has no network of its own, so it never calls the file server: the host hands it an RPC target for the one disk, and the host makes the calls to core's `/v1/file-system` pass-through (`src/file-system-files.ts` in core) at `PUBLIC_BASE_URL`. Core mints a token for that disk alone, lasting the command's timeout plus 15 s, in the file server's own token format with `aud: "files"`, which the file server's mount port refuses, and the run's `account`, which the file server ignores; the pass-through takes only such a token (a mount token, which sits beside a mount for 24 hours, is refused), checks the account is active and the disk's revocations (its status, cached 5 s: tokens issued before its cut, and any of a revoked `sub`), refuses a body over the file server's 64 MiB before forwarding it, forwards only `file`, `files` and `rename` calls on that disk with the admin secret, and drops every query field but `path`, the two file modes, `if_version` and the `append` and `create` flags; a file's `x-file-system-version` comes back. An append (`>>`) and a `chmod` are the file server's own calls (`POST .../file?append=1`, `PATCH .../file?mode=`), so neither sends back bytes this command read earlier. The token never reaches the isolate, and the Worker never holds the admin secret. The root is listed before the command runs, so a bad token or an unreachable file server fails the call with its message instead of reading as an empty folder; a failure mid-command reads as a missing file to the shell.
- `SHELL_ONLY_SANDBOX_PROVIDERS` marks the shell with no `node` and no `sync`. Core's file tools do not run there: `read`, `write`, `edit`, `glob`, `memory_save` and `memory_delete` go to the disk from core (`filesInCore` in `tools/filesystem-utils.ts`), as they do for a workspace without a sandbox; `grep` and `bash` run in the shell.

## Machine

`machine-executor.ts` runs `bash`, the `computer` tool and local MCP servers on a user's computer over the WebSocket the `broods machine` daemon holds. Frames are defined once in `src/shared/machine-socket.ts`, which the CLI bundles; the gateway relays them unchanged.

```mermaid
sequenceDiagram
  participant D as broods machine daemon
  participant G as gateway
  participant Core as core machine-executor
  participant CVX as Convex machineConnections
  participant T as bash tool

  D->>G: WS /v1/machines/ws, token subprotocol
  G->>Core: upstream WS, Bearer token
  D->>Core: hello: sandbox, hostname, computer, mcp
  Core->>Core: check credentials and sandboxes:write, claim the record
  Core->>CVX: mirror the connection
  Core->>D: ready, expiresInMs for a stage ticket
  T->>Core: run(request)
  Core->>D: exec frame
  D-->>Core: result frame
  Core-->>T: run result
  loop every 60 s
    Core->>CVX: mark seen, quiet means offline
  end
  D->>Core: credential: a fresh ticket, at half the time left
  Core->>D: ready with the new expiresInMs
```

- One daemon holds a record. A second is closed with `4423` naming the holder's host; `--force` replaces the holder, which gets `4409`. Bad credentials close with `4401` on the daemon's first frame, or after 5 s when it sends none, an unknown sandbox name with `4404`, a malformed frame with `4400`.
- A stage ticket's socket lives as long as its ticket. `ready` tells the daemon how long that is (`expiresInMs`, relative so a skewed clock cannot move it), and the daemon sends `{ type: "credential", token }` with a freshly minted ticket at half the time left, retrying at half of what remains until core answers. Core resolves that ticket and, only if it is for the socket's own account and stage and may still write sandboxes, moves the deadline and the bearer each heartbeat checks, then sends `ready` again with the new `expiresInMs`. Any other ticket closes the socket with `4401`; one core cannot check for an outage keeps the old deadline. Without a refresh the socket closes with `4419` the moment the ticket expires, and core sends no frame to it after that, even if the timer runs late. `4419` is not fatal: the daemon (and a CLI older than the refresh) reconnects with a freshly minted ticket and reclaims its record, and a command still running then fails like any disconnect. Every heartbeat also resolves the daemon's bearer again; one that no longer resolves to the account (key rotated, role session ended or revoked, account suspended) closes with `4401`. A heartbeat that cannot reach Convex keeps the daemon.
- The socket accepts a stage ticket minted from `broods login`, the account key, a role session with `sandboxes:write` on the record, or a machine proof. Never the runtime key or the dashboard's member ticket. A member's `broods login` ticket claims only its own stage's record; an account-level record serves every stage, so only an owner's or admin's ticket claims one.
- A registered computer signs a `bmac_` proof with its own P-256 key (`machineKeys` in Convex holds the public key). Core checks the signature, a 60-second window and a single-use nonce at upgrade, then pins the socket to that one account-level record. Core takes the record from the key, not from `hello`, refuses `force`, and serves a run or MCP call only when the agent id is in the registration's `allowedAgents`. No other credential claims a registered record; sockets on unregistered records have no list. The spent-nonce cache is in memory, per core process. The heartbeat re-reads the registration, and the config plane calls core's `POST /v1/sandboxes/{id}/machine/recheck` after every change, so a new list applies and a revoked or rotated computer closes with `4401` right away; when that call fails the heartbeat, every 60 seconds, does it at its next successful read. An MCP row on a stage is served by that stage's daemon first, then by an account-level one.
- Frames cap at 4 MiB. A computer action has 30 s, an MCP call 60 s, `bash` its timeout plus 5 s.
- Validation rejects `persistent`, `size`, `snapshot` and any network mode but `allow-all`.
- With a workspace, `run` first sends `file-system session up` as an exec frame of its own, with the mount token in that frame's env only: it mounts the disk under `~/.broods/workspaces/`, in its own session so the daemon's kill of a command's process group spares it. The command's frame runs in that folder through `file-system session exec` and never holds the token, which a shell's `/proc/<pid>/environ` would keep after `unset`. The mount outlives the command and the daemon. See [storage](storage.md#two-doors-to-the-same-bytes).

## Harness adapters

An agent with `harness` set runs its adapter (Claude Code, Codex, Deep Agents, OpenCode or Pi) inside its first sandbox through `@broods/ai-sdk-sandbox`. Only a persistent `lambda` or `sandbox` qualifies; `src/harness/ai-sdk-harness/sandbox.ts` picks `microvm-harness-driver.ts` or `workdir-harness-driver.ts`.

```mermaid
flowchart TD
  S["harnessReservationKey()<br/>ai-sdk-harness/session.ts"] --> ST{"stored session?"}
  ST -->|"yes"| SK["its stored key"]
  ST -->|"no"| ISO{"isolated task, or adapter<br/>cannot share?"}
  ISO -->|"yes"| CK["conversation key<br/>1 day idle release"]
  ISO -->|"no, Pi"| AK["agent-level key<br/>shared machine"]
```

- The key is stored on `runtimeHarnessSessions`, so a conversation resumes on the machine it started on. A session ending on a shared machine neither suspends nor deletes it.
- Claude Code, Codex and Pi run on harness-v2 adapters: the adapter runs in core and starts the CLI (Pi: single commands) in the sandbox, with no bridge. Deep Agents and OpenCode run on harness-v1 adapters, whose bridge listens on port 4321 in the sandbox. Deep Agents has no v2 adapter; OpenCode's runs its engine inside core, too much memory for the pod.
- A harness-v1 bridge can outlive its turn: `/clear` drops the row, a core can die mid-turn, and a `stop` can go unanswered. It would keep port 4321, so when the row has no bridge address, the launch command first ends any bridge of that adapter with its process group, so OpenCode's engine too. A shell command OpenCode was running has its own group and can go on. OpenCode's adapter is patched: a stop reaches the bridge instead of killing it. The bridge then asks OpenCode to end the running turn, waits at most 2 seconds until that turn is saved, and tells the engine, about 400 MB, to exit, also one that is still starting. A command that ignores the stop signal goes on: OpenCode kills it only after 3 seconds, and its engine is gone by then. A bridge whose engine is not up yet does not know the chat's id, so the adapter keeps the one it was given.
- After each turn a harness-v2 session is parked with `agent.exportCheckpoint()`. `harness-checkpoint.ts` compresses it, seals it with a key derived from `STAGE_TICKET_SECRET` for that account and conversation, and `harnessCheckpoints.save` stores the bytes as a Convex file that the `runtimeHarnessSessions` row points at. Each save deletes the file before it. The checkpoint holds the SDK's whole event log and grows with the conversation: `Harness checkpoint sealed` logs its size every turn, as stored (`bytes`) and unpacked (`rawBytes`). Past 32 MiB unpacked or 10 MiB stored nothing is saved, a warning is logged and the next turn starts fresh.
- When a harness-v1 turn ends, core asks its bridge to stop and waits for the answer: the bridge saves the conversation on the machine's disk and exits, and the machine is suspended (a shared one idles down). The row's `resumeState` holds only identifiers. The next turn starts a new bridge, which loads the saved conversation. When that save fails, or takes over 30 seconds on Deep Agents or 5 on OpenCode, the turn ends as an error in place of its answer, also when the agent had finished, and core logs `Harness checkpoint not saved`. The next turn then goes on from what was saved last; an approval that was already answered is dropped from the row, because it would refuse every new message.
- A harness-v1 turn that ends on an open approval keeps its bridge, because the waiting call lives in it. Core stops looking at the bridge, so the machine can still sleep, and the answer attaches to the same bridge.
- Anything the agent left running on the machine freezes when the turn ends and goes on with the next turn. On Deep Agents it is ended when the bridge takes over 5 seconds to exit, or has not exited yet at the next launch. A Deep Agents turn that is cut off, by a user or by core, ends its commands too: the bridge does that once it has tried to save. A command that started its own session goes on. When core dies, or abandons a turn that did not end within 10 seconds, the bridge is not asked: core stops the machine without saving, drops any answered turn from the row, and the next launch ends the bridge with its process group, while a command under `timeout`, which has a group of its own, goes on.
- Pi's conversation is in its checkpoint, so when its machine is released `openAiSdkHarnessSession` resumes the same session on a fresh machine. The other adapters keep the conversation in the CLI's own store on the machine, so a released machine, or an adapter version bump or another sandbox config, which moves the conversation to a new one, starts a fresh session. The row's `machine` says where the session's files are: going back to a sandbox config whose machine is still there starts a fresh session on it too.
- `prompt-images.ts` shrinks every prompt image over 1 MiB of base64 before a harness-v2 turn: the SDK refuses a prompt over 16 MiB and keeps each image in the checkpoint.
- A user message sent while an approval waits steers the turn and answers the approval with a refusal (`streamHarnessTurn`). Cancelling the turn instead makes Claude Code run the waiting call again without its approval. Harness-v1 takes no message while an approval waits: `prepareHarnessTurn` refuses it before the machine opens, with a text that asks for the answer first or for `/compact`, and the approval stays open. That holds only while a person can still answer (`openApprovalIds`): the stored history asks for the approval without an answer, it is under a day old, after which an idle machine is released, and the conversation is neither on a channel nor a subagent's. Any other approval ends like a cut off turn, also one a `/compact` took out of the history and one of a scheduled run in a channel conversation, which does not deny by itself as a channel message does. Both hold only on the machine the session ran on: after the agent's sandbox config changed, a message starts a fresh session on the new machine. While a turn waits, nothing queued is taken into the turn that starts, so an answer always reaches it. OpenCode takes a queued text at a later step of the answer's turn, as in any running turn.
- A turn that does not start releases its machine only when the conversation has no stored session. Otherwise the machine stops with the files on it, and the next message goes on there. When the conversation has moved to another machine, the row of the old one stays as it is.
- A new message cannot follow a harness-v1 turn that was cut off. Core closes its connection and saves the row without that turn and without the bridge's address, which a run that lost the conversation cannot do. By then such a run has already taken the bridge's one active connection, so the owner's running turn gets no more events (by reading). Core then stops the machine and fails the message with a text that says so. The next message carries the failed one along. Its launch finds no address, so it ends the old bridge and reads the chat from the machine's files: OpenCode has all of it there, Deep Agents what it had before the cut off turn.
- Neither provider streams processes, so `harness-shell-process.ts` runs the adapter detached and file-spooled; one exec at a time then looks at it and brings back the state and up to 90 KiB of each stream; the rest of a large output comes in 180 KiB chunks. The next look comes after a tenth of the time the command has been quiet, at least 25 ms and at most 250 ms; a write to its stdin, closing it and a kill end that wait. The endpoint of a 4 vCPU MicroVM takes 40 requests a second for all commands on it together (160 at 16 vCPU) and answers `429` above that. AWS's page says such an answer comes from the endpoint and not from the guest, so core waits and sends the call again for up to 30 seconds.
- Core holds a whole file in memory for each harness file read, so a read of a file over 25 MiB (a symlink counts as the file it points to) fails with `SandboxFileTooLargeError` before its bytes reach core; the harness reads a part of it with a shell command instead.
- Core also holds a harness command's stdout and stderr whole, because adapters parse them (Pi's `find` and `ls`, `listDirectory`). Each is capped at 16 MiB for core's memory, not the model's context: past it core kills the command, stops polling it, and fails the call with `SandboxOutputTooLargeError` instead of returning a part. The cap bounds one stream, not the pod: several large commands at once can still add up.
- On `lambda`, WebSocket ingress needs the AWS token and port as subprotocols, so `microvm-websocket-proxy.ts` hands the adapter a loopback URL and adds them upstream. The token stays in core and the upstream header, never a URL or log.

```mermaid
flowchart LR
  Adapter["harness adapter"] -->|"ws://127.0.0.1 capability URL"| Proxy["loopback proxy"]
  Proxy -->|"wss + auth and port subprotocols"| Ingress["MicroVM ingress"]
  Ingress --> Bridge["bridge, port 4321"]
```

- Live state (size, other runs holding the machine, and on a harness turn CPU, memory and disk from one probe) goes at the end of `<environment>`. `live-status.ts` keeps occupancy in memory, so while a deploy runs two core pods each tells only its own runs.

Opt-in live tests, each cleaning up its own sandboxes:

```bash
cd apps/core
MICROVM_HARNESS_TEST=1 bun test tests/sandbox-microvm-harness.integration.test.ts
WORKDIR_TEST_URL=... WORKDIR_TEST_KEY=... bun test tests/workdir-harness.integration.test.ts
```

## Snapshot status model

`sandboxSnapshots.status` as core writes it:

```mermaid
stateDiagram-v2
  [*] --> building: lambda snapshot, CreateMicrovmImage started
  [*] --> active: workdir, Daytona, E2B, Vercel capture done
  building --> active: watcher sees an active image version
  building --> build_failed: watcher sees a failed version or CREATE_FAILED
```

The schema also allows `pending`, `pulling`, `inactive` and `error`, and the dashboard has a tone for each, but no core path writes them today.

## Security review notes (2026-09)

Findings from the host-boundary review, each closed in the harness:

- `options.docker` must be a boolean and is accepted on the `sandbox` provider only.
- `lambda` refuses `restricted` allowlists at validation instead of launching on the shared connector with a warning.
- Every executor merges env through one helper that drops reserved keys.
- A BYO bucket needs `storage.prefix`, and mount credentials are scoped to `bucket/prefix/*`.
- The background-job callback token rides the exec environment, not the script text.
- One MicroVM holds one workspace.
- Workspace `bash` rejects literal `..` traversal as a guardrail only. A shell expands `$'\x2e\x2e'` or `$(printf ..)` after the check. Containment comes from the VM and the prefix-scoped mount credentials. Writes to absolute paths outside the mount are refused, except `/tmp` and `/var/tmp`, unless the workspace runs on the agent's own persistent sandbox.
