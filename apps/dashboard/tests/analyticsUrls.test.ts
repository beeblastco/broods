import { expect, mock, test } from "bun:test";
import type { CaptureResult, PostHogConfig } from "posthog-js";

const ENV = ["NEXT_PUBLIC_POSTHOG_KEY", "NEXT_PUBLIC_POSTHOG_HOST"] as const;
const before = ENV.map((name) => process.env[name]);
process.env.NEXT_PUBLIC_POSTHOG_KEY = "phc_test";
process.env.NEXT_PUBLIC_POSTHOG_HOST = "https://analytics.example";

let config: Partial<PostHogConfig> = {};
await mock.module("@/app/lib/analytics", () => ({
  analytics: Promise.resolve({
    init: (_key: string, given: Partial<PostHogConfig>): void => {
      config = given;
    },
    resetPersonPropertiesForFlags: (): void => {},
  }),
}));
await import("../instrumentation-client");
ENV.forEach((name, index) => {
  if (before[index] === undefined) delete process.env[name];
  else process.env[name] = before[index];
});

test("search text never leaves in an address, whichever property carries it", () => {
  const typed = "https://dashboard.example/p1/logs?q=what+I+typed&tab=logs#x";
  const event: CaptureResult = {
    event: "$pageview",
    properties: {
      $current_url: typed,
      $session_entry_url: typed,
      $session_entry_referrer: "APP://dashboard/p1/logs?q=what+I+typed",
      plan: "pro",
      note: "Error: typed nothing here",
      count: 3,
    },
    $set: { $current_url: typed },
    $set_once: { $initial_current_url: typed },
    uuid: "0",
  };

  const sent = config.before_send;
  const result = typeof sent === "function" ? sent(event) : null;

  expect(JSON.stringify(result)).not.toContain("what+I+typed");
  expect(result?.properties).toMatchObject({
    $session_entry_url: "https://dashboard.example/p1/logs?tab=logs",
    plan: "pro",
    note: "Error: typed nothing here",
    count: 3,
  });
});
