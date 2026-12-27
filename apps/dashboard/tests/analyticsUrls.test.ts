import { expect, mock, test } from "bun:test";
import type { CaptureResult, PostHogConfig } from "posthog-js";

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

test("search text never leaves in a URL, whichever property carries it", () => {
  const typed = "https://dashboard.example/p1/logs?q=what+I+typed&tab=logs#x";
  const event: CaptureResult = {
    event: "$pageview",
    properties: {
      $current_url: typed,
      $session_entry_url: typed,
      $session_entry_referrer: typed,
    },
    $set_once: { $initial_current_url: typed },
    uuid: "0",
  };

  const sent = config.before_send;
  const result = typeof sent === "function" ? sent(event) : null;

  expect(JSON.stringify(result)).not.toContain("typed");
  expect(result?.properties.$session_entry_url).toBe(
    "https://dashboard.example/p1/logs?tab=logs",
  );
});
