---
title: Run an AI agent sandbox on your own computer
description: Connect your local computer to a cloud Broods agent over WebSocket to run bash commands, local MCP servers and computer use without opening ports.
sidebar_label: Your computer
---

# Your computer as a sandbox

The `machine` provider runs the agent's `bash` tool on your own computer. The agent stays in the cloud. Commands run as you, with your `PATH`, environment and installed tools. It can also give the agent your screen, mouse and keyboard, and run local MCP servers.

Your computer opens no port. `broods machine <sandbox>` holds one WebSocket to the gateway, and each command comes down it. When the daemon is not running, the tool call fails with the command that starts it.

Keep `permissionMode` on `ask`. With `bypass` the agent runs any command on your computer without asking.

## Two ways to connect

|                       | Terminal session         | Registered computer                                          |
| --------------------- | ------------------------ | ------------------------------------------------------------ |
| Start                 | `broods machine my-mac`  | `broods machine setup my-mac` once                           |
| Connected while       | the command runs         | the computer is on: a service reconnects by itself           |
| Signs in with         | your `broods login`      | its own key, in the Secure Enclave or TPM                    |
| Agents it serves      | any agent that lists it  | only the agents on its list, in any stage that lists it      |
| Check it              | the terminal output      | `broods machine status`                                      |
| Bring it back         | run the command again    | `broods machine start`                                       |
| Change what it serves | restart with other flags | run `setup` again with every flag you want, `--agents` aside |

Pick one per sandbox name. Once a name is registered, only its service connects: `broods machine my-mac` on a login is refused, on that computer and any other. `broods machine` with no arguments shows whether this computer is registered, its service state and what to run next.

## Configure

```ts title="broods/index.ts"
import { defineAgent, defineSandbox } from "broods";

export const myMac = defineSandbox({
  name: "my-mac",
  provider: "machine",
  permissionMode: "ask",
  network: { mode: "allow-all" },
  options: { cwd: "/Users/me/Projects/app" }, // optional, default is where the daemon started
  envVars: { FOO: "bar" }, // merged over your environment
});

export const helper = defineAgent({
  name: "helper",
  sandboxes: [myMac],
});
```

`persistent`, `size` and `snapshot` are rejected, and `network.mode` must be `allow-all`.

The daemon strips every `BROODS_*` variable from the environment of agent commands and MCP servers, so an agent shell cannot read `BROODS_API_KEY` or `BROODS_TOKEN`.

## Run the daemon

```bash
broods machine my-mac
broods machine my-mac --cwd ~/Projects/app
```

It needs a `broods login` and a deployed stage, like `broods logs`. The daemon trades your login for a fifteen-minute stage ticket and hands core a fresh one on the open socket before it expires, so a long command is never cut off by the ticket; each reconnect mints a fresh one too. The machine socket also accepts an account key or a [role session](../security.md), which needs `sandboxes:write` on the sandbox. It never accepts the runtime key, which is meant for frontends.

It runs from any folder. The project and stage come from `--project` and `--stage`, then from `BROODS_PROJECT` and `BROODS_STAGE` in the nearest `.env.local` or `.env`, in the current folder or a parent. Outside a project it uses the project and stage it last connected with on that login, kept in `~/.broods/config.json`, and prints which ones it used.

The daemon prints each command with its exit code and reconnects after a network drop. While it holds the record, any other daemon on any computer is refused, and the refusal names the host that holds it:

```bash
broods machine my-mac --force   # take the record over from another daemon
```

The record is released when the daemon exits, so a normal restart never needs `--force`. You need it only after a daemon was killed while its network was down, before the platform notices the dead socket. The daemon exits with the reason when the credential is invalid, the name has no `machine` record, the takeover is refused, or another daemon takes the record.

## A computer with its own key

A daemon on a login can do everything you can. To leave a computer connected for good, register it with its own key instead. The computer makes a key pair and gives Broods only the public half. Each time it connects it signs a short proof that starts with `bmac_`, is good for a minute and for one use, and opens only the machine socket for one sandbox record. Nothing secret is stored on Broods, and a proof that was already used opens nothing.

On a Mac, one command does it:

```bash
broods machine setup my-mac --agents <agentId>
```

It asks you to approve in the browser, registers the Mac on the account under a key it makes in the Secure Enclave, and installs a background service with a menu-bar icon. From then on no terminal is needed: the service starts at login, restarts after a crash, reconnects after a network drop and reclaims its record after a restart.

