import { waitUntil } from "../shared/in-flight.ts";
import { logError } from "../shared/log.ts";

const MAX_IDLE_COMPACTIONS = 512;

export interface ScheduleIdleCompactionOptions {
  conversationKey: string;
  fireAt: number;
  waitForIdle: boolean;
  run: (signal: AbortSignal) => Promise<void>;
}

interface IdleCompactionEntry {
  fireAt: number;
  waitingForIdle: boolean;
  timer?: ReturnType<typeof setTimeout>;
  abort?: AbortController;
  run: (signal: AbortSignal) => Promise<void>;
}

const idleEntries = new Map<string, IdleCompactionEntry>();
let shuttingDown = false;

export function cancelIdleCompaction(conversationKey: string): void {
  const entry = idleEntries.get(conversationKey);
  if (entry) {
    if (entry.timer) clearTimeout(entry.timer);
    entry.abort?.abort();
    idleEntries.delete(conversationKey);
  }
}

export function notifyConversationIdle(conversationKey: string): void {
  const entry = idleEntries.get(conversationKey);
  if (!entry || !entry.waitingForIdle || entry.timer || entry.abort) {
    return;
  }
  entry.waitingForIdle = false;
  armTimer(conversationKey, entry);
}

export function scheduleIdleCompaction(
  options: ScheduleIdleCompactionOptions,
): void {
  if (shuttingDown) return;
  cancelIdleCompaction(options.conversationKey);
  const entry: IdleCompactionEntry = {
    fireAt: options.fireAt,
    waitingForIdle: options.waitForIdle,
    run: options.run,
  };
  idleEntries.set(options.conversationKey, entry);
  if (idleEntries.size > MAX_IDLE_COMPACTIONS) {
    const oldest = idleEntries.keys().next().value;
    if (oldest !== undefined && oldest !== options.conversationKey) {
      cancelIdleCompaction(oldest);
    }
  }
  if (!options.waitForIdle) {
    armTimer(options.conversationKey, entry);
  }
}

export function shutdownIdleCompactions(): void {
  shuttingDown = true;
  stopAllIdleCompactions();
}

export function stopAllIdleCompactions(): void {
  for (const key of idleEntries.keys()) {
    cancelIdleCompaction(key);
  }
}

function armTimer(conversationKey: string, entry: IdleCompactionEntry): void {
  const timer = setTimeout(
    (): void => {
      if (idleEntries.get(conversationKey) !== entry) return;
      entry.timer = undefined;
      const abort = new AbortController();
      entry.abort = abort;
      const running = entry
        .run(abort.signal)
        .catch((error: unknown): void => {
          if (abort.signal.aborted) return;
          logError("Idle compaction failed", {
            conversationKey: conversationKey,
            error: error instanceof Error ? error.message : String(error),
          });
        })
        .finally((): void => {
          if (idleEntries.get(conversationKey) === entry) {
            idleEntries.delete(conversationKey);
          }
        });
      waitUntil(running);
    },
    Math.max(0, entry.fireAt - Date.now()),
  );
  timer.unref?.();
  entry.timer = timer;
}
