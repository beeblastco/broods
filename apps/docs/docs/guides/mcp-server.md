---
title: Expose Broods AI agents as MCP server tools
description: Connect Claude Code and other MCP clients to your deployed Broods agents over HTTP at /mcp with OAuth sign-in, API keys and MCP task support.
sidebar_label: Agents as MCP tools
---

# Agents as MCP tools

Broods serves your agents on an MCP server at `/mcp`. A client such as Claude Code lists them, asks one, and gets its answer back.

```sh
claude mcp add --transport http broods https://gateway.broods.app/mcp
```

The client opens a browser to sign in with your Broods login, the same one as the dashboard. Owners and admins act as the organization's account. If you administer one organization, it is that one; with several, name one in the URL, `https://gateway.broods.app/mcp?org=<slug>`. Any other member picks the organization at sign-in (or names it in the URL) and acts as their role, judged on each request like a scoped key: core runs agents only for a role pinned to one stage, so a member's org-wide role starts none yet; switching organizations in the dashboard never changes what a connected client acts as. A client without OAuth, or a script, sends a key instead:

```sh
claude mcp add --transport http broods https://gateway.broods.app/mcp \
  --header "Authorization: Bearer $BROODS_ACCOUNT_KEY"
```

The tools are the same for every account, however many agents it has:

| Tool           | Input                                        | Answer                                                                                            |
| -------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `list_agents`  | `project`, `stage`, both optional filters    | Each agent's name, description, project, stage and id                                             |
| `ask_agent`    | `agent`, `prompt`, optional `conversationId` | The agent's answer                                                                                |
| `get_run`      | `runId`                                      | A run's answer, its open question, or that it still works; no wait. For a client without tasks    |
| `stop_run`     | `runId`                                      | Stops the run at its next model step, or says why nothing was stopped. For a client without tasks |
| `continue_run` | `runId`, optional `answers`                  | Waits for the rest of a run, or answers its question. For a client without tasks                  |

`agent` is a name or an id from `list_agents`. A name that two agents share, such as the same agent in two stages, is refused with each one's id, project and stage, so pass the id. The calling model picks an agent by its description, so write one for each agent. An agent made through the account API, or one that runs in several stages, lists with no project or stage, and a `project` or `stage` filter leaves it out.

```json
{
  "agent": "support",
  "prompt": "Summarize yesterday's support tickets.",
  "conversationId": "optional, from an earlier answer, to continue it"
}
```

Every answer ends with its `conversationId`. Leave the field out to start fresh.

## How a call answers

A client with the `io.modelcontextprotocol/tasks` extension gets a task and polls it, as below. The task id is the run id, so the same run is also readable at `GET /v1/runs/{runId}`.

Any other client gets the answer directly, waiting up to 50 seconds. If the run needs longer, or the agent asks a question, the result says so and `continue_run` takes the `runId`, plus `answers` when there is a question.

Whether a tool call asks first is the agent's own config, the same as on every other surface: a sandbox with `permissionMode: "bypass"` runs everything without asking, and otherwise only the calls its mode or a tool's `needsApproval` gates wait. When one waits, a person approves it. A client without tasks is told what is waiting and cannot approve it itself.

## Which agents are listed

| Credential                                                        | Agents                                                              |
| ----------------------------------------------------------------- | ------------------------------------------------------------------- |
| Account key (`bask_...`)                                          | Every agent in the account                                          |
| OAuth sign-in                                                     | Every agent in your organization's account (`?org=` picks one)      |
| Member's stage ticket (`bdts_...`)                                | Every agent of that stage                                           |
| Runtime key (`bsk_...`)                                           | Public agents of its stage, with a user token where one is required |
| Scoped key or role session pinned to one stage, with `runs:write` | Every agent of that stage                                           |
| Run token, or any other scoped key or role session                | None                                                                |

The rules are the ones `POST /v1/runs` applies: an agent you can list is a run you can start, and plan limits count each `ask_agent` call as a run.

For a client with no person and no browser (CI, a server, a cloud session), run `broods keys create --expires 30d` in the project. It prints a scoped key pinned to the current stage with Runs set to Read and write, which expires after at most a year. The dashboard's API keys page makes the same key. Its runs and conversations live under the key's own namespace: it reads, answers and cancels only the tasks it started, and no other caller reads its tasks. Role sessions of one role share that role's namespace.

## Task states

These apply to clients with the tasks extension.

| Run status                             | Task                                                               |
| -------------------------------------- | ------------------------------------------------------------------ |
| `accepted`, `queued`, `processing`     | `working`                                                          |
| `awaiting_input`                       | `input_required`, one form per open question, options as a list    |
| `awaiting_approval`                    | `input_required`, one form with an "Allow?" checkbox per tool call |
| `completed`                            | `completed`, the agent's final text as the tool result             |
| `failed`, `expired`                    | `completed` with `isError: true` and the error as text             |
| Stopped with `tasks/cancel` or `/stop` | `cancelled`                                                        |

Answer a form with `tasks/update`. A question answered with `decline` or `cancel` reaches the agent as "The user declined to answer." An approval is allowed only when its checkbox is accepted as true; anything else, including declining the form, denies it.

## Gotchas

- `tasks/get`, `tasks/update` and `tasks/cancel` need the tasks extension on each request. Without it they answer `-32021`.
- The server speaks MCP revision 2026-07-28 only. A 2025-era client that opens with `initialize` gets `-32022`.
- `tasks/cancel` stops the run at its next model step. A task waiting on a form, or queued behind another run in the same conversation, has no live run, so it stays where it is and the other run keeps going.

How the translation works: [Tools and MCP internals](../internals/tools-and-mcp.md#mcp-tasks-server).
