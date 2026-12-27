import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { OWNER_CHECK_INTERVAL_MS, Session } from "../src/harness/session.ts";
import { runtime } from "../src/shared/convex/runtime.ts";

type TerminalSession = Pick<
  Session,
  "releaseConversationLease" | "settleIngress"
>;

const { ownerCheckForStream, settleFailedIngressAndDrain } =
  await import("../src/harness/handler.ts");
const originalMutate = runtime.mutate.bind(runtime);
const originalQuery = runtime.query.bind(runtime);

describe("terminal ingress draining", () => {
  it("keeps the lease transferred when queued work is dispatched", async () => {
    const actions: string[] = [];

    const transferred = await settleFailedIngressAndDrain(
      terminalSession(actions),
      "stream failed",
      async () => {
        actions.push("dispatch");

        return true;
      },
    );

    expect(transferred).toBe(true);
    expect(actions).toEqual(["settle:failed:stream failed", "dispatch"]);
  });

  it("releases the lease when the queue has no further work", async () => {
    const actions: string[] = [];

    const transferred = await settleFailedIngressAndDrain(
      terminalSession(actions),
      "stream failed",
      async () => {
        actions.push("dispatch");

        return false;
      },
    );

    expect(transferred).toBe(false);
    expect(actions).toEqual([
      "settle:failed:stream failed",
      "dispatch",
      "release",
    ]);
  });

  it("releases the lease when queued-work dispatch fails", async () => {
    const actions: string[] = [];

    const transferred = await settleFailedIngressAndDrain(
      terminalSession(actions),
      "stream failed",
      async () => {
        actions.push("dispatch");
        throw new Error("dispatch failed");
      },
    );

    expect(transferred).toBe(false);
    expect(actions).toEqual([
      "settle:failed:stream failed",
      "dispatch",
      "release",
    ]);
  });

  it("still dispatches when the terminal settlement fails", async () => {
    const actions: string[] = [];

    const transferred = await settleFailedIngressAndDrain(
      {
        releaseConversationLease: async () => {
          actions.push("release");
        },
        settleIngress: async () => {
          actions.push("settle:threw");
          throw new Error("settle failed");
        },
      },
      "stream failed",
      async () => {
        actions.push("dispatch");

        return true;
      },
    );

    expect(transferred).toBe(true);
    expect(actions).toEqual(["settle:threw", "dispatch"]);
  });
});

describe("stream ownership check", () => {
  afterEach(() => {
    runtime.mutate = originalMutate;
    runtime.query = originalQuery;
  });

  it("skips the read right after a fenced write, checks exact frames, and reads again after the interval", async () => {
    const reads = mock(async (): Promise<boolean> => true);
    runtime.query = reads as unknown as typeof runtime.query;
    runtime.mutate = (async (): Promise<null> =>
      null) as unknown as typeof runtime.mutate;
    const now = spyOn(performance, "now").mockReturnValue(500);
    try {
      const session = new Session({
        eventId: "owner",
        conversationKey: "acct:a:agent:b:api:c",
        ownerGeneration: 1,
      });
      const checkOwner = ownerCheckForStream(session);

      await checkOwner({ type: "text-delta" });
      expect(reads).toHaveBeenCalledTimes(1);

      // A fenced append at 5000 answers the chunk at 6000.
      now.mockReturnValue(5_000);
      await session.persistModelMessages([{ role: "user", content: "hi" }]);
      now.mockReturnValue(6_000);
      await checkOwner({ type: "text-delta" });
      expect(reads).toHaveBeenCalledTimes(1);

      // Exact frames ignore any proof, the timer heartbeat included.
      await checkOwner({ type: "done" });
      await checkOwner({ type: "waiting" });
      expect(reads).toHaveBeenCalledTimes(3);

      now.mockReturnValue(6_000 + OWNER_CHECK_INTERVAL_MS - 1);
      await checkOwner({ type: "text-delta" });
      expect(reads).toHaveBeenCalledTimes(3);
      now.mockReturnValue(6_000 + OWNER_CHECK_INTERVAL_MS);
      await checkOwner({ type: "text-delta" });
      expect(reads).toHaveBeenCalledTimes(4);

      // Once the lease is handed on, no earlier proof counts.
      await session.takeNextIngress();
      await checkOwner({ type: "text-delta" });
      expect(reads).toHaveBeenCalledTimes(5);
    } finally {
      now.mockRestore();
    }
  });

  it("refuses to settle completed without staged final assistant history", async () => {
    const settledStatuses: string[] = [];
    const mutate = spyOn(runtime, "mutate").mockImplementation(
      async <T>(name: string, args: unknown): Promise<T> => {
        const record = args as {
          status?: string;
          events?: unknown[];
        };
        if (
          name === "appendFencedConversationEvent" ||
          name === "appendConversationEvent"
        ) {
          throw new Error("history write rejected");
        }
        if (name === "settleIngress") {
          if (record.events && record.events.length > 0) {
            throw new Error("combined history write rejected");
          }
          settledStatuses.push(record.status ?? "unknown");

          return 1 as T;
        }

        return null as T;
      },
    );
    try {
      const session = new Session({
        eventId: "evt_staged_fail",
        conversationKey: "acct:a:agent:b:api:staged-fail",
        accountId: "a",
        agentId: "b",
        ownerGeneration: 1,
      });
      await session.stageModelMessages([
        { role: "assistant", content: "durable reply" },
      ]);

      await expect(
        session.settleIngress("completed", { result: "durable reply" }),
      ).rejects.toThrow("combined history write rejected");
      expect(settledStatuses).toEqual([]);

      await session.settleIngress("failed", {
        error: "combined history write rejected",
      });
      expect(settledStatuses).toEqual(["failed"]);
    } finally {
      mutate.mockRestore();
    }
  });
});

function terminalSession(actions: string[]): TerminalSession {
  return {
    releaseConversationLease: async () => {
      actions.push("release");
    },
    settleIngress: async (status, options) => {
      actions.push(`settle:${status}:${options?.error}`);

      return true;
    },
  };
}
