import { ClientError } from "@broods/convex/model/clientError";
import { positiveIntegerEnv } from "../shared/env.ts";
import { toErrorMessage } from "../shared/errors.ts";
import { logWarn } from "../shared/log.ts";
import { PARENT_STOP_MESSAGE } from "./harness.ts";
import { DEFAULT_CONVERSATION_LEASE_TTL_MS } from "./ingress.ts";
import type { Session } from "./session.ts";

const MAX_ACCOUNT_SUBAGENTS = positiveIntegerEnv("MAX_ACCOUNT_SUBAGENTS", 50);
const MAX_WAITING_SUBAGENTS = MAX_ACCOUNT_SUBAGENTS * 4;
const WAITING_LEASE_RENEW_INTERVAL_MS = DEFAULT_CONVERSATION_LEASE_TTL_MS / 3;

interface AccountSlots {
  taken: number;
  /** Each waiting child's start, longest wait first. */
  waiting: Array<() => void>;
}

const accounts = new Map<string, AccountSlots>();

/**
 * Waits until the account of `child` runs fewer than `MAX_ACCOUNT_SUBAGENTS` subagents, in the
 * order they came, and returns the call that gives the slot back. Rejects when `stop` aborts,
 * or when `MAX_WAITING_SUBAGENTS` already wait.
 */
export async function takeSubagentSlot(
  accountId: string,
  child: Pick<Session, "renewConversationLease">,
  stop: AbortSignal,
): Promise<() => void> {
  stop.throwIfAborted();
  const slots = accounts.get(accountId) ?? { taken: 0, waiting: [] };
  accounts.set(accountId, slots);
  if (slots.taken < MAX_ACCOUNT_SUBAGENTS) slots.taken += 1;
  else if (slots.waiting.length < MAX_WAITING_SUBAGENTS) {
    await waitForSlot(slots, child, stop);
  } else {
    throw new ClientError(
      `This account already runs ${MAX_ACCOUNT_SUBAGENTS} subagents and ${MAX_WAITING_SUBAGENTS} more wait, the most it can have. Start this one again once some have finished.`,
      "conflict",
    );
  }
  let held = true;

  return (): void => {
    if (!held) return;
    held = false;
    const next = slots.waiting.shift();
    if (next) next();
    else if (--slots.taken === 0) accounts.delete(accountId);
  };
}

// The slot is handed over, never freed in between, so a later child cannot take it first.
function waitForSlot(
  slots: AccountSlots,
  child: Pick<Session, "renewConversationLease">,
  stop: AbortSignal,
): Promise<void> {
  return new Promise<void>((resolve, reject): void => {
    const end = (): void => {
      clearInterval(leaseTimer);
      stop.removeEventListener("abort", onStop);
    };
    const start = (): void => {
      end();
      resolve();
    };
    const leave = (reason: unknown): void => {
      const place = slots.waiting.indexOf(start);
      if (place < 0) return;
      slots.waiting.splice(place, 1);
      end();
      reject(reason);
    };
    const onStop = (): void => leave(stop.reason);
    const leaseTimer = setInterval((): void => {
      child
        .renewConversationLease()
        .then((renewal): void => {
          if (renewal === "stopped") leave(new Error(PARENT_STOP_MESSAGE));
          if (renewal === "stale") {
            leave(new Error("Conversation ownership changed before a slot"));
          }
        })
        .catch((error: unknown): void => {
          logWarn("Failed to renew a waiting subagent's lease", {
            error: toErrorMessage(error),
          });
        });
    }, WAITING_LEASE_RENEW_INTERVAL_MS);
    leaseTimer.unref?.();
    stop.addEventListener("abort", onStop, { once: true });
    slots.waiting.push(start);
  });
}
