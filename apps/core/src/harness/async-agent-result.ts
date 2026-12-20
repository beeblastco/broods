import type {
  Handback,
  HandbackMove,
  SweptHandback,
} from "@broods/convex/model/subagentResults";
import type { JSONValue } from "ai";
import {
  restoredKeys,
  restoredRoot,
  storableValue,
} from "../shared/convex/keys.ts";
import { runtime } from "../shared/convex/runtime.ts";
import type { PrincipalLink } from "../shared/domain/principal.ts";
import { toErrorMessage } from "../shared/errors.ts";
import { logError } from "../shared/log.ts";
import type { AsyncToolDelivery } from "./async-tool-result.ts";
import type { ToolApprovalSummary } from "./harness.ts";
import type { PendingQuestionSummary } from "./questions.ts";
import type { SensitiveContent } from "./trace-content.ts";
export type AsyncAgentStatus =
  | "processing"
  | "awaiting_approval"
  | "awaiting_input"
  | "completed"
  | "failed";
export type AsyncAgentOutcome = { sensitive?: SensitiveContent } & (
  | { status: "completed"; response: JSONValue }
  | { status: "failed"; error: string }
  | { status: "awaiting_approval"; approvals: ToolApprovalSummary[] }
  | { status: "awaiting_input"; questions: PendingQuestionSummary[] }
  | { status: "awaiting_input"; question: string }
);
// Stored so a late result still reaches the parent after a restart.
export interface SubagentTaskRecord {
  description?: string;
  parentConversationKey: string;
  parentDelivery?: AsyncToolDelivery;
  // Who started the parent run: a late result resumes it as that requester.
  parentPrincipalChain?: PrincipalLink[];
}
export interface AsyncAgentResultRecord {
  accountId: string;
  eventId: string;
  conversationKey: string;
  subagent?: SubagentTaskRecord;
  handback?: Handback;
  status: AsyncAgentStatus;
  sensitive?: SensitiveContent;
  createdAt: string;
  updatedAt: string;
  response?: JSONValue;
  error?: string;
  approvals?: ToolApprovalSummary[];
  questions?: PendingQuestionSummary[];
  question?: string;
  expiresAt: number;
}
export function createPendingAsyncAgentResult(options: {
  eventId: string;
  conversationKey: string;
  subagent?: SubagentTaskRecord;
}): Promise<boolean> {
  return runtime.mutate("createAsyncAgentResult", options);
}
export async function getAsyncAgentResult(
  eventId: string,
): Promise<AsyncAgentResultRecord | null> {
  const row = await runtime.query("getAsyncAgentResult", { eventId: eventId });

  return row?.approvals
    ? { ...row, approvals: restoredKeys(row.approvals) }
    : row;
}
export function listOwedAsyncAgentResults(options: {
  handback: SweptHandback;
  status: AsyncAgentStatus;
  updatedAfter: string;
  updatedBefore: string;
  cursor: string | null;
}): Promise<{
  page: AsyncAgentResultRecord[];
  cursor: string;
  isDone: boolean;
}> {
  return runtime.query("listOwedAsyncAgentResults", options);
}
export function loadedSettlementResult(result: unknown): unknown {
  return readsAsPaused(result) ? restoredKeys(result) : result;
}

/**
 * Moves a subagent result's hand-back: `detached` when this run gives up, `stored` when the
 * parent is never told. A failed write is only logged: the recovery sweep delivers the row later.
 */
export async function markAsyncAgentHandback(
  eventId: string,
  handback: HandbackMove,
): Promise<void> {
  try {
    await runtime.mutate("markAsyncAgentHandback", {
      eventId: eventId,
      handback: handback,
    });
  } catch (error) {
    logError("Failed to record a subagent result's hand-back", {
      eventId: eventId,
      handback: handback,
      error: toErrorMessage(error),
    });
  }
}
export async function recordAsyncAgentResult(
  eventId: string,
  outcome: AsyncAgentOutcome,
  guard: {
    onlyWhileProcessing?: boolean;
    handback?: "detached";
    toolResultIds?: string[];
  } = {},
): Promise<void> {
  await runtime.mutate("updateAsyncAgentResult", {
    eventId: eventId,
    ...storableOutcome(outcome),
    ...guard,
  });
}

// An approval's input is the model's tool input, so it is stored by storableValue. An envelope
// result reads as paused by its status alone, so a completed response that reads so is escaped too.
// Every writer escapes once; the readers restore exactly what reads as paused.
export function storableOutcome<T>(outcome: T): T {
  return readsAsPaused(outcome) ? storableValue(outcome) : outcome;
}

// Judged on the root as restoredKeys reads it, so escaping a root key never changes the answer.
function readsAsPaused(value: unknown): boolean {
  const root = restoredRoot(value);

  return (
    typeof root === "object" &&
    root !== null &&
    "status" in root &&
    root.status === "awaiting_approval"
  );
}
