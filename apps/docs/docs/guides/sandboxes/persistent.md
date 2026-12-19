# Persistent sandboxes

By default a sandbox is ephemeral. Each call creates a machine, runs, and destroys it. Only workspace files survive. Set `persistent: true` to reserve a long-lived machine instead, so installed packages, code on local disk and running processes survive between calls. It scales down when idle and wakes on the next call.

```ts title="broods/index.ts"
import { defineSandbox } from "broods";

export const devBox = defineSandbox({
  name: "dev-box",
  provider: "sandbox",
  network: { mode: "allow-all" },
  permissionMode: "bypass",
  persistent: true,
  lifecycle: {
    idleTimeoutSeconds: 1800, // scale down after 30 min idle, default 900
    maxLifetimeSeconds: 86400, // rebuild once a day, optional
  },
  onCreate: ["python3 -m venv $HOME/.venv"],
  onResume: ["test -x $HOME/.venv/bin/python"],
});
```

## When to use it

Stay ephemeral unless the agent needs state between calls. Ephemeral runs hold resources only for the seconds a command runs, and there is nothing to leak. Give an ephemeral sandbox a `fallbackProvider` so a full provider hands the run to a second one instead of failing the tool call.

Reserve a machine for iterative coding sessions, long-running work, background jobs, or when you want the live terminal in the dashboard. Avoid it for one-shot tasks.

On `lambda`, a reserved MicroVM counts against your account's allocated memory quota while it runs and while it is suspended. A handful of persistent agents can exhaust the quota, and every new launch then fails with `ServiceQuotaExceededException` and the message "maximum allocated memory limit". Terminate reservations you are done with from the dashboard, under Sandbox, Instances. That frees the quota at once instead of waiting for the idle window. If no reservation is running and launches still fail, the quota itself is too low: check "Max allocated ARM_64 MicroVM memory" for your region in AWS Service Quotas, which can start at 0 on a new account, and request an increase.

## Which machine you get

A persistent sandbox reserves one machine per workspace that mounts it. A persistent sandbox the agent uses without a workspace reserves one machine per agent and sandbox. Pointing the agent at a different sandbox record gives it that record's machine.

Set `options.reservationKey` to choose the reservation yourself. Two sandboxes with the same key share one machine, which is how several agents deliberately work on one box. Keys are scoped to your account, so the same string on another account names a different machine.

Only the workspace mount outlives the reservation. When a reservation ends, local disk is gone.

How one tool call finds its machine:

```mermaid
flowchart LR
  T["bash, file tool<br/>or browse call"] --> P{persistent?}
  P -->|no| N[new machine for this call]
  N --> R1[run] --> X[destroy]
  N -.->|provider full| FB[fallbackProvider]
  P -->|yes| K{reservation}
  K -->|a workspace mounts it| K1[one machine per workspace]
  K -->|options.reservationKey| K3[one machine per key]
  K -->|neither| K2[one machine per agent and sandbox]
  K1 --> RES[(reserved machine)]
  K3 --> RES
  K2 --> RES
  RES --> OC["onCreate once,<br/>onResume on later calls"]
  OC --> R2[run the command]
  OC -->|bash background: true, with a workspace| BG[start a background job]
  BG --> AS["async_status: status, logs, stop<br/>result delivered to the turn's origin"]
```

## Idle and lifetime

A reserved machine moves through these states. Only the workspace survives a recreate or a release.

```mermaid
stateDiagram-v2
  [*] --> Running: first call, onCreate
  Running --> Idle: call ends
  Idle --> Running: next call, onResume
  Idle --> Suspended: idleTimeoutSeconds, default 900
  Suspended --> Running: next call or dashboard terminal
  Running --> Recreated: lambda 8 h cap
  Idle --> Recreated: next call past maxLifetimeSeconds
  Recreated --> Running: fresh disk, workspace kept
  Suspended --> Released: unused 7 days, or Terminate
  Running --> Released: Terminate in the dashboard
  Released --> [*]
```

| Provider  | On idle                                      | Resume           | Limits                                                                                |
| --------- | -------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------- |
| `sandbox` | pause and standby                            | on the next exec |                                                                                       |
| `lambda`  | suspended to a snapshot of memory and disk   | 1 to 10 s        | a MicroVM lives at most 8 hours, then it is recreated                                 |
| `daytona` | stopped by Daytona's idle timeout, disk kept | on the next call | stopped 24 h after a start unless a call re-arms it; `maxLifetimeSeconds` not applied |
| `e2b`     | paused, files, installs and processes kept   | on the next call |                                                                                       |
| `vercel`  | stopped, filesystem kept                     | on the next call | each call keeps the session open; 24 h cap (45 min on Hobby)                          |
| `worker`  | nothing to stop; files kept in storage       | on the next call | no idle time: nothing runs between commands                                           |

