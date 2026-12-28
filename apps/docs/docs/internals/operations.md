# Operations

Running a Broods deployment day to day. First-time setup is in [self-hosting](self-hosting.md), how commits reach the cluster is in [CI/CD](ci-cd.md), and log and trace plumbing is in [observability](observability.md).

## Runtime topology

The managed service runs on one k3s cluster, deployed from the infra repo (`kubernetes/charts/releases/`). The AWS data plane comes from `apps/core/sst.config.ts`, one copy per SST stage. Service names and hosts below are the ones `apps/edge/src/generate.ts` routes to.

```mermaid
flowchart TB
  Users(("Clients, CLI,<br/>chat providers"))
  DiscordGW((Discord Gateway))

  subgraph k3s["k3s cluster"]
    Traefik["Traefik<br/>hostPort 80/443, 1 replica"]
    subgraph beeblast["namespace beeblast"]
      Gateway["gateway / gateway-dev<br/>stateless, scales"]
      Core["core / core-dev<br/>1 replica"]
      Dashboard["dashboard / dashboard-dev"]
      DFwd["discord-forwarder<br/>1 replica, Recreate"]
      OPA["opa"]
    end
    subgraph convexns["namespace convex"]
      Convex[("convex-prod-backend<br/>convex-dev-backend")]
    end
    subgraph natsns["namespace nats"]
      NATS[("NATS JetStream")]
    end
    Obs["OTel collector,<br/>Loki, Tempo"]
  end

  subgraph AWS["AWS, per SST stage"]
    S3[("S3: filesystem, skills,<br/>tool-bundles, microvm-artifacts")]
    ToolRunner["tool-runner Lambda<br/>hosted MCP"]
    MicroVM["Lambda MicroVM<br/>sandboxes"]
    LogFwd["sandbox-log-forwarder<br/>Lambda"]
  end

  subgraph CF["Cloudflare"]
    McpWorker["cloudflare-mcp Worker<br/>dev stages only"]
    SbxWorker["cloudflare-sandbox<br/>bridge Worker"]
    IsoWorker["cloudflare-worker<br/>Worker + R2"]
  end

  Users -->|HTTPS| Traefik
  Traefik -->|runtime paths| Core
  Traefik -->|"config paths, :3211"| Convex
  Traefik -->|WebSockets| Gateway
  Gateway --> Core
  Gateway --> NATS
  Gateway -->|history| Obs
  Dashboard --> Convex
  Core --> Convex
  Core --> NATS
  Core --> OPA
  Core --> Obs
  Convex -->|cron trigger| Core
  Core --> S3
  Core --> ToolRunner
  Core --> MicroVM
  Core --> McpWorker
  Core --> SbxWorker
  Core --> IsoWorker
  Convex --> S3
  MicroVM -->|CloudWatch| LogFwd
  LogFwd -->|OTLP| Obs
  DiscordGW <-->|socket| DFwd
  DFwd -->|webhook| Traefik
```

| Piece             | Replicas                | Why                                                                                   |
| ----------------- | ----------------------- | ------------------------------------------------------------------------------------- |
| core              | 1                       | The machine sandbox registry and the in-process worker queue live in memory           |
| gateway           | any                     | Stateless. On `SIGTERM` it closes sockets with `1012` so clients reconnect elsewhere  |
| discord-forwarder | 1, `strategy: Recreate` | A second pod means a second socket per token and every message answered twice         |
| Traefik           | 1                       | Rate-limit buckets count in memory per pod                                            |
| cloudflare-mcp    | one Worker per stage    | Core uses it only once infra sets `CLOUDFLARE_MCP_URL` and its key; until then Lambda |

