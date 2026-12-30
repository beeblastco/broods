---
title: AI agent memory and conversation sessions
description: Persist agent facts across conversations with workspace markdown memory files, share memory between agents and control per-conversation session history.
sidebar_label: Memory and sessions
---

# Memory and sessions

An agent remembers in two places. The session is the conversation history for one conversation. Memory is facts the agent saves to a workspace, which carry across conversations and across every agent that shares the workspace.

## Memory

Memory needs a [workspace](workspaces.md). The agent saves one markdown file per fact under `memory/`, and `memory/MEMORY.md` indexes them with one line each. The whole index is loaded into the system prompt, and the agent reads a linked file before relying on it. The agent is told the index rides every turn, so it keeps the index short by merging or deleting entries.

A conversation keeps the index it loaded while the model's prompt cache is still warm: until 5 minutes pass with no model call, the history is compacted, or an hour has passed since the load. Core keeps at most 512 of these at a time, so a busy deployment can reload sooner. A memory saved or deleted in the meantime shows up after that, so a save never forces the whole conversation to be cached again. A new conversation always loads the current index; `/new` and `/clear` keep the conversation, so they keep its index until one of those points. An index over 64 KB is read fresh on every turn.

With a sandbox behind the workspace, the agent gets a `memory_save` tool that writes an entry like this:

```markdown title="memory/owner-prefers-short-replies.md"
---
name: owner-prefers-short-replies
description: "The workspace owner prefers short, chat-like replies"
metadata:
  node_type: memory
  type: feedback
  originSessionId: slack:T0A6U9DLZV2:C0BGCKWF3PZ
  modified: 2026-12-26T09:14:03.512Z
---

Keep replies to a few sentences unless asked for detail.
```

Saving again under the same title replaces that memory. `memory_delete` removes one that no longer holds: it deletes the file and its index line together. It does not return the deleted text, since a policy may allow writing a memory but not reading it. The Broods-managed bucket keeps earlier versions of each file for 30 days, so an operator can restore one in that time; a bucket you bring keeps whatever versioning you set on it.

`originSessionId` records the conversation the fact came from, so agents that share a workspace across channels can tell where a memory was learned. A `<memory>` block in the prompt gives the agent the current conversation and two rules. The index holds summaries only, and current instructions always outrank memory. Today's date comes from the `<environment>` block every run gets.

A workspace without a sandbox still loads `memory/MEMORY.md` into the prompt, but the agent cannot save or delete.

### Dreaming

Saving in the middle of a chat misses things, and old memories go stale. Turn on dreaming and the agent rereads its new chats every night at 03:00 UTC and corrects its memory: it fixes what the chats show to be wrong, merges notes that say the same thing, and adds lasting facts it missed.

```ts
export const support = defineAgent({
  name: "support",
  workspaces: [notes],
  sandboxes: [runner],
  dreaming: true,
});
```

The same switch is on the agent's Details tab in the dashboard. Nobody has to approve anything. Under the switch, a two-week strip shows each night: one block per memory it changed, and what the night was about. **Open trace** opens that dream in Tracing, a run like any other, with what it changed and what it cost. **Undo** puts the memory back. From a terminal:

```bash
broods dreams start support   # dream now, also with the switch off
broods dreams list support    # what each night read, changed and cost
broods dreams undo support    # take the newest one back
```

What to know:

- It needs a workspace the agent can write memory to: memory on, a sandbox behind it, not on disk. With several such workspaces, it corrects the first.
- A dream reads the chats since the last finished dream, at most the 100 newest and about 150,000 tokens, or 300,000 with the memories it reads along. The first one goes back 14 days. A night with no new chat costs nothing.
- It runs on the agent's own model and your model key, and shows up in Usage.
- With [partitioning](workspaces.md#partitioning), or a signed user token, each folder is corrected only from the chats that use that folder. One person's facts never reach another person's folder. A signed user token gives each conversation its own folder, so a dream does not carry a fact from one of that user's conversations to the next. Agents without partitioning share one memory between everyone who talks to them, dreaming or not. On a public agent, anyone who chats can shape that shared memory, so partition it or turn memory off.
- Messages stored after a [sensitive tool](observability.md#sensitive-tools) returned something are never read, and neither are subagent chats or scheduled jobs that inherit a conversation.
- Turning dreaming on is your approval for these writes, also when the sandbox asks before edits. A policy that denies the write still stops it, and so does `denyTools: ["memory_save"]`. With `denyTools: ["memory_delete"]` it only adds and fixes. A memory file a policy stops one of these chats from reading is never shown to the model. When a policy denies writes or hides a workspace by person, role, channel or trigger, the dream skips the chats under it, because it cannot tell who was asking.
- A memory the agent changes while the dream runs is left alone, and undo leaves alone what changed after the dream. Only the newest dream that changed something can be undone. History is kept for 30 days.

### Turn it off

Memory and the workspace guidance prompt are separate features, both on by default:

```ts
import { defineWorkspace } from "broods";

// No memory_save or memory_delete, no <memory> block, index not loaded. File tools stay.
export const notes = defineWorkspace({
  name: "notes",
  harness: { memory: { enabled: false } },
});

// Keep memory, drop the <workspace> prompt that lists the workspaces and suggests TASKS.md.
export const bare = defineWorkspace({
  name: "bare",
  harness: { workspace: { enabled: false } },
});
```

An agent that sets `harness` in `defineAgent`, such as Claude Code or Codex, never gets the `<workspace>` prompt, because those runtimes bring their own file tools. Memory still works under every harness.

To drop a workspace's tools and memory from one agent, remove it from that agent's `workspaces`. To keep read-only access, attach it with `sandbox: null`.

`TASKS.md` and any other files are plain files the agent manages with the file tools.

## Shared memory

Every agent and conversation that attaches the same workspace reads and writes the same `memory/`. Give agents separate workspaces, or use [partitioning](workspaces.md#partitioning), when their memories should not mix.

## Session history

Each conversation keeps its full history. Before every model call the platform trims what the model sees, without changing what is stored.

```ts
export const myAgent = defineAgent({
  name: "my-agent",
  session: {
    pruning: { enabled: true },
    autoCompaction: { enabled: true, maxContextLength: 500_000 },
  },
});
```

| Setting                                        | Default | What it does                                                                                        |
| ---------------------------------------------- | ------- | --------------------------------------------------------------------------------------------------- |
| `session.pruning.enabled`                      | on      | Drops reasoning and older tool calls with their results from what the model sees                    |
| `session.autoCompaction.enabled`               | on      | Summarizes the history with the agent's own model after a turn whose context grew too long          |
| `session.autoCompaction.maxContextLength`      | 500000  | Upper bound on the last model call's input tokens before compaction                                 |
| `session.autoCompaction.idle.enabled`          | off     | Compacts an idle conversation shortly before its prompt cache expires (4.5m on 5m cache, 55m on 1h) |
| `session.autoCompaction.idle.minContextLength` | 50000   | Minimum last-call input tokens before idle compaction runs                                          |

- On OpenAI and Azure, pruning keeps tool calls in context until compaction. Those providers replay a message by reference to a stored reasoning item, which they refuse without the tool call it produced.
- A tool call with no result, such as an approval nobody answered, is always left out of what the model sees.
- On a model with a context window under 500k tokens, set `maxContextLength` below that window so compaction runs before the provider refuses a turn.
- Auto-compaction runs only after a turn has finished, once the model answered with no tool call left, never between tool steps. It runs before the next queued message, so that message starts from the summary. A turn that stops on a tool approval or a question does not compact.
- Set `session: { autoCompaction: { idle: {} } }` to opt in. Set `idle.enabled` or `autoCompaction.enabled` to `false` to disable it. When enabled, an idle conversation above `minContextLength` compacts in the background just before its prompt cache expires, reusing the cached prefix (tools, system prompt, and messages) so the provider can reuse its cache. If a new message arrives while idle compaction is running, the compaction is cancelled or dropped so the turn never waits or sees a partial summary.
- Anthropic and custom Claude models use the configured five-minute or one-hour cache lifetime. Other providers skip idle compaction. A restart cancels pending timers.
- If a model rejects a turn because its context is too long, the turn fails with that error and Broods compacts the history, so the next message fits.
- A compaction's model calls count toward usage and cost. In the Tracing tab it shows as a Compaction line with the messages it folded and its tokens, under the turn that triggered it, or as a run of its own for `/compact` and idle compaction.
- Compaction stores a summary and folds earlier summaries into the next one. Idle compaction makes one summary request and leaves history intact if it fails. It skips turns where an `agent.started` hook replaces the messages. Manual, size-triggered and overflow compaction read the full history. When the model refuses that much input, the older and newer halves are summarized apart and merged. Only a single message too long for the model on its own is cut, keeping as much of its beginning as the model accepts.
- On Slack, Discord, Telegram, Zalo, WhatsApp, Teams, Google Chat, Twilio, Messenger and Instagram, `/compact [instructions]` compacts on demand, whatever the config says. Sent mid-turn, it waits until the model finishes the turn and stops calling tools. The instructions steer what the summary keeps. `/new` and `/clear` start over.

A [harness adapter](agents.md) manages its own model context, so these settings apply to the default Broods loop.