`idleTimeoutSeconds` defaults to 900 and can be at most 7 days. `maxLifetimeSeconds` is an optional ceiling on age since creation, at most 30 days. It is checked when a call acquires the machine, so it never interrupts a running command; the call that trips it boots a fresh machine. Daytona does not apply it. On Vercel the idle window is at most 24 hours, the longest session Vercel allows on Pro and Enterprise (45 minutes on Hobby). Each call keeps the session open one idle window past its own end, so a busy sandbox is never stopped mid-command until it reaches that session cap.

Idle scale-down never pauses a machine while a background job runs, except on Vercel: there a job keeps the session open only while something polls it, so a job left unpolled for longer than the idle window stops with the session. Set `idleTimeoutSeconds` above the job's run time. Daytona also stops a sandbox 24 hours after it starts, busy or not, unless a call re-arms that stop; poll a longer job more often than every 12 hours.

On the managed service, sandbox time counts from each use until `idleTimeoutSeconds` scales the machine down, because the provider bills that idle stretch too. A suspended `lambda` MicroVM keeps counting a little for its stored snapshot until it resumes or is released. A `lambda` MicroVM that bursts above its 1 vCPU / 2 GB baseline also counts the extra vCPU and memory while it is used, the way AWS bills it. A shorter idle timeout uses less of the plan's monthly sandbox time. An `worker` sandbox has no idle stretch: it counts only the milliseconds its commands ran, plus one request each. The dashboard shows it under Resources on a project's Usage tab, and for all of the org's projects under Settings → Organization → Usage.

### Terminate on idle

`lifecycle.onTimeout: "terminate"` deletes an instance idle for `idleTimeoutSeconds`, and its disk, instead of suspending it; its row leaves the instance list. The sandbox sweep does it, so it lands up to `SANDBOX_SWEEP_INTERVAL_SECONDS` (an hour by default) after the window ends. `POST /v1/sandboxes/{sandboxId}/timeout` (SDK `resetSandboxTimeout`, MCP `reset-timeout`) restarts the countdown from now on the provider and on the instance; it never interrupts a running command.

## Stop, start and fork

| Provider  | Stop and start                                       | Fork                           |
| --------- | ---------------------------------------------------- | ------------------------------ |
| `sandbox` | `409`: workdir keeps memory on suspend, no cold stop | disk and memory                |
| `daytona` | stop drops memory, keeps the disk; start cold boots  | disk, and memory while running |
| `vercel`  | stop ends the session, files kept; start opens one   | `409`                          |
| others    | `409`                                                | `409`                          |

`POST /v1/sandboxes/{sandboxId}/stop` and `/start` (SDK `stopSandbox`, `startSandbox`) take the `reservationKey`. A stopped instance also starts on its next command. `POST /v1/sandboxes/{sandboxId}/fork` (SDK `forkSandbox`) copies an instance into a new reservation, `forkKey` or `<reservationKey>-fork-<8 characters>`. The two change apart from then on, and either can be terminated while the other runs. A workspace is not part of the copy: it lives on its own disk and both instances mount it again on their next command, so fork the workspace from a checkpoint when the fork needs its own files.

## Files

`PUT` and `GET /v1/sandboxes/{sandboxId}/files?reservationKey=…&path=/abs/path` (SDK `uploadSandboxFile`, `downloadSandboxFile`, MCP `sandbox-action` `upload` and `download`) move one file of up to 32 MiB in or out of an instance, anywhere on its disk. An upload makes the parent directories and replaces the file in one step. `sandbox` uses workdir's file API; every other provider that runs commands moves the bytes through bash in chunks, so a large file takes a few seconds there.

## Setup commands

`onCreate` runs once, when the machine is first reserved. `onResume` runs when it is acquired again. Both need `persistent: true`.

| Provider                       | When `onResume` runs                         |
| ------------------------------ | -------------------------------------------- |
| `sandbox`, `daytona`, `lambda` | on every call                                |
| `vercel`                       | only when a stopped sandbox resumes          |
| `e2b`                          | not supported. Put setup in the E2B template |
| `cloudflare`, `worker`         | not supported. The Worker sets the machine   |

Make `onResume` idempotent, since on most providers it runs every time.

## Background jobs

On a persistent sandbox `bash` accepts `background: true`. The command starts as a detached job and the tool returns a `statusId` at once:

```text
bash          { command: "uv run train.py", background: true }  → statusId
async_status  { statusId }                    → running, completed with logs, or failed
async_status  { statusId, action: "logs" }    → tail the output
async_status  { statusId, action: "stop" }    → stop the job
```

When the job exits it reports back, the conversation resumes with the result, and the follow-up goes to wherever the turn came from:

| Turn came from      | Result delivered                                                        |
| ------------------- | ----------------------------------------------------------------------- |
| A chat channel      | posted into the same chat                                               |
| WebSocket           | published to the conversation stream, replayed on reconnect             |
| Direct or async API | settled on the run status, and lifecycle webhooks fire `agent.finished` |

The model does not have to poll, though it can. `async_status` is added automatically when the agent has a workspace on a persistent sandbox. A persistent sandbox used with no workspace does not get it.

- Auto-delivery needs the sandbox to reach the Broods gateway, so use `network.mode: "allow-all"` or allow that host. Without egress the job still runs and `async_status` polling still works.
- `logs` and `stop` exist only where the provider exposes live job control. E2B launches jobs natively and offers `status` only.
- `sandbox`, `daytona` and `vercel` run at most 10 background jobs at once.
- A job killed because its machine was recreated reports `failed`, never "running forever".
- No account key enters the sandbox. The job reports back with a short-lived token of its own.
- Discord delivers a late reply with the bot token, so the bot needs the Send Messages permission in that channel.

## Processes

A process runs as long as it likes on a persistent instance, with stdin open, and any client can attach to it later and read on from where it left off:

```ts
const { processId } = await account.startSandboxProcess(
  sandboxId,
  key,
  "python3 -i",
  {
    env: { DEBUG: "1" },
  },
);
await account.writeSandboxProcessStdin(
  sandboxId,
  key,
  processId,
  "print(6 * 7)\n",
);
let cursor = 0;
for await (const event of account.attachSandboxProcess(
  sandboxId,
  key,
  processId,
)) {
  if (event.type === "output") cursor = event.cursor;
  break; // disconnect: the process keeps running
}
for await (const event of account.attachSandboxProcess(
  sandboxId,
  key,
  processId,
  { cursor },
)) {
  // output after `cursor` only, then `exit` once it ends
}
await account.killSandboxProcess(sandboxId, key, processId);
```

| Interface | Processes                                                                                                                         |
| --------- | --------------------------------------------------------------------------------------------------------------------------------- |
| API       | `POST /v1/sandboxes/{sandboxId}/processes`, then `GET …/processes/{processId}` (`/attach` streams), `POST …/stdin`, `POST …/kill` |
| SDK       | `startSandboxProcess`, `readSandboxProcess`, `attachSandboxProcess`, `writeSandboxProcessStdin`, `killSandboxProcess`             |
| MCP       | the `sandbox-action` tool's `process-start`, `process-read`, `process-stdin` and `process-kill` actions                           |

- The cursor counts bytes of output, stdout and stderr merged, and never splits a character. Reading from cursor 0 replays everything.
- An attach takes over from the one before, which ends with `detached`, unless it passes `shared`. Each instance holds up to 32 attached sessions; detached processes do not count.
- `env` is laid over the sandbox config's `envVars` for that process only, as it is on `execSandbox`.
- There is no time limit. A kill stops the process and everything it started; its exit code is then 143. Up to 64 run at once per instance.
- Processes and their output live in `/tmp/broods-processes` on the instance. It needs a provider whose instance keeps processes between commands, so not `worker`.

## Ports

A server on a persistent instance is reachable through Broods once you expose its port. Ports are private: every request needs a port token, and a public port is opt-in.

```ts
await account.startSandboxProcess(
  sandboxId,
  key,
  "python3 -m http.server 8000",
);
const { url } = await account.exposeSandboxPort(sandboxId, key, 8000);
const { token } = await account.createSandboxPortToken(sandboxId, key, 8000, {
  ttlSeconds: 3600,
});
await fetch(`${url}index.html`, { headers: { "X-Broods-Port-Token": token } });

// Node only: the private port on http://127.0.0.1:<port>/, token renewed for you.
const forward = await forwardSandboxPort(account, sandboxId, key, 8000);
await forward.close();
```

| Interface | Ports                                                                                                                                                             |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| API       | `PUT` and `DELETE /v1/sandboxes/{sandboxId}/ports/{port}`, `GET …/ports`, `POST` and `GET …/ports/{port}/tokens`, `DELETE …/tokens/{tokenId}`                     |
| SDK       | `exposeSandboxPort`, `listSandboxPorts`, `unexposeSandboxPort`, `createSandboxPortToken`, `listSandboxPortTokens`, `revokeSandboxPortToken`, `forwardSandboxPort` |
| MCP       | the `sandbox-action` tool's `port-expose`, `port-list`, `port-unexpose`, `port-token-create`, `port-token-list` and `port-token-revoke` actions                   |