- Core authenticates to AWS with an access key for the per-stage `core-runtime` IAM user. Convex uses the `convex-bootstrap` user, which can only assume `ConvexAwsRole`.
- Core schedules nothing. The Convex crons component owns every schedule and POSTs each firing to core's `/v1/cron-runs` in-cluster.
- A green image build deploys nothing. `rollout.yaml` dispatches the infra workflow that rolls the pod. See [CI/CD](ci-cd.md#rollouts).

## Core runtime limits

| Knob                                                     | Default | Effect                                                                              |
| -------------------------------------------------------- | ------- | ----------------------------------------------------------------------------------- |
| `MAX_INPROCESS_WORKERS`                                  | 8       | Runs in flight per pod, streamed runs too. The rest queue, with their lease renewed |
| `MAX_ACCOUNT_SUBAGENTS`                                  | 50      | Subagents one account runs at once. Four times as many wait in order; more fail     |
| `MAX_ACCOUNT_SANDBOXES`                                  | 200     | Sandboxes one account runs at once. One more is refused with an error that says so  |
| `WORKER_TIMEOUT_BUDGET_MS`                               | 600000  | A run still going 5 s past this loses its slot and fails                            |
| `MODEL_FIRST_CHUNK_TIMEOUT_MS`, `MODEL_CHUNK_TIMEOUT_MS` | 300000  | No text, reasoning, tool input or file from the model for this long fails the run   |
| `REQUEST_TIMEOUT_BUDGET_MS`                              | 600000  | Work deadline of one request                                                        |
| `SHUTDOWN_DEADLINE_MS`                                   | 25000   | Drain time on `SIGTERM` before live runs are failed                                 |
| `SANDBOX_SWEEP_INTERVAL_SECONDS`                         | 3600    | How often core releases reserved sandboxes whose conversation never came back       |

A freed slot goes to the longest-waiting run of the account that holds the fewest slots. One account can hold all slots but one, so one busy account alone never makes another wait. With the default of 8, a single account runs 7 at a time. If your pod serves one account, raise `MAX_INPROCESS_WORKERS` by one to get the full number.

Both `MAX_ACCOUNT_*` ceilings are the same for every plan and keep one account from taking the whole deployment. Core counts them in memory, which is exact while it runs as one replica. Size the pod for the accounts you expect to be busy together.

Time inside a tool call does not count toward the chunk timeouts, except a tool the model provider runs itself (such as its web search).

An async run on one core pod:

```mermaid
stateDiagram-v2
  [*] --> Queued: accepted
  Queued --> Running: slot free
  Queued --> Queued: lease renewed
  Running --> Done
  Running --> Failed: over budget or model silent
  Running --> Interrupted: SIGTERM past drain deadline
  Interrupted --> [*]: lease handed back
  Queued --> Recovered: owner pod gone
  Recovered --> Running: next pod, within 30 s
  Done --> [*]
  Failed --> [*]
```

What a core restart does, from `shutdown()` and boot in `apps/core/src/server.ts`:

```mermaid
sequenceDiagram
  participant K as k8s
  participant Old as old core pod
  participant CVX as Convex runtimeIngress
  participant New as new core pod

  K->>Old: SIGTERM
  Old->>Old: stop ingress recovery, server.stop()
  Old->>Old: drain requests and in-process workers
  alt drained before SHUTDOWN_DEADLINE_MS
    Old->>Old: stop isolate pool, sweeper, snapshot watcher
  else runs still going
    Old->>CVX: interruptLiveOwners, fail runs, release leases (3 s budget)
  end
  Old->>Old: flush OTel and NATS, exit
  K->>New: start
  New->>New: require service secrets, prewarm isolate, start sweeper
  loop on boot, then every 30 s
    New->>CVX: recoverQueuedIngress
    CVX-->>New: orphaned queues, each promoted to a new generation
    New->>New: start them on in-process workers
  end
```

Without the interrupt, a conversation stays locked for the 15-minute lease TTL. Convex promotes each queue atomically, so an overlapping pod never runs one twice.

## Edge limits

Traefik's `broods-edge` IngressRoute is generated from `apps/edge/src/routes.ts`. A route added to core or the config plane needs a row there, then the regenerated file in the infra repo.

| Router                                | Limit per client address        |
| ------------------------------------- | ------------------------------- |
| core, config plane, download links    | 1200 a minute (burst 200)       |
| WebSocket upgrades                    | 120 a minute (burst 60)         |
| channel webhooks, media links, health | none, providers share addresses |

Over the limit answers `429` with CORS headers. Traefik binds the node's ports 80 and 443 (`hostPort`) to see each client's own address; behind a load balancer without PROXY protocol every client shares one bucket.

The gateway has its own limit: `GATEWAY_AUTH_FAILURES_PER_MINUTE` (default 20) failed socket logins per address. A `broods machine` daemon's bearer is checked by core after the upgrade, so it counts when core closes the socket with `4401` before sending it any frame. An agent or observability token core could not check, on a 5xx or timeout, gets `502` and does not count. A machine socket core cannot be reached for closes with a reconnect code and does not count either.

## Service secrets

Each secret has one job and none falls back to another. Core refuses to boot without the first four, and the gateway without `TERMINAL_TICKET_SECRET`.

| Secret                             | Job                                                                               | Set on                    | Format       |
| ---------------------------------- | --------------------------------------------------------------------------------- | ------------------------- | ------------ |
| `SERVICE_AUTH_SECRET`              | Service bearer, with `X-Account-Id`; keys the config plane's failed-login buckets | core, Convex              | single value |
| `STAGE_TICKET_SECRET`              | Signs `bdts_` stage tickets (15 min)                                              | Convex signs, core reads  | single value |
| `TERMINAL_TICKET_SECRET`           | Seals sandbox terminal tickets                                                    | core seals, gateway opens | list         |
| `MEDIA_TICKET_SECRET`              | Seals `/v1/media/:ticket` links                                                   | core                      | list         |
| `ACCOUNT_CONFIG_ENCRYPTION_SECRET` | Wraps each account's data key                                                     | core, Convex              | list         |
| `ADMIN_ACCOUNT_SECRET`             | Admin bearer for the account admin routes                                         | core, Convex, dashboard   | single value |
| `ANALYTICS_ID_SECRET`              | Keys the PostHog user and AI session ids; optional                                | core, Convex              | single value |

A list is comma-separated: the first entry seals, every entry opens.

```mermaid
flowchart LR
  A["Prepend new value"] --> B["Roll the pods"] --> C["Drop the old value"]
```

- `TERMINAL_TICKET_SECRET`, `MEDIA_TICKET_SECRET`: the steps above. A media link expires on its own after `MEDIA_TICKET_TTL_SECONDS` (default 30 days); dropping a value stops every link it sealed at the origin, though a CDN that fetched the bytes in time can serve its copy until the ticket would have expired, which is where the route's cache-control stops it. A copy fetched before 2026-11 keeps the old one-year `max-age`.
- `ACCOUNT_CONFIG_ENCRYPTION_SECRET`: follow the [rotation runbook](security.md#rotation-runbook). It adds a `rewrapAllKeys` step; dropping a value before the rewrap finishes makes every config it wrapped unreadable.
- `SERVICE_AUTH_SECRET`, `STAGE_TICKET_SECRET`: change core and Convex together. Rotating the stage secret logs out open dashboard log streams and `broods logs` until they mint a new ticket. It also makes saved Claude Code, Codex and Pi harness sessions unreadable, so those chats start fresh on their next turn.
- `ANALYTICS_ID_SECRET`: never rotate it for security; it guards nothing. A new value makes every user and AI session look new in PostHog.

## Service token rules

The service token never crosses the public door. Only Convex sends it, always to core's in-cluster URL (`BROODS_ACCOUNT_MANAGE_URL`).

```mermaid
flowchart LR
  Client((Client)) -->|"account key,<br/>project key, ticket"| Traefik
  Traefik -->|"+ x-broods-via-gateway<br/>- X-Account-Id"| Core[core]
  Traefik -->|same stamp| Site[Convex config plane]
  Traefik --> Gateway[gateway]
  Gateway -->|"client token<br/>+ x-broods-via-gateway"| Core
  Convex[Convex actions] -->|"SERVICE_AUTH_SECRET<br/>+ X-Account-Id, in-cluster"| Core
  Convex -->|"ADMIN_ACCOUNT_SECRET<br/>account delete"| Core
  Core -->|CONVEX_DEPLOY_KEY| Convex
  Core -->|CLOUDFLARE_MCP_API_KEY| MCP[cloudflare-mcp]
  Core -->|CLOUDFLARE_SANDBOX_API_KEY| SBX[cloudflare-sandbox]
  Core -->|CLOUDFLARE_WORKER_API_KEY| ISO[cloudflare-worker]
  Gateway -->|sealed terminal ticket| SBX
```

- Core (`isServiceToken` in `apps/core/src/shared/auth.ts`) and the config plane both refuse the service token on any request that carries `x-broods-via-gateway`. The header name is `VIA_GATEWAY_HEADER` in `packages/convex/model/serviceBridge.ts`.
- The in-cluster-only paths `/v1/cron-runs` and `/v1/mcp-service/rpc` are routed to core like any other path; core refuses them because a stamped request can never carry a valid service token.
- If Convex cannot reach core, fix the network; there is no public path to open. Set `BROODS_ACCOUNT_MANAGE_URL` to `http://core.beeblast.svc.cluster.local` and allow egress from the `convex` namespace.

## Forwarders

Discord sends regular messages only over a Gateway socket. Every other channel posts to a webhook and needs no forwarder:

```mermaid
flowchart LR
  subgraph planes["BROODS_CONFIG_PLANES"]
    P1[("Convex prod")]
    P2[("Convex dev")]
  end
  P1 -->|"listConnections<br/>subscription"| Sup[supervisor]
  P2 -->|subscription| Sup
  Sup -->|one per token| Conn["socket"]
  Conn -->|fan out| W1["webhook, prod"]
  Conn -->|fan out| W2["webhook, dev"]
```

- One release serves every config plane. Plane `dev` reads its admin key from `CONVEX_DEPLOY_KEY_DEV`. Add a plane to the array, never a release per stage.
- Convex decrypts and returns only the token and webhook path. The forwarder never holds `ACCOUNT_CONFIG_ENCRYPTION_SECRET`.
- A plane that errors keeps its last answer, so a Convex blip closes no socket. `/healthz` never waits on Convex; `/readyz` is `503` until the first plane answers.
- A webhook gets three tries when the request fails (a timeout, a network error, a redirect) or it answers `408`, `429` or a `5xx`. Any other refusal loses the event on the first try.

A Discord socket, from `apps/discord-forwarder/src/socket.ts`:

```mermaid
stateDiagram-v2
  [*] --> connecting: start
  connecting --> ready: READY or RESUMED
  connecting --> exhausted: no IDENTIFY left
  exhausted --> connecting: window has room
  connecting --> backoff: other close, or not ready in 30 s
  ready --> backoff: socket closed
  backoff --> connecting: after backoff delay
  connecting --> fatal: close 4004, 4010 to 4014
  ready --> fatal: fatal close code
  fatal --> [*]: logged, no retry
```

- Discord resets a token after 1000 IDENTIFYs in 24 hours. `DISCORD_IDENTIFY_LIMIT` (default 500) parks the socket first. The counter is in memory, so a crash loop defeats it.
- The backoff starts over only after a connection outlasts `DISCORD_BACKOFF_CEILING_MS`. Six failed resume dials in a row make the forwarder drop the session and identify on Discord's main gateway. From a fresh backoff that takes about 1 minute when dials fail at once and about 4 when each times out; after several short connections it takes longer.
- A RESUME spends no IDENTIFY and only dials a host under `.discord.gg`, so the bot token cannot be sent elsewhere.
- Events go out as `GATEWAY_MESSAGE_CREATE` with a credential derived from the bot token (`discordForwarderToken` in `apps/core/src/shared/discord-wire.ts`) in `x-discord-gateway-token`, plus `thread` for a message in a thread. The bot token itself never crosses the edge, and core refuses it there.

## Upgrading the file system

The Broods file system's server, the sandbox images that carry `file-system` and core speak one version, so they change together:

1. The first upgrade from a version without the file system also moves the old files: follow [Cutover import](storage.md#cutover-import), which has these steps in its order. Else release every reserved sandbox (not the `worker` one of a [retired `disk` workspace](storage.md#retired-disk-workspaces), which holds its only files), also a MicroVM on the old image: `broods sandbox terminate <sandbox> --key <key>`, or terminate on the dashboard's Instances. Wait for background jobs to end. An old client cannot talk to a new server, and an old image does not know how core ends a workspace, so what such a sandbox still holds could not be saved afterwards.
2. Replace the file server first, with the released v0.2.0 or later ([why](self-hosting.md#file-system)); `file-system --version` shows which build runs, as `file-system 0.2.0 (<commit>)`. Then publish the images (MicroVM, workdir and any `config.snapshot` or `options.image` of your own), deploy Convex, and last core with `MICROVM_IMAGE_IDENTIFIER` on the new image.
3. Take new snapshots: one from before boots the old `file-system`.

Core and Convex need a file system build that knows `exclude_patterns`, on `plain` and on `import`, and answers `hidden`: deploy it before them. With an older one, an own-bucket workspace and a managed one that still has to import answer 503 "This deployment's workspace file server cannot keep private folders apart". Do not go back to an older build afterwards: it would show those folders in the shared disk.

The build must also take `before` with a `sub` in `POST /v1/disks/{id}/revoke`. An older one ignores it and ends the whole session, so after a snapshot a sandbox could not mount its workspace again.

The build must take `replace` in `POST /v1/disks/{id}/rename` as well. An older one ignores it, so a rename through the API or the dashboard would overwrite the file that has the new name.

A server does not read the store of a file system from before `file-system session`: start it with an empty data dir and store.

## A closed `lambda` network

A `lambda` sandbox whose network is `deny-all` (the default) or `restricted` runs behind `MICROVM_EGRESS_NETWORK_CONNECTOR_ARN`. The connector `apps/core/sst.config.ts` makes reaches the managed bucket and nothing else, so such a sandbox runs but cannot use a workspace. To allow that, give core a second closed network that reaches the file server's mount port and nothing else:

- `MICROVM_FILE_SYSTEM_NETWORK_CONNECTOR_ARN`: its connector, the output `microvmFileSystemNetworkConnectorArn` of a deploy that had `FILE_SYSTEM_MOUNT_IPV6` ([self-hosting](self-hosting.md)).
- `FILE_SYSTEM_CLOSED_MOUNT_ADDRESS`: the mount address as that network reaches it, such as `tls://host:7070`.

Core uses the pair for a closed sandbox that mounts a workspace. A closed one without a workspace stays on the shared connector, and an `allow-all` one keeps `FILE_SYSTEM_MOUNT_ADDRESS`. One of the two alone counts as none, and core logs a warning about it when it starts. A running sandbox keeps the network it started with. Open nothing else of the file server there: its API port takes the admin secret and no sandbox needs it.

Without the pair, this read-only command, run in `packages/convex`, counts by account the sandboxes that exist now and are concerned. Sandbox configs are stored encrypted, so one that has no sandbox at this moment does not show. First define `rows` as in [Cutover import](storage.md#cutover-import). The count is whole only when it ends with `end of list`:

```bash
rows sandboxInstances && jq -rs 'map(select(.provider == "lambda" and (.egress // "deny-all") != "allow-all" and
  .workspaceName != null) | .accountId) | group_by(.)[] | "\(length) \(.[0])"' sandboxInstances.all &&
  echo "end of list"
```

## Runbooks

| Symptom                                                        | Fix                                                                                             |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Core exits at boot naming a secret                             | Set the missing service secret in the pod env                                                   |
| New route answers `404`, or reaches the wrong plane            | `bun run --cwd apps/edge generate kubernetes`, land it in infra                                 |
| Crons never fire, sandbox deletes leave reservations           | Point `BROODS_ACCOUNT_MANAGE_URL` at core in-cluster; match `SERVICE_AUTH_SECRET` on both sides |
| Every agent config fails to decrypt                            | Put the value that wrapped the keys back in `ACCOUNT_CONFIG_ENCRYPTION_SECRET`                  |
| `deny-all` or `restricted` `lambda` sandboxes fail to launch   | Set `MICROVM_EGRESS_NETWORK_CONNECTOR_ARN` from the `microvmEgressNetworkConnectorArn` output   |
| Discord agent answers `/new` but ignores mentions              | discord-forwarder down or missing that plane. Check `/readyz`                                   |
| Image built but pods run the old version                       | Check the build workflow's `rollout` job and `INFRA_DISPATCH_TOKEN`                             |
| `broods logs` or dashboard stream stops after about 15 minutes | Stage ticket could not be renewed. Re-run `broods login`                                        |

A Discord agent that stays silent:

```mermaid
flowchart TD
  A["Chat agent silent"] --> B{"forwarder /readyz"}
  B -->|"503"| B1["No plane answered yet:<br/>check BROODS_CONFIG_PLANES<br/>and CONVEX_DEPLOY_KEY_*"]
  B -->|"200"| C{"Discord socket state"}
  C -->|fatal| C1["Read the close code.<br/>4014: turn on Message Content Intent"]
  C -->|exhausted| C2["IDENTIFY budget spent:<br/>find the reconnect loop"]
  C -->|ready| E["Forwarder logs a non-OK<br/>webhook response?<br/>Check core and the agent's channel config"]
```

## Drift cleanup

See [CI/CD](ci-cd.md#drift-cleanup).