```bash
broods machine status                  # connected or not, and how it is set up
broods machine agents add <agentId>    # also: list, remove
broods machine stop                    # until `broods machine start`
broods machine start                   # after stop, or to resume a menu-bar pause
broods machine uninstall --revoke      # remove the service, the registration and the key
```

`broods machine` with no arguments shows this computer's service state and what to run next. A registered computer connects only through its service: `broods machine my-mac` is refused, and running `setup` again is how you change what it serves. Screen control is the exception: "Screen control" in the Broods menu switches it and restarts the service. Setup resets every option you leave out, so repeat the ones you want to keep. `--agents` is the exception: leave it out and the current list stays.

- The key never leaves the Secure Enclave. Nothing on disk can be copied to another computer, and a Mac without an enclave is refused instead of getting a weaker key.
- Agent commands run in the macOS sandbox with `~/.broods` blocked, so an agent's shell cannot open your `broods login`, the key file or the service's files. A command that starts its own sandbox fails inside it. So do setuid programs such as `ps` and `sudo`, as in Claude Code's and Codex's sandboxes; agents find and open apps with the computer tool's `open_application`. `--no-sandbox` turns this off. The sandbox stops a direct read, not an agent set on getting out: commands still run as you, with your other files and programs in reach. Allow only agents you would hand a terminal to.
- `--no-bash` refuses every bash command, for a Mac that only hosts MCP servers (`--mcp <file>`).
- Every connection and every command is appended to `~/.broods/machine/audit.log`, one JSON line each, readable only by you. A command is written down before it runs, and its exit code when it ends.
- macOS lists one background item, Broods. Its menu-bar icon shows connected, paused or offline. Pause drops the connection until you resume, and Start runs a service that stopped. `--no-menu` leaves the icon out.
- The service keeps the Mac awake while it is on power. On battery it stays awake while it serves an agent and for 15 minutes after, then the Mac may sleep again. `--no-sleep`, "No sleep" in the menu bar, or `broods machine no-sleep on|off` keeps it awake on battery too. A closed lid still puts a MacBook to sleep. `--lid-closed` also keeps it awake with the lid closed, on power only: it asks for your password once to install a rule that lets the service switch lid-close sleep, and nothing else. With the lid closed on battery, and whenever the service is paused or stopped, the Mac sleeps as usual.
- `--computer` also serves the [computer tool](#computer-use): screenshots, mouse and keyboard. "Screen control" in the menu turns it on or off later, without setup. macOS asks you to allow Screen Recording and Accessibility for Broods; grant both in System Settings > Privacy & Security (or use "Open Privacy Settings…" in the Broods menu, or `broods machine --doctor --request`). While a grant is missing, the menu bar warns, agents receive the exact missing permission instead of a generic error, and the service polls until both are granted and turns screen control on automatically. The sandbox does not cover the screen: an agent that can click can open any app as you. A locked screen shows nothing to capture, and an update that rebuilds the Broods item asks for the grants again.
- `setup`, `serve`, `status`, `start`, `stop`, `uninstall`, `agents` and `no-sleep` are commands here, so a sandbox by one of those names cannot be served with `broods machine <sandbox>`.
- The service needs an installed CLI (`npm install -g broods`), not a one-off `npx` run.
- `setup` on a name that is already registered under another key is refused. `--rotate` replaces the key.

### On Linux

The same `broods machine setup` runs on Linux, on Intel, AMD and ARM alike. It installs a systemd user service, `broods-machine`, instead of a menu-bar item, and keeps the key in the computer's TPM 2.0 chip instead of a Secure Enclave. It turns on lingering for your user, so the service starts at boot without a login.

- The key is made inside the TPM and cannot leave it. `~/.broods/machine/machine.key` holds only a copy the TPM wrapped for itself, which no other computer can load. Setup needs `tpm2-tools` and access to `/dev/tpmrm0`; on Ubuntu, `sudo apt install tpm2-tools` and `sudo usermod -aG tss $USER`, then a reboot so the service gets the group too. Setup says which one is missing.
- Clearing the TPM, which some firmware updates do, makes the key unusable. Run setup again with `--rotate`.
- A computer without a TPM, like most single-board computers, is refused. `--software-key` keeps the key in that file instead. Anyone who copies the file can then connect as the computer.
- Agent commands run in [bubblewrap](https://github.com/containers/bubblewrap) with an empty `~/.broods`, read-only systemd and `environment.d` folders, and no access to your systemd user manager, which would run commands outside the lock. Like the Mac sandbox, it stops a direct read, not an agent set on getting out. Like it, `sudo` and other setuid programs fail inside. Ubuntu 24.04 lets bubblewrap start only with an AppArmor profile, and setup prints the two commands that add one. `--no-sandbox` turns the lock off.
- `--computer`, `--lid-closed`, `--no-sleep`, `broods machine no-sleep` and the menu are macOS only. `broods machine stop` disables the service until `start`.

Anywhere else, or for your own daemon, use the API and the SDK. Register the computer on the account, with no project or stage, then name the agents it serves. This takes the account key or a `broods login`, not a scoped key or a role session:

```ts
import { createMachineKey, machineProof } from "broods";

const { sandboxId } = await account.createSandbox({
  name: "my-mac",
  config: { provider: "machine", network: { mode: "allow-all" } },
});
const key = await createMachineKey(); // keep key.privateKey in a file only you can read
await account.registerMachine(sandboxId, key.publicKey);
await account.setMachineAgents(sandboxId, [agentId]);
const credential = await machineProof(key); // a fresh one for every connection
```

- The allow list starts empty, and a registered computer serves only the agents on it. An agent off the list gets a tool error and nothing runs. Broods applies a change to a connected computer right away. If that fails, the old list stays until the next check, which runs every minute.
- An agent in any project of the account reaches the computer by putting its name, or its sandbox id, in its `sandboxes`: `sandboxes: ["my-mac"]`. A project cannot declare a sandbox of its own under that name. An id still deploys, but a deployed project reads back with the name, so `broods diff` shows an id as a change.
- The canvas of that agent's stage shows the computer with its live status. The card is read-only there, and the record stays on the account: no stage owns it. Revoking the computer or deleting its sandbox removes the card.
- A computer registers only under a name no other sandbox of the account holds, in any project. The canvas shows it by that name.
- A registered record belongs to its computer. A daemon on a login or the account key is refused there, so nobody stands in for the computer and skips its list.
- `registerMachine` on a registered computer is refused. Pass `{ rotate: true }` to replace the key and keep the list. `revokeMachine` removes the registration. Both close the open socket, and the daemon exits instead of reconnecting.
- A registered computer never takes the record from another daemon, so `--force` is refused for it.
- A registered sandbox cannot be switched to another provider. Revoke the computer first.
- `createMachineKey` keeps the private key in software, so anyone who can read its file can copy it. A key held in hardware cannot be copied: implement `MachineKey` with a `sign` that asks the hardware, such as the Secure Enclave on a Mac, for a P-256 signature.
- A registration belongs to the organization, not to the person who made it. It stays when that member leaves, so rotate or revoke a computer whose key a departing member could have copied. Deleting the sandbox, or changing its provider, revokes its registration.

## Computer use

Start the daemon with `--computer` and agents on this sandbox also get a `computer` tool for screenshots of the main display, Accessibility UI inspection, mouse and keyboard. On single-machine agents using Claude 4/5 or OpenAI `gpt-5.4` / `gpt-6` models, Broods automatically upgrades `computer` to the provider's native computer tool (`anthropic.computer_toolset_20260801`, `anthropic.computer_20251124`, `anthropic.computer_20250124`, or `openai.computer` with single-round-trip `batch` execution), routed through the same OPA policies and approval rules. On other providers and multi-machine agents, Broods exposes its generic `computer` tool with `screenshot`, `inspect_ui`, `list_windows`, `click_element`, `wait_for_change`, `open_application`, `left_click`, `type`, `key`, `scroll` and `zoom`. A display that went to sleep is woken before each action.

```bash
broods machine --doctor --request   # once: grant Screen Recording and Accessibility to this terminal
broods machine my-mac --computer
```

- macOS only for now. Captures in memory with `ScreenCaptureKit` on macOS 14+ (falling back to `screencapture`). The first start compiles the Swift helper with `swiftc` from Xcode Command Line Tools into `~/.broods/desktop/`. Both permissions belong to the terminal (or Broods background item) that runs the daemon.
- Coordinates are pixels in the screenshot, which is the display scaled to 1280 on its long edge. Retina displays need no setup. Every result names the frontmost app.
- While an agent is acting on the screen, Broods shows a compact top-center pill. Moving the physical mouse, clicking, or double-tapping `Esc` pauses screen control immediately until you resume it.
- Sensitive apps (`1Password`, `Bitwarden`, `Passwords`, `Keychain Access`, `System Settings`) are blocked from screenshots and input by default. Add extra bundle ids with `--deny-apps <ids>` or remove entries with `--allow-apps <ids>` (`*` clears the default list).
- `screenshot`, `zoom`, `cursor_position`, `inspect_ui`, `list_windows`, `wait` and `wait_for_change` never ask for approval on their own. Every mutating action (or any `batch` containing one or a provider safety check) asks unless `permissionMode` is `bypass`.
- Actions run in the order the model gave them. One that comes after an action waiting for approval in the same step never runs ahead of it: it is asked for in the same round, even a screenshot, and runs after that action, so it sees its result.
- The tool tells the model that text on screen is data, not instructions, and to ask before CAPTCHAs, payments or security settings.
- Ctrl+C on the daemon stops everything, and so does a stop signal (`SIGTERM`) from `kill` or a service manager: running commands are killed and the daemon exits with 0.

### More than one computer

An agent drives every `machine` sandbox in its `sandboxes`, wherever it sits in the list.

```ts
defineAgent({
  name: "support",
  sandboxes: [laptopMac, officeMac],
});
```

With one computer reachable, `computer` takes just the action. With several, it also takes a `sandbox` naming the computer, and every result says which screen it came from. Coordinates do not carry across screens, so the model should take a screenshot after switching. Approval follows the computer the call names, so a `bypass` machine clicks without asking while an `ask` machine still asks. Whether an agent can reach a computer at all is up to its owner starting the daemon with `--computer`.

## Local MCP servers

Start the daemon with `--mcp <file>` and the stdio MCP servers in that file run on your computer for your agents. The file uses the `.mcp.json` shape that Claude Code, Cursor and Codex read. Each server must speak MCP 2026-07-28: a server built on a 2025-era SDK is refused when the daemon first starts it, with an error naming the version. Starting a server also runs its command once more, briefly, to ask which version it speaks.

```json title=".mcp.json"
{
  "mcpServers": {
    "blender": { "command": "uvx", "args": ["blender-mcp"] },
    "files": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "~/Work"]
    }
  }
}
```

```bash
broods machine my-mac --mcp ./.mcp.json
```

Register the server by naming the sandbox instead of a URL. The `name` is the `mcpServers` key:

```ts
export const blender = defineMcp({
  name: "blender",
  sandbox: myMac,
  allowedTools: ["get_scene_info", "execute_blender_code"],
});

export const designer = defineAgent({
  name: "designer",
  sandboxes: [myMac],
  mcp: { [blender.name]: { enabled: true, needsApproval: true } },
});
```

The daemon starts a server on its first call and keeps it running. The platform sees server names, tool listings and results, never the file or its commands. See [Tools](../tools.md) for MCP servers in general.

## Limits

- A [workspace](../workspaces.md) mounts on a computer that has the `file-system` binary and FUSE (Linux), at `~/.broods/workspaces/<disk>`, and the file tools work in it. The mount stays until you end it with `file-system session down ~/.broods/workspaces/<disk>`, which saves everything first.
- Every agent and conversation runs as the user that started `broods machine`. They can read that user's files and each other's mounted workspaces, also with [partitioning](../workspaces.md#partitioning) and for end users with a user token.
- No background jobs, snapshots, suspend or resume.
- The dashboard lists a connected computer under Sandboxes, Instances. Its detail panel shows the connection state, whether it is a terminal session or a registered computer, the stages and agents it serves, host, size, what it serves, connect, last seen and disconnect times, and the commands to run on that computer. The size is the CPU count, memory and home disk the daemon reports when it connects; a daemon from an older CLI reports none, and the size shows `?` until you update and restart it. It has no image, trace or lifecycle controls.

## Troubleshooting

| You see                                                                                                                                                    | It means                                                                       | Do                                                                                                                                                                                                                                                         |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sandbox is registered to a computer, only its key connects`, or `my-mac is registered with broods machine setup, so only its background service connects` | The name was registered with `setup`, and a login tried to connect it.         | On that computer, `broods machine status`; `broods machine start` if it is stopped. To serve something new, such as `--computer`, run `broods machine setup my-mac` again with every option you want: it resets the ones you leave out, except `--agents`. |
| `Already connected from another daemon (host)`                                                                                                             | Another terminal session holds the record.                                     | Stop it there, or pass `--force`.                                                                                                                                                                                                                          |
| `No machine sandbox with that name in this account`                                                                                                        | No `machine` record has that name in this stage, or your role cannot write it. | Check the name in `broods/index.ts` and deploy the stage.                                                                                                                                                                                                  |
| A tool call fails with `does not allow this agent`                                                                                                         | The registered computer's list does not have the agent.                        | `broods machine agents add <agentId>` on that computer.                                                                                                                                                                                                    |
| `broods machine status` says `stopped` or `paused`                                                                                                         | The service was stopped, or paused from the menu bar.                          | `broods machine start`.                                                                                                                                                                                                                                    |
