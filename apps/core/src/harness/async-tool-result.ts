import type { PrincipalLink } from "../shared/domain/principal.ts";
import type {
  Handback,
  HandbackMove,
  SweptHandback,
} from "@broods/convex/model/subagentResults";
import type { JSONValue } from "ai";
import type { ChannelIdentity } from "../shared/channels.ts";
import { restoredKeys, storableValue } from "../shared/convex/keys.ts";
import { runtime } from "../shared/convex/runtime.ts";
import { toErrorMessage } from "../shared/errors.ts";
import {
  logError,
  redactWithRunSecrets,
  runSecretValues,
} from "../shared/log.ts";
import type { JobWatchRecord } from "./job-watch.ts";
import type { ReservedSandbox } from "./sandbox/types.ts";
export type AsyncToolStatus = "processing" | "completed" | "failed";
export type AsyncToolDelivery =
  | { kind: "async" }
  | {
      kind: "nats";
      connectionId: string;
      publicEventId: string;
      publicConversationKey: string;
    }
  | {
      kind: "channel";
      channelName: string;
      identity?: ChannelIdentity;
      source: Record<string, unknown>;
    };
export interface AsyncToolResultRecord {
  resultId: string;
  parentEventId: string;
  conversationKey: string;
  toolName: string;
  toolCallId: string;
  input: unknown;
  status: AsyncToolStatus;
  createdAt: string;
  updatedAt: string;
  response?: JSONValue;
  error?: string;
  delivery?: AsyncToolDelivery;
  principalChain?: PrincipalLink[];
  handback?: Handback;
  // The settle fails once the reservation stops naming this machine. Vercel reuses one id
  // across replacements, so the fence never trips there.
  sandbox?: ReservedSandbox;
  jobWatch?: JobWatchRecord & {
    droppingLine?: boolean;
    isRunClean?: boolean;
    restingReservedUntil?: number;
    shippedBytes: number;
  };
  expiresAt: number;
}
export function bindAsyncToolResultSandbox(
  resultId: string,
  sandbox: ReservedSandbox,
  jobWatch?: JobWatchRecord,
): Promise<null> {
  return runtime.mutate("bindAsyncToolResultSandbox", {
    resultId: resultId,
    sandbox: sandbox,
    ...(jobWatch ? { jobWatch: jobWatch } : {}),
  });
}
// The parent event is unique to the row, so settling it resumes the conversation alone.
export function createDetachedAsyncToolResult(options: {
  eventId: string;
  tag: string;
  resultId: string;
  conversationKey: string;
  toolName: string;
  toolCallId: string;
  input: unknown;
  delivery: AsyncToolDelivery;
  // Who started the launching run: the resume this row causes keeps that requester.
  principalChain?: PrincipalLink[] | undefined;
  completionToken?: string;
}): Promise<boolean> {
  const { eventId, tag, ...row } = options;

  return runtime.mutate("createAsyncToolResult", {
    ...row,
    input: storableValue(redactWithRunSecrets(options.input)),
    parentEventId: `${eventId}:${tag}:${options.resultId}`,
  });
}
// The exact event that made the row: undoes `createDetachedAsyncToolResult`'s `:<tag>:<resultId>`.
export function askingEventId(
  row: Pick<AsyncToolResultRecord, "parentEventId" | "resultId">,
): string {
  const tagged = row.parentEventId.slice(0, -`:${row.resultId}`.length);

  return tagged.slice(0, tagged.lastIndexOf(":"));
}
/** Reads one async tool row; the handler uses it for callbacks, answers and continuation runs. */
export async function getAsyncToolResult(
  resultId: string,
): Promise<AsyncToolResultRecord | null> {
  const row = await runtime.query("getAsyncToolResult", { resultId: resultId });

  return row && loadedAsyncToolResult(row);
}
/** Settles a still-processing row as completed; `async_status` calls it. */
export async function markAsyncToolResultCompleted(options: {
  resultId: string;
  response?: JSONValue;
}): Promise<void> {
  await runtime.mutate("updateAsyncToolResult", {
    resultId: options.resultId,
    status: "completed",
    response: storableValue(redactWithRunSecrets(options.response)),
    onlyWhenProcessing: true,
  });
}
export async function markAsyncToolResultFailed(options: {
  resultId: string;
  error: string;
}): Promise<void> {
  await runtime.mutate("updateAsyncToolResult", {
    resultId: options.resultId,
    status: "failed",
    error: redactWithRunSecrets(options.error),
    onlyWhenProcessing: true,
  });
}
export async function listOwedAsyncToolResults(options: {
  handback: SweptHandback;
  status: AsyncToolStatus;
  updatedAfter: string;
  updatedBefore: string;
  cursor: string | null;
}): Promise<{
  page: AsyncToolResultRecord[];
  cursor: string;
  isDone: boolean;
}> {
  const owed = await runtime.query("listOwedAsyncToolResults", options);

  return { ...owed, page: owed.page.map((row) => loadedAsyncToolResult(row)) };
}
// True when a queued continuation will deliver it: the caller must not hand it over itself.
export async function markAsyncToolHandback(
  resultId: string,
  handback: HandbackMove,
): Promise<void> {
  try {
    await runtime.mutate("markAsyncToolHandback", {
      resultId: resultId,
      handback: handback,
    });
  } catch (error) {
    logError("Failed to record an async tool result's hand-back", {
      resultId: resultId,
      handback: handback,
      error: toErrorMessage(error),
    });
  }
}
// Only these tags end the root: a person's own event id may start with `async-` too.
const CONTINUATION_TAG = /:async-(?:bg|question|subagent|tools)(?::|$)/;

export function rootEventId(eventId: string): string {
  const index = eventId.search(CONTINUATION_TAG);

  return index === -1 ? eventId : eventId.slice(0, index);
}
// Root event, not parent: a detached row's parent event id already names the row.
export function asyncToolContinuationEventId(
  row: Pick<AsyncToolResultRecord, "parentEventId" | "resultId">,
): string {
  return `${rootEventId(row.parentEventId)}:async-tools:${row.resultId}`;
}

// A callback runs outside any run's context, so it passes the run's `secretValues` itself.
export async function settleAsyncToolResultFromCallback(options: {
  resultId: string;
  status: "completed" | "failed";
  response?: JSONValue;
  error?: string;
  secretValues?: readonly string[];
}): Promise<AsyncToolResultRecord | null> {
  const secretValues = [...runSecretValues(), ...(options.secretValues ?? [])];
  const row = await runtime.mutate("updateAsyncToolResult", {
    resultId: options.resultId,
    status: options.status,
    onlyWhenProcessing: true,
    ...(options.status === "completed"
      ? {
          response: storableValue(
            redactWithRunSecrets(options.response, secretValues),
          ),
        }
      : {
          error: redactWithRunSecrets(
            options.error ?? "Async tool call failed",
            secretValues,
          ),
        }),
  });

  return row && loadedAsyncToolResult(row);
}
// Restores the `input` and `response` every writer stores by storableValue.
export function loadedAsyncToolResult(
  row: AsyncToolResultRecord,
): AsyncToolResultRecord {
  return {
    ...row,
    input: restoredKeys(row.input),
    ...(row.response === undefined
      ? {}
      : { response: restoredKeys(row.response) }),
  };
}
export function verifyAsyncToolCompletionToken(
  resultId: string,
  completionToken: string,
): Promise<boolean> {
  return runtime.query("getAsyncToolToken", {
    resultId: resultId,
    completionToken: completionToken,
  });
}
