---
title: AI agent observability, logs and traces
description: Inspect live logs and step-by-step traces for every Broods agent run in the dashboard or CLI, redact sensitive tool payloads and manage retention.
sidebar_label: Logs and traces
---

# Observability

Every run produces logs and a trace. You read them in the dashboard or the terminal.

## In the dashboard

| Tab        | Shows                                                                                                                                    |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Monitoring | Log lines for the stage, live and history, filterable by level                                                                           |
| Tracing    | Every run as a trace, with the full system prompt, tools offered, model input, reasoning, response, each tool call with input and output |
| Instances  | Sandbox instances, their activity, a terminal, and a Logs tab with the guest's own output for `lambda` sandboxes                         |
| Settings   | Audit log of config changes, webhooks                                                                                                    |

Monitoring and Tracing show an agent picker beside the search. It writes an `agent:` token into the search, which you can also type with the agent's name or id, and the link keeps it. In Tracing the picked agent's history is loaded on its own, so a busy agent does not push a quiet one's older runs out of the list. The list then holds that agent's runs only: a subagent run by another agent is not listed under its request. Monitoring filters the lines already loaded.

Each run carries a label for what started it, `task` for a request, `cron` for a scheduled run, `subtask` for a subagent. A run's rows read as lines: each model step, then its reasoning, its tool calls with their first argument, and its answer, each opening inline on its text. Each model step is split into time to first token, streaming, and tool wait, so a slow tool never looks like slow generation. A failed `task` or `cron` run has a Continue button. See [Conversations](conversations.md).

A subagent is its own run. It lists under the request that started it, at any depth, behind the avatar stack at the end of the request's row, and the request's trace shows it as one line that opens it. The run's header then carries the chain back to the request.

