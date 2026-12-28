---
title: Slack AI agent bot setup in TypeScript
description: Connect a TypeScript AI agent to Slack channels, private groups and DMs with defineSlackConnection, webhooks, mention rules and media replies.
sidebar_label: Slack
---

# Slack

A Slack app puts your agent in channels, private groups and DMs.

## Setup

1. Create a Slack app at [api.slack.com/apps](https://api.slack.com/apps). Under OAuth & Permissions, add these bot token scopes:
   - `app_mentions:read`, `channels:history`, `groups:history`, `im:history`, `mpim:history` to receive messages
   - `chat:write` and `reactions:write` to answer and to mark accepted messages
   - `files:read` and `files:write` to read and send files
   - `commands` for slash commands

   Install the app to your workspace and copy the Bot User OAuth Token and the Signing Secret. After you change a scope, install it again.

2. Store both:

   ```bash
   broods env set SLACK_BOT_TOKEN
   broods env set SLACK_SIGNING_SECRET
   ```

3. Define the connection and the channels it answers in:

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

   export const myAgent = defineAgent({
     name: "my-agent",
     connections: [slack],
   });
   ```

4. Run `broods dev` or `broods deploy` and copy the printed webhook URL.
5. In the Slack app settings, point Event Subscriptions, Interactivity and the slash commands `/new`, `/clear`, `/compact` and `/help` at that URL. Interactivity carries `ask_questions` button clicks. Subscribe the bot to these events:
   - `app_mention`
   - `message.channels`
   - `message.groups`
   - `message.im`
   - `message.mpim`
6. For direct messages, open App Home in the Slack app settings, turn on the Messages Tab, and allow users to send slash commands and messages from it.

The agent answers in the declared channels only. Set `allowedChannelIds: ["*"]` on the connection to answer in every room the app can see.

## Configuration

| Field               | Required | Description                                                            |
| ------------------- | -------- | ---------------------------------------------------------------------- |
| `botToken`          | yes      | Bot User OAuth Token                                                   |
| `signingSecret`     | yes      | secret Broods verifies Slack requests against                          |
| `reactionEmoji`     | no       | emoji name added to accepted messages. Default `eyes`                  |
| `apiUrl`            | no       | Web API base URL, for GovSlack or a test proxy. Must be public `https` |
| `allowedChannelIds` | no       | extra channel ids, or `["*"]` for every room                           |
| `allowedUserIds`    | no       | Slack user ids allowed to trigger the agent. Everyone when omitted     |
| `trace`             | no       | `"enabled"` adds the dashboard trace link to replies                   |
| `partition`         | no       | workspace folder split. See [Workspaces](../guides/workspaces.md)      |

`apiUrl` is checked when saved, because the bot token is sent to it.

## When the agent answers

Only `app_mention` runs the agent in a channel. Other messages are kept as context for the next mention.

Channel and group messages get a threaded reply. DMs and App Home messages share one conversation per channel. On a [channel record](channel-records.md), `replyIn: "source"` answers in place instead of opening a thread.

## Replies and media

- Replies stream live when the event has thread and user context. Otherwise the agent sends the final reply in pieces of at most 12,000 characters, Slack's limit.
- Event replies stay in the current thread. Slash command replies use the command's response URL.
- The agent can send image blocks, uploaded files, and custom emoji or URL stickers.
- `ask_questions` renders as numbered text with one button per option. Click a button, or reply with an option number, its label, or your own answer.

See [Channels](index.md) for commands, channel tools and attachment limits.
