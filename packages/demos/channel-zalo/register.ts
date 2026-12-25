import { BroodsClient } from "broods";
import { api } from "./broods/_generated/api";

const botToken = process.env.ZALO_BOT_TOKEN;
const webhookSecret = process.env.ZALO_WEBHOOK_SECRET;
if (!botToken || !webhookSecret)
  throw new Error("ZALO_BOT_TOKEN and ZALO_WEBHOOK_SECRET are required");
const url = new BroodsClient().channelWebhookUrl(api.channels.zalo);
const response = await fetch(
  `https://bot-api.zaloplatforms.com/bot${botToken}/setWebhook`,
  {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: url, secret_token: webhookSecret }),
  },
);
const body = await response.text();
// A refused call can come back as HTTP 200 with `ok: false`.
if (!response.ok || !(JSON.parse(body) as { ok: boolean }).ok)
  throw new Error(`Zalo setWebhook failed: ${response.status} ${body}`);
console.log(`Registered Zalo webhook: ${url}`);