To hand a run to your own coding agent, such as Claude Code, open it in Tracing and click **Copy prompt for agent**. The prompt carries the dashboard, project, stage, agent, task id, trace id (plus the trace ids of the task's other runs), conversation and the run's error quoted as data, and tells the agent to read the run with `broods trace <trace-id> --json` under its own `broods login`, find the root cause, and fix or audit the agent. Besides the ids it holds only the run's own error, which Broods redacts before recording it, never prompts, tool data or keys. The short trace id beside it copies the full id.

The system prompt shown on a trace is the whole assembled prompt, meaning your `agent.system` plus memory, workspace, skills, subagent and scheduler blocks, and any steering. Large payloads are truncated, but the recorded size is always real.

Members and admins can both read logs and traces. See [Security](security.md).

The search, range and selected run are in the page URL, so a link opens the same view.

Both tabs start with the last hour. Choose a longer range when needed; older pages load by themselves as you scroll to the end of the list, skipping empty hours. Search filters the loaded rows; scroll to the end to search further back. New rows join the top of the list by themselves. When you scrolled down or have a row open, the row you read stays where it is and the new ones are above it. In a list too short to scroll, an open row still moves down as new ones arrive. A list that got too long drops its oldest rows. They come back as you scroll to the end, or the end says to choose a time range to see them. A failed older page keeps the rows already loaded and shows **Retry**.

## In the terminal

```bash
broods stream                    # live warnings and errors
broods logs --limit 100          # recent history, then live
broods logs --level info         # INFO and above
broods logs --all                # every level. DEBUG only appears in history.
broods logs --json               # one JSON object per line
broods logs --sandbox all        # what background jobs print, in every sandbox
broods logs --sandbox <uuid>     # one lambda sandbox's guest output
broods trace <trace-id> --json   # one run's every span, then exit
```

`broods dev` also tails warnings and errors while it watches. These commands need `broods login`. They trade your login for a 15-minute stage ticket and renew it on reconnect. The runtime key in `BROODS_API_KEY` cannot open logs, because logs contain every end user's messages and tool data.

## What gets logged

- Log lines carry `account_id`, `project`, `stage`, `agent_id`, `conversation_key` and `trace_id`, so a line links to its trace.
- Broods redacts secrets before anything is written, by field name and by matching the run's known secret values.
- `console.*` in a [code hook](hooks.md) appears tagged `source: "user-code"`.
- Tool output from a sandbox is recorded on the tool's trace span, up to 32,000 characters. It does not appear as log lines.
- What a [background job](sandboxes/persistent.md) prints in a `sandbox`, `lambda` or `daytona` sandbox appears in the Sandbox page's Logs tab and in `broods logs --sandbox all` while the job runs, each line with its sandbox, job and trace. The run's known secret values are removed first. Broods keeps the first 5 MB of each job and leaves out a line over 128 KB. Once a run uses a [sensitive tool](#sensitive-tools), its jobs send no more output.
- For `lambda` sandboxes, what else the guest prints, such as its own startup, ships to the Instances Logs tab within a few seconds. Treat it as untrusted. A program that prints an injected secret prints it there.
- Prompts, tool inputs and outputs are not written to plain logs. They live on traces.

## Sensitive tools

Mark an MCP server `sensitive` when its tools return data most of your team should not read in traces, such as bank balances, payments or user records:

```ts
export const bank = defineMcp({
  name: "bank",
  url: "https://bank-mcp.example.com/mcp",
  sensitive: true, // or ["get_balance", "list_transactions"] for some tools only
});
```

Once a run calls one of those tools, everything the run records from then on is hidden: step and tool names, timings, token counts and status stay readable. Every input and output, the model's reasoning and response, the system prompt and the final reply are replaced by `hmac-sha256:` and a hash of the content. The hash is keyed per account, so a short value such as a balance cannot be guessed from it, but the same content in the same account always gives the same hash, so you can still tell whether two calls saw the same thing.

Beside each hash the trace keeps an encrypted copy, which only Broods core can open. People allowed **See sensitive trace content** can reveal it, like CloudWatch's `logs:Unmask`:

- Owners and admins always can. A custom role can grant it, for the whole organization, one project or one stage (Settings → Organization → Roles).
- In the dashboard's Tracing tab, opening a run or a step shows its text, like any other run. A run the tab selects by itself, without a trace link, waits for a click. The browser asks core for the text only then. Without the permission the section stays hidden and says **Permission required**. In streamer mode (Settings → Account) nothing opens by itself: hover over a hidden field or focus it to see **Click to reveal**. Turning it off shows what is open then.
- `broods trace <trace-id> --json --reveal` prints the text in place of each hash. The `read-trace` tool of `broods mcp` takes `reveal: true`. Both go through the same check.
- A text that was empty, such as the answer of a step that only called a tool, shows as empty without a reveal.
- Every reveal by a signed-in person, and every refused one, writes a row to the audit log (`trace.revealed`, `trace.reveal_refused`): who, which trace and step, which project and stage. Each reveal request creates one row: usually one per run or step you open in the dashboard, and more for a step that adds content while you watch it or fields you reveal one by one. Only a person signed in to the dashboard or `broods login` can reveal: a runtime key, role token or agent token is refused without a row.
- Traces are kept 90 days, so content stays revealable that long. Trace storage cuts a long value short (Tempo keeps 2048 bytes of each by default), and a cut value opens up to the cut and ends in `...[truncated]`. A value cut short before your Broods version sealed text in chunks, or sealed before the stage ticket secret was rotated, no longer opens.

Use `sensitive: "hash-only"` for a server whose content nobody should ever read back, not even owners. Its runs keep only the hash, as every sensitive run did before reveal existed. Once a run calls a hash-only tool, the rest of its conversation is hash-only too, even when it later calls a revealable one.

- What the run recorded before its first sensitive call keeps its content. It never held the sensitive data.
- The conversation is marked too, because later runs replay its history to the model. Every later run in that conversation, and every subagent it starts, records metadata only from its first step. Start a new conversation to see content again.
- A run held for approval of a sensitive tool counts as having called it.
- A subagent that calls one marks the run it answers to, even when its answer arrives after that run ended.
- A listed tool name the server does not offer, such as a typo, hides every tool of that server and logs a warning.
- The decision log of a [policy](policies.md) leaves out the input of that tool, and of every tool after it in the run.
- An error is recorded as its type and a hash of its message, such as `resource_missing: hmac-sha256:...`, with an encrypted copy of the message that is revealed with its step. A failed model attempt that was retried is hidden the same way. The type comes from the error's own `code`, `type` or `name` (letters, digits, `_`, `.` and `-`, at most 64 characters), else `error`. The model still gets the full error text, so it can recover.
- Marking a server applies from the next call. A conversation that called it before it was marked keeps tracing its history until it records a sensitive call.
- The conversation itself still holds the data, since the model needs it: the run's answer, its stream and the stored history are unchanged, and so are [webhooks](webhooks.md) and [hooks](hooks.md) you send events to.

## Retention

The dashboard reads history one page at a time within the selected range and receives live updates separately. Traces are kept 90 days. The default search covers seven days. Open older traces by ID, including from Usage and Resources. Extending retention cannot restore traces that already expired. Usage totals and cost outlive their traces.

For your own pipeline, send [webhooks](webhooks.md) to a service you run. [Observability internals](../internals/observability.md) explains how the pipeline works inside.
