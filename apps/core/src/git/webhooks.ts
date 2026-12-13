// Sends a repo's queued push events to its webhooks, oldest first, from the outbox in Convex.
// A push starts its repo's delivery at once; a sweep picks up what a restart left behind.

import type { FunctionReturnType } from "convex/server";
import { decryptAccountBlob } from "../shared/convex/account-keys.ts";
import {
  adminMutation,
  adminQuery,
  internal,
} from "../shared/convex/client.ts";
import { booleanEnv } from "../shared/env.ts";
import { logError } from "../shared/log.ts";
import { fireWebhook } from "../shared/webhook.ts";

const SWEEP_INTERVAL_MS = 30_000;
// Events one pass sends before it hands the repo to a fresh pass.
const EVENTS_PER_PASS = 50;

type ClaimedEvent = NonNullable<
  FunctionReturnType<typeof internal.git.webhooks.claimNext>
>;

const delivering = new Set<string>();
const again = new Set<string>();
let sweeper: ReturnType<typeof setInterval> | undefined;

/** Delivers the repo's due events now; a call while it runs makes it run once more. */
export function deliverPushes(repoId: string): void {
  if (delivering.has(repoId)) {
    again.add(repoId);

    return;
  }
  delivering.add(repoId);
  void drain(repoId)
    .catch((err: unknown): void => {
      logError("Git push delivery failed", {
        repoId: repoId,
        error: err instanceof Error ? err.message : String(err),
      });
    })
    .finally((): void => {
      delivering.delete(repoId);
      if (again.delete(repoId)) deliverPushes(repoId);
    });
}

export function startGitWebhookSweeper(): void {
  if (sweeper) return;
  sweeper = setInterval((): void => void sweep(), SWEEP_INTERVAL_MS);
  sweeper.unref();
}

export function stopGitWebhookSweeper(): void {
  if (!sweeper) return;
  clearInterval(sweeper);
  sweeper = undefined;
}

async function drain(repoId: string): Promise<void> {
  for (let pass = 0; pass < EVENTS_PER_PASS; pass++) {
    const event = await adminMutation(internal.git.webhooks.claimNext, {
      repoId: repoId,
      now: Date.now(),
    });
    if (!event) return;
    const outcomes = await Promise.all(
      event.hooks.map(async (hook) => ({
        webhookId: hook.webhookId,
        error: await send(event, hook),
      })),
    );
    const wait = await adminMutation(internal.git.webhooks.settle, {
      eventId: event.eventId,
      outcomes: outcomes,
      now: Date.now(),
    });
    if (wait !== null) {
      setTimeout((): void => deliverPushes(repoId), wait).unref();

      return;
    }
  }
  again.add(repoId);
}

async function send(
  event: ClaimedEvent,
  hook: ClaimedEvent["hooks"][number],
): Promise<string | null> {
  try {
    const { secret } = await decryptAccountBlob(
      event.accountId,
      "gitWebhooks:encryptedSecret",
      {
        ciphertext: hook.encryptedSecret,
        iv: hook.secretIv,
        tag: hook.secretTag,
      },
    );
    if (typeof secret !== "string") return "Webhook secret does not decrypt";
    await fireWebhook(
      { url: hook.url, secret: secret },
      {
        type: "git.push",
        timestamp: new Date(event.pushedAt).toISOString(),
        accountId: event.accountId,
        eventId: event.eventId,
        payload: {
          repoId: event.repoId,
          repoName: event.repoName,
          updates: event.updates,
          pushedAt: new Date(event.pushedAt).toISOString(),
        },
      },
      undefined,
      {
        headers: { "X-Broods-Event-Id": event.eventId },
        allowPrivate: booleanEnv("ALLOW_PRIVATE_WEBHOOK_URLS"),
      },
    );

    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

async function sweep(): Promise<void> {
  try {
    const repos = await adminQuery(internal.git.webhooks.dueRepos, {
      now: Date.now(),
    });
    for (const repoId of repos) deliverPushes(repoId);
  } catch (err) {
    logError("Git push sweep failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
