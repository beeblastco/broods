---
title: "Chat channels for Slack, Telegram, Discord & more"
description: Connect TypeScript AI agents to 15 channels including Slack, Telegram, Discord, GitHub, Linear, Notion, WhatsApp, Teams, Gmail and Twilio SMS.
sidebar_label: Channels
---

# Channels

A channel puts your agent in Slack, Telegram, Discord, GitHub, Linear, Notion, Pancake, Zalo, WhatsApp, Microsoft Teams, Google Chat, Gmail, Twilio SMS, Messenger or Instagram. Messages that arrive there become agent turns, and the answer goes back to the same place.

- A connection is one app install and holds its credentials, such as a Slack bot token.
- A channel names one room the connection answers in, such as `#product-eng`.
- A [channel record](channel-records.md) is what a channel becomes after deploy. It can also route that room to a different agent and add rules for it.

## Minimal example

```ts title="broods/index.ts"
import {
  defineAgent,
  defineSlackChannel,
  defineSlackConnection,
  env,
} from "broods";

export const slack = defineSlackConnection({
  botToken: env("SLACK_BOT_TOKEN"),
  signingSecret: env("SLACK_SIGNING_SECRET"),
});

export const productEng = defineSlackChannel({
  name: "product-eng",
  connection: slack,
  channelId: "C042PRODENG",
});

export const support = defineAgent({
  name: "support",
  // model, provider, ...
  connections: [slack],
});
```

The agent lists the connection. The channel points at the connection. Nothing points back at a channel, so a channel can name its own connection's agent without a circular reference.

Run `broods dev` or `broods deploy`. The CLI syncs the referenced secrets, generates `api.channels`, and prints the webhook URL to register with the provider.

An agent can hold several connections of different providers. One connection belongs to one agent.

## Supported channels

| Provider                  | Reaches                                | Required connection fields                                                                   | Commands |
| ------------------------- | -------------------------------------- | -------------------------------------------------------------------------------------------- | -------- |
| [Telegram](telegram.md)   | private chats, groups, forum topics    | `botToken`, `webhookSecret`                                                                  | yes      |
| [Slack](slack.md)         | channels, private groups, DMs          | `botToken`, `signingSecret`                                                                  | yes      |
| [Discord](discord.md)     | guild channels and threads             | `botToken`, `publicKey`                                                                      | yes      |
| [GitHub](github.md)       | issues, pull requests, comment threads | `webhookSecret`, `appId`, `privateKey`                                                       | no       |
| [Linear](linear.md)       | issue comments that mention the agent  | `apiKey`, `webhookSecret`, `userName`                                                        | no       |
| [Notion](notion.md)       | page comments that address the agent   | `token`, `verificationToken`                                                                 | no       |
| [Pancake](pancake.md)     | Pancake inbox messages and comments    | `pageId`, `pageAccessToken`, `webhookSecret`                                                 | no       |
| [Zalo](zalo.md)           | private chats and groups               | `botToken`, `webhookSecret`                                                                  | yes      |
| [WhatsApp](whatsapp.md)   | customer chats with a business number  | `accessToken`, `appSecret`, `phoneNumberId`, `verifyToken`                                   | yes      |
| [Teams](teams.md)         | personal chats, group chats, channels  | `appId`, `appPassword`, `appTenantId`                                                        | yes      |
| [Google Chat](gchat.md)   | direct messages, @-mentions in spaces  | `credentials`, `googleChatProjectNumber` or `endpointUrl`                                    | yes      |
| [Gmail](gmail.md)         | new mail in one inbox                  | `mailbox`, OAuth grant, `topicName`, `subscription`, `serviceAccountEmail`, `allowedUserIds` | no       |
| [Twilio SMS](twilio.md)   | SMS and MMS to a Twilio number         | `accountSid`, `authToken`                                                                    | yes      |
| [Instagram](instagram.md) | professional account DMs               | `accessToken`, `accountId`, `appSecret`, `verifyToken`                                       | yes      |
| [Messenger](messenger.md) | Facebook Page DMs                      | `appSecret`, `pageAccessToken`, `verifyToken`                                                | yes      |

Store every secret with `broods env set NAME` and reference it with `env("NAME")`. Never inline a token.

## Webhook URL

There is one webhook URL per account and provider. It never names an agent. The account's agent whose credentials verify the request receives it.

| Stage       | URL                                                                    |
| ----------- | ---------------------------------------------------------------------- |
| Production  | `{BROODS_BASE_URL}/v1/webhooks/{accountId}/{channel}`                  |
| Other stage | `{BROODS_BASE_URL}/v1/webhooks/{accountId}/dev/{endpointId}/{channel}` |

`broods dev` and `broods deploy` print the right one for the stage:

```text
Channel telegram (telegram): https://gateway.broods.app/v1/webhooks/acct_.../telegram
```

The stage URL reaches only the stage it names. Use it when two stages share one bot, otherwise both stages compete for the same traffic. Providers that store one webhook per bot, such as Telegram, Zalo, WhatsApp, Teams and Google Chat, move all traffic to whichever URL you registered last. Twilio stores one per phone number or messaging service, so the URL you set last on each number wins for that number.

