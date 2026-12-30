// Mirrors apps/docs/docs/api-reference/openapi.yaml; never import core's runtime types.

import type { ModelMessage } from "ai";
import type {
  CreateCronInput,
  CronLastStatus,
  CronStatus,
} from "./contracts.ts";
import type { PendingQuestion } from "./websocket-contracts.ts";

export interface Account {
  account: {
    accountId: string;
    username: string;
  };
  secret: string;
}

export interface Agent {
  accountId: string;
  agentId: string;
  name: string;
}

export interface AsyncRequestAccepted {
  statusUrl: string;
  runId: string;
  eventId: string;
  agentId: string;
  status?: "accepted" | "queued" | "applied" | "processing";
  requestedMode?: "reject" | "followup" | "collect" | "steer";
}

/** The 202 for `answer`. When the conversation resumed, `eventId` and `runId` name that turn. */
export interface AnswersAccepted {
  status: "accepted";
  resultId: string;
  eventId?: string;
  /** For `waitForAsyncStatus`. Set only when a turn started or queued: the last such turn. */
  runId?: string;
  statusUrl?: string;
  invoked?: boolean;
  /** `statusId`s already answered, skipped because another answer landed. */
  alreadyAnswered?: string[];
}

/** `eventId` names any run, one from a channel or a cron too: `listRuns` gives both ids. */
export type StopRunTarget =
  | { runId: string }
  | { agentId: string; eventId: string };

export interface StopRunResult {
  runId: string;
  stopping: boolean;
  /** Where the run stood when the stop arrived. */
  status: Exclude<AsyncStatus["status"], "not_found">;
  /** The busy run this one's message was handed to: stop that one instead. */
  joinedRunId?: string;
}

export interface AsyncStatus {
  status:
    | "accepted"
    | "queued"
    | "applied"
    | "processing"
    | "awaiting_approval"
    | "awaiting_input"
    | "completed"
    | "failed"
    | "expired"
    | "not_found";
  /** Absent only on the `not_found` the SDK returns for a 404. */
  runId?: string;
  eventId?: string;
  agentId?: string;
  conversationKey?: string;
  requestedMode?: "reject" | "followup" | "collect" | "steer";
  appliedMode?: "reject" | "followup" | "collect" | "steer";
  appliedToEventId?: string;
  result?: unknown;
  response?: unknown;
  error?: string;
  stoppedByUser?: boolean;
  /** For Deep Agents and OpenCode, answer every pending ID once in one tool message. */
  approvals?: ToolApprovalSummary[];
  questions?: PendingQuestion[];
  /** ISO 8601 time the run was accepted. */
  createdAt?: string;
  /** ISO 8601 time the run's status last moved. */
  lastUpdatedAt?: string;
}

export interface Cron {
  accountId: string;
  cronId: string;
  name: string;
  description?: string;
  agentId: string;
  events: ModelMessage[];
  conversationKey?: string;
  context?: CreateCronInput["context"];
  model?: CreateCronInput["model"];
  tools?: CreateCronInput["tools"];
  scheduleExpression: string;
  timezone?: string;
  status: CronStatus;
  createdAt: string;
  updatedAt: string;
  lastInvokedAt?: string;
  lastStatus?: CronLastStatus;
  lastError?: string;
}

export interface CronRun {
  accountId: string;
  cronId: string;
  runId: string;
  eventId: string;
  conversationKey: string;
  status: CronLastStatus;
  result?: unknown;
  error?: string;
  startedAt: string;
  completedAt?: string;
}

/** One night of an agent with `dreaming` on: the chats it read and what it changed in memory. */
export interface Dream {
  dreamId: string;
  agentId: string;
  status: "running" | "completed" | "failed";
  startedAt: string;
  finishedAt?: string;
  chatsRead: number;
  /** What the changes are about, in a few words. Absent when nothing changed. */
  subject?: string;
  /** The dream's trace, once it finished. */
  traceId?: string;
  changes: Array<{
    kind: "learned" | "fixed" | "merged" | "removed";
    /** The memory's title. */
    title: string;
    note: string;
  }>;
  costUsd?: number;
  error?: string;
  undoneAt?: string;
  canUndo: boolean;
}

export interface Sandbox {
  sandboxId: string;
  name: string;
}

export interface Skill {
  path: string;
  name: string;
  description: string;
  files?: Array<{
    path: string;
    size?: number;
  }>;
}

export interface ToolApprovalSummary {
  /** Without a harness, group decisions in one tool message per request.
   * A saved result or a newer user message expires this ID. */
  approvalId: string;
  toolCallId: string;
  toolName: string;
  input: unknown;
}

export interface Workspace {
  workspaceId: string;
  name: string;
}