- The port answers at `/v1/ports/{routeId}/{port}/` on your Broods URL. Without a valid token in `X-Broods-Port-Token` a private port answers 401. `exposeSandboxPort(..., { public: true })` opens it to anyone with the URL.
- A token opens one port of one instance. It lasts a day unless `ttlSeconds` says otherwise, a year at most. Broods keeps only its session, never the token, so it is shown once. Revoking it, or unexposing the port, refuses every later request at once.
- A request to a suspended instance resumes it before it is answered, so an idle preview costs nothing until someone opens it.
- Requests are plain HTTP and run through the instance's shell with `curl`, so the image needs `curl`. A request body takes up to 96 KiB and the answer is held whole, up to the provider's output limit; no WebSocket and no streaming yet.
- The route ends when the instance does: a new reservation gets a new route and needs its ports exposed again.

## Services

A service is a long-running command declared in the sandbox config. Broods keeps it running: when it exits it starts again after 1 s, then twice as long each time up to 30 s, back to 1 s after a run of 10 s or more.

```ts
await account.createSandbox({
  name: "app",
  config: {
    provider: "sandbox",
    persistent: true,
    services: [
      {
        name: "web",
        command: "npm start",
        cwd: "app",
        port: 3000,
        ingress: true,
      },
      { name: "worker", command: "node worker.js" },
    ],
  },
});
const services = await account.getSandboxServices(sandboxId, key);
// [{ name: "web", state: "running", restarts: 0 }, { name: "worker", state: "backoff", restarts: 4 }]
```

| Interface | Services                                                                   |
| --------- | -------------------------------------------------------------------------- |
| API       | `services` in the sandbox config, `GET /v1/sandboxes/{sandboxId}/services` |
| SDK       | `getSandboxServices`                                                       |
| MCP       | the `sandbox-action` tool's `services` action                              |

- Services start when the instance is acquired, after `onCreate` and `onResume`, from the work directory (`cwd` is relative to it) with the config's `envVars`; a run's own variables and tokens never reach them. Each acquire starts any that are down, restarts one whose command or `cwd` changed, and stops one no longer declared.
- `state` is `running`, `backoff` (waiting to restart after an exit) or `stopped` (not running on this instance yet, for example after a cold boot before the next acquire). Reading the state runs a command in the instance, so it wakes a suspended one.
- A suspend keeps services running where the provider keeps memory (`sandbox`, `lambda`). A stop, or a provider that boots fresh, starts them again on the next acquire, with the restart count from 0.
- `ingress: true` exposes the service's `port` through [Ports](#ports), private, on every instance of the sandbox. Mint a port token to reach it, or expose it again with `public: true`.
- Output goes to `/tmp/broods-services/<name>.log` in the instance, cut to its last 512 KiB past 1 MiB.
- Up to 10 services, names in lowercase letters, digits and dashes. Supported on `sandbox`, `lambda` (the image supervises them itself, so its image must have `POST /services`), `daytona`, `vercel`, and `machine`, where they need no `persistent` and start on the first command; each machine sandbox keeps its files under `/tmp/broods-services/<sandboxId>/`.

## Terminals

`bash` with `pty: true` gives the agent a real terminal for programs that need one. It works on every provider. See [What the model sees](index.md#what-the-model-sees).

The dashboard gives you a live terminal on `sandbox` and `lambda` instances, under Sandbox, Instances. It is a real TTY, and connecting resumes a suspended instance. Other providers get a command runner capped at 30 seconds and 64 KiB per command. A `lambda` reservation made before terminals shipped has to be terminated and reserved again once to get one; the API answers `409` with that hint.

## Cleanup

- Deleting a workspace, a sandbox config or the account from the dashboard or the API tries to terminate its reserved machines, then deletes it. Deleting a workspace this way also removes its files, unless it uses your own bucket.
- A CLI sync (`broods deploy --prune`, or a resource removed under `broods dev`) tries to terminate the reserved machines first. A sandbox config is kept while a reservation is still live: the prune lists it in a warning, and a single delete answers `409`. Terminate the reservation from the dashboard and run it again. A workspace is deleted after the terminate attempt. The CLI path does not remove workspace files.
- A reservation that has not been used for 7 days expires, and the machine is deleted at its provider.
- Terminate a reservation from the dashboard to free it immediately.

See [Providers](providers.md) for per-provider details and [Sandbox internals](../../internals/sandboxes.md) for how reservations are tracked.
