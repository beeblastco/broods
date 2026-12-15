import { logError } from "../log.ts";
import type { Storage, TaskUsageInput } from "../storage.ts";
import { adminMutation, internal } from "./client.ts";

const TASK_USAGE_BATCH_MAX_SIZE = 64;

interface AccountUsageBatch {
  items: TaskUsageInput[];
  resolvers: (() => void)[];
  scheduled: boolean;
  running: boolean;
  inFlight: Promise<void>;
}

const pendingByAccount = new Map<string, AccountUsageBatch>();

function getAccountBatch(accountId: string): AccountUsageBatch {
  let batch = pendingByAccount.get(accountId);
  if (!batch) {
    batch = {
      items: [],
      resolvers: [],
      scheduled: false,
      running: false,
      inFlight: Promise.resolve(),
    };
    pendingByAccount.set(accountId, batch);
  }

  return batch;
}

function drainAccountBatch(accountId: string): void {
  const batch = pendingByAccount.get(accountId);
  if (!batch) return;
  batch.scheduled = false;
  if (batch.running || batch.items.length === 0) return;

  batch.running = true;
  const items = batch.items.splice(0, TASK_USAGE_BATCH_MAX_SIZE);
  const resolvers = batch.resolvers.splice(0, items.length);

  // Runs share rollups and the account audit head, so keep these writes on the mutation queue.
  const next = (async (): Promise<void> => {
    try {
      await adminMutation(internal.usage.recordTaskUsageBatch, {
        accountId: accountId,
        items: items.map((input) => ({
          endpointId: input.endpointId ?? "",
          agentId: input.agentId,
          principalChain: input.principalChain,
          conversationKey: input.conversationKey,
          taskId: input.taskId,
          waiting: input.waiting,
          modelProvider: input.modelProvider,
          modelId: input.modelId,
          finishedAt: input.finishedAt,
          durationMs: input.durationMs,
          status: input.status,
          inputTokens: input.inputTokens,
          outputTokens: input.outputTokens,
          reasoningTokens: input.reasoningTokens,
          cachedInputTokens: input.cachedInputTokens,
          cacheWriteTokens: input.cacheWriteTokens,
          totalTokens: input.totalTokens,
          runtimeKind: input.runtimeKind,
          runtimeWallMs: input.runtimeWallMs,
          runtimeMemoryMb: input.runtimeMemoryMb,
          sandboxUsage: input.sandboxUsage,
          stepCount: input.stepCount,
          toolCallCount: input.toolCallCount,
          inputPreview: input.inputPreview,
        })),
      });
    } catch (err) {
      logError("Usage write failed (convex)", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      for (const resolve of resolvers) resolve();
      batch.running = false;
      if (batch.items.length > 0) {
        drainAccountBatch(accountId);
      } else if (!batch.scheduled) {
        pendingByAccount.delete(accountId);
      }
    }
  })();
  batch.inFlight = next;
}

export async function flushTaskUsage(): Promise<void> {
  while (pendingByAccount.size > 0) {
    const inFlights: Promise<void>[] = [];
    for (const accountId of pendingByAccount.keys()) {
      drainAccountBatch(accountId);
      const batch = pendingByAccount.get(accountId);
      if (batch) inFlights.push(batch.inFlight);
    }
    if (inFlights.length === 0) break;
    await Promise.all(inFlights);
  }
}

export const taskUsage: Storage["taskUsage"] = {
  record: function (input): Promise<void> {
    const batch = getAccountBatch(input.accountId);

    return new Promise<void>((resolve): void => {
      batch.items.push(input);
      batch.resolvers.push(resolve);
      if (!batch.running && !batch.scheduled) {
        batch.scheduled = true;
        queueMicrotask((): void => {
          drainAccountBatch(input.accountId);
        });
      }
    });
  },
};