## Where the agent listens

A connection answers in the rooms declared as channels against it and nowhere else. Messages from an undeclared room are dropped silently.

| Setting on the connection   | Effect                                                               |
| --------------------------- | -------------------------------------------------------------------- |
| a `define*Channel` per room | answers in those rooms, with that room's rules                       |
| `allowedChannelIds: ["id"]` | adds rooms with no rules of their own                                |
| `allowedChannelIds: ["*"]`  | answers in every room the app can see                                |
| `allowedUserIds: ["id"]`    | only these senders trigger the agent. Omitted or `["*"]` is everyone |

A connection that declares no channel and no `allowedChannelIds` fails `broods dev`, so it cannot go quiet in production. Direct-message bots cannot know chat ids in advance, so they set `allowedChannelIds: ["*"]` and gate people with `allowedUserIds`.

## Chat commands

Telegram, Slack, Discord, Zalo, WhatsApp, Teams, Google Chat, Twilio, Messenger and Instagram route these commands to Broods instead of the agent. GitHub, Linear, Notion and Pancake pass slash text to the agent as normal input.

| Command                                   | Effect                                                                               |
| ----------------------------------------- | ------------------------------------------------------------------------------------ |
| `/new`, `/clear`                          | clear the conversation. Refused while a turn or queued message is active             |
| `/compact [instructions]`                 | summarize the history after the running turn, whatever `session.autoCompaction` says |
| `/help`                                   | list commands                                                                        |
| `/steer <text>`                           | join the running turn at its next step. Starts a turn when idle                      |
| `/queue <text>`                           | run the text as its own turn after the current one                                   |
| `/queue steer\|followup\|collect\|reject` | set the default mode for this conversation                                           |
| `/stop`, `/cancel`                        | stop the running turn after its current step                                         |

An ordinary message sent while the agent is busy steers the running turn. See [Conversations](../guides/conversations.md).

`/compact` sent as the caption of a photo or file does not compact: the file and its caption go to the agent as a message.

## When the deployment is full

When every worker slot is busy and the run queue behind them is full, a new message is turned away before it is counted against the plan or recorded. Where the provider sends a delivery again after a server error, Broods answers `503` with `Retry-After`, and the message is admitted on the first retry that finds room; a retry that arrives while the queue is still full gets another `503`. Everywhere else the chat is told the agent is busy, so the sender can try again.

| Provider                                                                                             | A message the full queue turns away           |
| ---------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| Telegram, Slack messages, WhatsApp, Messenger, Instagram, Linear                                     | `503`, the provider sends it again            |
| Discord, Slack slash commands and buttons, GitHub, Notion, Pancake, Zalo, Teams, Google Chat, Twilio | acked, and the chat is told the agent is busy |

An account out of budget hears its plan refusal instead, full queue or not.

## Channel tools

On a channel turn the agent gets these tools automatically. Do not add them to `config.tools`. Hide any of them per room with `denyTools` on a [channel record](channel-records.md). A [scheduled job](../guides/scheduling.md) that has no `conversationKey` also gets `send-message`; refuse it there with a [policy](../guides/policies.md).

| Tool             | Use                                                         |
| ---------------- | ----------------------------------------------------------- |
| `send-update`    | post a progress note before the turn ends. Always available |
| `send-message`   | message a chat that has messaged the agent, as a follow-up  |
| `send-images`    | send pictures from workspace `file_paths` or from `urls`    |
| `send-files`     | send workspace documents such as PDFs and spreadsheets      |
| `send-sticker`   | send a sticker                                              |
| `send-reactions` | react to a message                                          |

Tools other than `send-update` appear only where the provider supports them. The final reply is still delivered when the turn ends.

`send-files` and the `file_paths` argument of `send-images` need an attached workspace. A file leaves as a durable `/v1/media/{ticket}` link, and a file in a bare sandbox has no such link. An agent with sandboxes but no workspaces gets no `send-files`, and its `send-images` takes `urls` only.

| Channel     | Pictures                          | Documents                         | Batching                |
| ----------- | --------------------------------- | --------------------------------- | ----------------------- |
| Telegram    | provider fetches URL              | provider fetches URL              | albums of 2 to 10       |
| Slack       | image blocks                      | uploaded                          | one message, one upload |
| Discord     | uploaded                          | uploaded                          | one multipart message   |
| Pancake     | uploaded                          | uploaded                          | one per message         |
| Zalo        | provider fetches URL              | sent as links                     | one per message         |
| WhatsApp    | uploaded or linked                | uploaded or linked                | one per message         |
| Teams       | links in text                     | links in text                     | text only               |
| Google Chat | links in text                     | links in text                     | text only               |
| Twilio      | provider fetches URL              | sent as links                     | one per message         |
| Instagram   | uploaded, or provider fetches URL | uploaded, or provider fetches URL | one per message         |
| Messenger   | sent as links                     | sent as links                     | text only               |
| GitHub      | links in text                     | links in text                     | text only               |
| Linear      | links in text                     | links in text                     | text only               |
| Notion      | links in text                     | links in text                     | text only               |
| Notion      | links in text                     | links in text                     | text only               |

