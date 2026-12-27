import type { PostHog } from "posthog-js";

import { afterLoad } from "@/app/lib/prefetch";

// Loaded at background priority after load: posthog-js is a fifth of every first load. Never
// settles on the server, without PostHog env vars, or when the chunk fails, so analytics stays
// off. instrumentation-client.ts inits first.
const enabled = Boolean(
  process.env.NEXT_PUBLIC_POSTHOG_KEY && process.env.NEXT_PUBLIC_POSTHOG_HOST,
);

export const analytics: Promise<PostHog> =
  typeof window === "undefined" || !enabled
    ? new Promise((): void => {})
    : loadPosthog();

async function loadPosthog(): Promise<PostHog> {
  await new Promise<void>((resolve): void => void afterLoad(resolve));
  try {
    return (await import("posthog-js")).default;
  } catch {
    return new Promise((): void => {});
  }
}
