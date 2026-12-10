/**
 * Async tool results that settle outside the run that started them (background
 * `bash` jobs, open questions): the recovery sweep over results no live run
 * delivered, and the message that hands a settled result back to the parent
 * conversation. The rows themselves live in `async-tool-result.ts`.
 */

import {
  asyncToolResultDedupeKey,
  SWEPT_HANDBACKS,
} from "@broods/convex/model/subagentResults";
import type { JSONValue } from "ai";
import { holdsRefusedKey } from "../shared/convex/keys.ts";
import { toErrorMessage } from "../shared/errors.ts";
import { logError, logInfo } from "../shared/log.ts";
import {
  listOwedAsyncToolResults,
  markAsyncToolHandback,
  type AsyncToolResultRecord,
} from "./async-tool-result.ts";
import type { ContinuationOutcome } from "./responses.ts";
import type { IngressUserMessage } from "./session.ts";
import { lostResultWindows } from "./subagents.ts";
import {
  modelValueToUserParts,
  prependTextToUserParts,
} from "./tools/utils.ts";

/** Resumes a conversation with a settled row; the handler's `continueAfterAsyncToolSettlement`. */
export type AsyncToolSettlementResumer = (
  settled: AsyncToolResultRecord,
) => Promise<ContinuationOutcome>;

export interface AsyncToolCompletion {
  resultId: string;
  toolName: string;
  input: unknown;
  status: "completed" | "failed";
  response?: JSONValue;
  error?: string;
}

/**
 * The ingress recovery sweep: resumes each conversation whose async tool result no live run
 * delivered (detached by a run that died, or `pending` past any run's hold). Walks every page,
 * so retried rows never crowd the rest out.
 */
export async function resumeLostAsyncToolResults(
  resumeConversation: AsyncToolSettlementResumer,
): Promise<void> {
  const now = Date.now();
  const { updatedAfter, finishedBefore } = lostResultWindows(now);
  for (const handback of SWEPT_HANDBACKS) {
    for (const status of ["completed", "failed"] as const) {
      let cursor: string | null = null;
      let isDone = false;
      while (!isDone) {
        const result = await listOwedAsyncToolResults({
          handback: handback,
          status: status,
          updatedAfter: updatedAfter,
          updatedBefore: finishedBefore(handback),
          cursor: cursor,
        });
        for (const row of result.page) {
          const handled = await resumeLostAsyncToolResult(
            row,
            resumeConversation,
          );
          // Logged once, when handled: each is a result a run dropped without a trace.
          if (handled && handback === "pending") {
            logInfo("Async tool result left pending past the run's hold", {
              resultId: row.resultId,
              toolName: row.toolName,
              ageMs: now - Date.parse(row.updatedAt),
              outcome: row.status,
            });
          }
        }
        cursor = result.cursor;
        isDone = result.isDone;
      }
    }
  }
}

/** The user message that hands a settled async tool result to the parent conversation. */
export function completionToParentMessage(
  completion: AsyncToolCompletion,
): IngressUserMessage {
  const metadata = [
    `statusId: ${completion.resultId}`,
    `toolName: ${completion.toolName}`,
    `status: ${completion.status}`,
  ].join("\n");
  const parts =
    completion.status === "completed" && completion.response !== undefined
      ? modelValueToUserParts(completion.response)
      : [];
  // The message is queued as an ingress event, which Convex stores with its keys as they are.
  const resultParts = holdsRefusedKey(parts)
    ? [{ type: "text" as const, text: formatUnknown(completion.response) }]
    : parts;
  const prefix = `Async tool result injected into parent conversation.\n${metadata}\n\nInput:\n${formatUnknown(completion.input)}\n\nResult:\n`;

  return {
    role: "user",
    dedupeKey: asyncToolResultDedupeKey(completion.resultId, completion.status),
    content:
      resultParts.length > 0
        ? prependTextToUserParts(prefix, resultParts)
        : [
            {
              type: "text",
              text: `${prefix}${completion.error ?? "(no result)"}`,
            },
          ],
  };
}

/**
 * One row of the sweep. Its continuation is stored by its owner's save, or refused as a duplicate.
 * A full conversation, a throwing resume or a duplicate keeps the row for the next pass; a row no
 * resume can deliver is marked stored and logged once.
 * @returns whether the row is handled, rather than kept for the next pass
 */
async function resumeLostAsyncToolResult(
  row: AsyncToolResultRecord,
  resumeConversation: AsyncToolSettlementResumer,
): Promise<boolean> {
  let outcome: ContinuationOutcome;
  try {
    outcome = await resumeConversation(row);
  } catch (error) {
    logError("Failed to resume a conversation with a lost async tool result", {
      resultId: row.resultId,
      error: toErrorMessage(error),
    });

    return false;
  }
  const admission = outcome.kind === "ready" ? outcome.admission : "skip";
  if (admission === "owner" || admission === "queued") {
    logInfo("Resumed a conversation with a lost async tool result", {
      parentEventId: row.parentEventId,
      resultId: row.resultId,
      admission: admission,
    });

    return true;
  }
  // Kept: a duplicate is already marked stored, or its queued continuation marks it
  // when applied, or expires and a later pass admits it again.
  if (admission === "capacity" || admission === "duplicate") return false;
  await markAsyncToolHandback(row.resultId, "stored");
  logInfo("Gave up on a lost async tool result", {
    resultId: row.resultId,
    reason: `resume ${admission}`,
  });

  return true;
}

/** Renders a tool input as text for the injected parent message. */
function formatUnknown(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
