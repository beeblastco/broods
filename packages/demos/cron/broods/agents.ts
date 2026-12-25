import { defineAgent, defineCron, env } from "broods";

export const cron = defineAgent({
  name: "cron-agent",
  provider: {
    google: { apiKey: env("GOOGLE_API_KEY") },
  },
  model: {
    provider: "google",
    modelId: "gemma-4-31b-it",
  },
  agent: {
    system: "You are a concise scheduled maintenance assistant.",
  },
  publicAccess: true,
});

export const dailyCron = defineCron({
  name: "daily-cron",
  agent: cron,
  input: "Say hello and the current time.",
  scheduleExpression: "cron(0 9 * * ? *)",
  timezone: "Europe/Amsterdam",
});