Where a provider has no document endpoint, `send-files` posts the links as text and tells the model so. If a provider rejects pictures, `send-images` falls back to sending them as documents or links. A caption rides the first message only.

## Inbound attachments

Media sent to the agent is read while the turn runs.

| Channel     | What arrives                                                               |
| ----------- | -------------------------------------------------------------------------- |
| Telegram    | photos, video, audio, voice notes, documents, video notes, static stickers |
| Slack       | every file on a message, including voice clips                             |
| Discord     | uploads, voice messages, stickers                                          |
| Pancake     | photos and videos                                                          |
| Zalo        | photos, stickers, voice notes                                              |
| WhatsApp    | pictures, documents, audio, voice notes, video, stickers                   |
| Teams       | files and pictures                                                         |
| Google Chat | attachments                                                                |
| Instagram   | pictures, video, audio, files, story replies and mentions                  |
| Messenger   | pictures, video, audio, files                                              |
| Twilio      | MMS pictures, audio and video                                              |
| GitHub      | none. A pasted image stays a markdown URL in the text                      |
| Linear      | none. A pasted image stays a markdown URL in the text                      |
| Notion      | files attached to the comment                                              |
| Notion      | files attached to the comment                                              |

The limits are 6 MB per picture, 25 MB for anything else, and 10 attachments per message. The media type comes from the bytes, not the provider's label. An attachment that cannot be read becomes a line of text saying so, and the rest of the message still arrives.

Pictures reach the model as pictures. A PDF, voice note or video goes over natively only when the model provider accepts that type. Otherwise the agent gets it as a workspace file to open with `read` or `bash`. Each message with attachments also carries a short note listing what arrived and where it was stored.

With a workspace attached, each file is saved under `media/` in the default workspace. Without one, nothing is stored. The bytes reach the model on that turn, and later turns re-read the file through the provider, so the provider's retention decides how long it works. A Telegram file id lasts indefinitely, a Discord link expires within a day. Attach a workspace when media must outlive the provider, or when the agent must open files rather than look at them.

### Voice transcription

Audio the model cannot hear is transcribed on the way in. An agent whose chat provider ships speech-to-text needs no configuration. Any other agent names one in `transcription`, with that provider's key in `provider`:

```ts
export const support = defineAgent({
  name: "support",
  provider: {
    anthropic: { apiKey: env("ANTHROPIC_API_KEY") },
    openai: { apiKey: env("OPENAI_API_KEY") },
  },
  model: { provider: "anthropic", modelId: "claude-haiku-5-5" },
  transcription: { provider: "openai" },
});
```

| Provider       | Default model                                     |
| -------------- | ------------------------------------------------- |
| OpenAI         | `whisper-1`                                       |
| Groq           | `whisper-large-v3-turbo`                          |
| Mistral        | `voxtral-mini-latest`                             |
| Fish Audio     | `transcribe-1`                                    |
| Google, Vertex | none. The recording is sent to the model directly |

`transcription.provider` defaults to the chat provider, and `transcription.modelId` to the model in the table. The defaults accept ogg/opus, which Telegram, Discord and Zalo voice notes use. Cheaper models such as `gpt-4o-mini-transcribe` refuse ogg.

Fish Audio (`fishaudio`) only transcribes, so it is valid in `provider` and `transcription.provider` but not in `model.provider`.

A failed transcription never drops the message. The note names the cause, such as a busy provider, a refused format, a missing key for the transcription provider, or a provider with no speech-to-text.

## Shared behavior

- Typing and reactions. An accepted message triggers a typing indicator and a reaction where the provider supports them. Telegram and Slack reactions are configurable with `reactionEmoji`. GitHub and Linear react with eyes. Zalo, Teams, Messenger and Instagram show typing only. WhatsApp shows typing and reacts only when the agent calls `send-reactions`. Pancake, Notion, Google Chat and Twilio do neither.
- Edits. Editing a message never starts a run, on any channel. Send a new message to correct the agent.
- Tool approval. Tools with `needsApproval` are denied on channel turns with `Tool approval is only supported through the direct API.` The model gets two more passes to answer without them; a third denial ends the turn with a message saying so. Keep approval-gated tools off channel agents.
- Errors. If a turn fails, the room receives a short `⚠️` line with the error simplified, for example a quota or timeout message.
- Deferred replies. When a turn finishes later, such as a background sandbox job, the result is pushed back into the same chat.
- Trace links. Replies omit the dashboard trace link. Set `trace: "enabled"` on the connection to include it. Tracing itself is unaffected.
- Credentials. A run only sees its own channel's credentials.

Runnable examples live in the [`packages/demos`](https://github.com/beeblastco/broods/tree/dev/packages/demos) folder, under `channel-*` and [`multi-channel`](https://github.com/beeblastco/broods/tree/dev/packages/demos/multi-channel). For how a webhook turns into a run inside the platform, see [Channels internals](../internals/channels.md).
