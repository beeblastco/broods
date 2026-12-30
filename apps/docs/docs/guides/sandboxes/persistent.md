---
title: Persistent AI agent sandboxes and lifecycle
description: Keep installed packages, local files and background jobs alive across runs with persistent sandboxes, idle scale-down, setup hooks and live terminals.
sidebar_label: Persistent sandboxes
---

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

A persistent sandbox reserves one machine per workspace that mounts it. That machine belongs to the one sandbox record: another persistent sandbox on the same workspace gets its own, with its own network, image and `onCreate`, and both see the same workspace files. A persistent sandbox the agent uses without a workspace reserves one machine per agent and sandbox. Pointing the agent at a different sandbox record gives it that record's machine.

Set `options.reservationKey` to put every agent that uses this sandbox without a workspace on one machine, which is how several agents deliberately work on one box. Agents that mount the same workspace through the same sandbox share its machine without a key. A key belongs to its sandbox record: the same string on another sandbox or another account names a different machine.

A reserved machine keeps the network it was made with. After you tighten `network` on the record, terminate its instances so the next call makes new ones. `cloudflare` and `worker` apply the network on every call.

Only the workspace mount outlives the reservation. When a reservation ends, local disk is gone.

How one tool call finds its machine:

```mermaid
flowchart LR
  T["bash, file tool<br/>or browse call"] --> P{persistent?}
  P -->|no| N[new machine for this call]
  N --> R1[run] --> X[destroy]
  N -.->|provider full| FB[fallbackProvider]
  P -->|yes| K{reservation}
  K -->|a workspace mounts it| K1[one machine per sandbox and workspace]
  K -->|options.reservationKey| K3[one machine per sandbox and key]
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

An account can have up to 200 sandboxes running at once. Suspended ones do not count, and neither do your own machines or sandboxes on your own provider key. Past that a new one fails with a message that says so: delete the ones you no longer need, or set a shorter `lifecycle.idleTimeoutSeconds` so idle ones stop sooner.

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

Idle scale-down does not pause a machine while a background job is working. On `sandbox` and `lambda` that holds for up to 24 hours, and a job that prints nothing and uses under 9 seconds of CPU for 15 minutes counts as idle: its machine then pauses after `idleTimeoutSeconds`, the job stops where it is, and it goes on when the machine is next used. A server nobody calls is let go this way. Broods does not look at an idle job again until its machine is used, so a job that waits silently for longer than 15 minutes is paused even if it has started working again. Let such a job print a line now and then. On `daytona` the machine stays up until its last job ends, quiet or not. On Vercel a job keeps the session open only while something polls it, so a job left unpolled for longer than the idle window stops with the session. Set `idleTimeoutSeconds` above the job's run time. Daytona also stops a sandbox 24 hours after it starts, busy or not, unless a call re-arms that stop; poll a longer job more often than every 12 hours.

On `sandbox`, `lambda` and `daytona`, Broods follows each background job itself: its output shows in the Sandbox page's Logs tab while it runs, and its result reaches the conversation when it ends, even when the sandbox's network blocks the way back. Only a job that ends while it counts as idle, in a sandbox with no way out, reports once the machine is used again. After 24 hours it stops following, and the idle timeout applies like on any idle machine; on `daytona` the 24 hour stop applies instead.

On the managed service, sandbox time counts from each use until `idleTimeoutSeconds` scales the machine down, because the provider bills that idle stretch too. A background job that Broods follows counts as use for as long as it keeps the machine up. A suspended `lambda` MicroVM keeps counting a little for its stored snapshot until it resumes or is released. A `lambda` MicroVM that bursts above its 1 vCPU / 2 GB baseline also counts the extra vCPU and memory while it is used, the way AWS bills it. A shorter idle timeout uses less of the plan's monthly sandbox time. An `worker` sandbox has no idle stretch: it counts only the milliseconds its commands ran, plus one request each. The dashboard shows it under Limits on a project's Usage tab, and for all of the org's projects under Settings → Organization → Usage.

## Setup commands

`onCreate` runs once on each machine, when it is first reserved. `onResume` runs when it is acquired again. Both need `persistent: true`.

A workspace outlives its machines. The next machine runs `onCreate` again with the files of the last one already there, so a command that writes into the workspace must work a second time: `git clone` into a folder that exists fails. A machine started from a snapshot that was taken on the same workspace is the exception: it carries the mark that the setup is done, so its own `onCreate` does not run.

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

- On `sandbox` and `lambda`, auto-delivery works without egress. Other providers need the sandbox to reach the Broods gateway, so use `network.mode: "allow-all"` or allow that host. Without it the job still runs and `async_status` polling still works.
- `logs` and `stop` exist only where the provider exposes live job control. E2B launches jobs natively and offers `status` only.
- `sandbox`, `daytona` and `vercel` run at most 10 background jobs at once.
- A job killed because its machine was recreated reports `failed`, never "running forever".
- No account key enters the sandbox. The job reports back with a short-lived token of its own.
- Discord delivers a late reply with the bot token, so the bot needs the Send Messages permission in that channel.

## Terminals

`bash` with `pty: true` gives the agent a real terminal for programs that need one. It works on every provider. See [What the model sees](index.md#what-the-model-sees).

The dashboard gives you a live terminal on `sandbox` and `lambda` instances, under Sandbox, Instances. It is a real TTY, and connecting resumes a suspended instance. Other providers get a command runner capped at 30 seconds and 64 KiB per command. A `lambda` reservation made before terminals shipped has to be terminated and reserved again once to get one; the API answers `409` with that hint.

## Cleanup

- Deleting a workspace, a sandbox config or the account from the dashboard or the API tries to terminate its reserved machines, then deletes it. Deleting a workspace also moves its files to the [trash](../workspaces.md#deleted-workspaces), unless it uses your own bucket.
- A CLI sync (`broods deploy --prune`, or a resource removed under `broods dev`) tries to terminate the reserved machines first. A sandbox config is kept while a reservation is still live: the prune lists it in a warning, and a single delete answers `409`. Terminate the reservation from the dashboard and run it again. A workspace goes to the trash after the terminate attempt, and its files follow.
- A reservation that has not been used for 7 days expires, and the machine is deleted at its provider.
- A sandbox whose workspace writes cannot be saved is not deleted: terminating it, or deleting its config or workspace, answers `409` `workspace_unsaved`. Try again. After an hour it is deleted without those writes, and the audit log says so. Writes that are already lost, because the mount was cut off or killed, do not hold it: it is deleted and the audit log says so.
- When a workspace was cut off from the file server while it held unsent writes, or its mount was killed, the next command mounts it again and starts its output with `About this workspace, from before this command:` and what may be lost. Check what the command before it wrote.
- On `sandbox`, suspending saves every workspace first and fails when it cannot.
- Terminate a reservation from the dashboard to free it immediately.

See [Providers](providers.md) for per-provider details and [Sandbox internals](../../internals/sandboxes.md) for how reservations are tracked.
