# Zalo channel

1. Set `AI_API_KEY`, `AI_BASE_URL`, `ZALO_BOT_TOKEN` and `ZALO_WEBHOOK_SECRET` (8 to 256 characters you choose) in `.env.local`.
1. Run `bun install` and `bun run dev`.
1. Run `bun run register` to register the generated webhook URL with Zalo.

Optional: `ZALO_ALLOWED_USER_IDS`, comma-separated Zalo user IDs allowed to trigger the agent.
