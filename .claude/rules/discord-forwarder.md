---
paths:
  - "apps/discord-forwarder/**"
---

# apps/discord-forwarder

Holds the Discord Gateway sockets, because Discord delivers regular messages only over a socket. Without it a Discord agent answers `/new` and ignores every mention. It POSTs each `MESSAGE_CREATE` to the token's channel webhooks with `x-discord-gateway-token: discordForwarderToken(botToken)`, never the raw token.

- One socket per bot token, not per agent, and one process for every config plane (`BROODS_CONFIG_PLANES`). Two sockets on one token mean every message twice and a doubled IDENTIFY rate.
- Past 1000 IDENTIFYs per token per day Discord resets the bot token and emails the owner, so one crash-looping pod can reset every tenant's token. `src/identify-budget.ts` has the reasoning.
- Never retry fatal close codes (`FATAL_CLOSE_CODES`, 4014 means Message Content Intent is off), and never add a timer retry for them. Only a change to that token's own connections may replace its socket.
- After fixing a fatal close, recover the socket by editing that connection or restarting the forwarder; a redeploy with no change writes no projection row and does not.
- The resume host is a credential decision: `resumeGatewayUrl` rebuilds it onto `.discord.gg`, because RESUME carries the bot token. Clamp every number Discord sends (HELLO interval, retry-after), because an unbounded one is a hot loop or a wait that never ends.
- `/healthz` is liveness and `/readyz` waits on the first config snapshot. Never probe liveness on the config plane, or a Convex outage becomes a restart loop.
- It imports `apps/core/src/shared/env.ts` and `discord-wire.ts` by relative path and the Dockerfile copies them by name, so moving or renaming either breaks the image build.
- It forwards Discord's payload without normalizing; it only adds `thread`, which Discord omits. It never opens a thread: where to reply is core's decision.
- It rolls on promote, not on a push to `dev`, because the one release serves prod too. Its own deployment uses `strategy: Recreate` so a rollout never runs two sockets per token.
