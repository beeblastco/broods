/// <reference types="vite/client" />
import { convexTest, type TestConvex } from "convex-test";
import { describe, expect, test, vi } from "vitest";
import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");
const BIG_ENTRY = "x".repeat(500 * 1_024);
const OWNER = { ownerEventId: "owner", ownerGeneration: 1 };

interface Conversation {
  t: TestConvex<typeof schema>;
  accountId: Id<"accounts">;
  conversationKey: string;
}

// Nothing writes these rows any more; the ones older Pi sessions left must still go.
describe("harness session entries inside Convex transaction limits", () => {
  test("the owner's clear deletes 20 MB of entries in bounded batches", async (): Promise<void> => {
    const { t, conversationKey } = await conversation();
    await seed(t, conversationKey, "s1", 40, BIG_ENTRY);

    let more = true;
    while (more) {
      more = (
        await t.mutation(internal.runtimeIngress.clearConversation, {
          conversationKey: conversationKey,
          ...OWNER,
        })
      ).hasMore;
    }
    expect(await entryCount(t, conversationKey)).toBe(0);
  });

  test("the unfenced clear deletes 20 MB of entries in bounded batches", async (): Promise<void> => {
    const { t, conversationKey } = await conversation();
    await seed(t, conversationKey, "s1", 40, BIG_ENTRY);

    let more = true;
    while (more) {
      more = (
        await t.mutation(internal.runtime.clearConversation, {
          conversationKey: conversationKey,
        })
      ).hasMore;
    }
    expect(await entryCount(t, conversationKey)).toBe(0);
  });

  test("agent deletion removes 20 MB of entries in bounded batches", async (): Promise<void> => {
    vi.useFakeTimers();
    try {
      const { t, accountId, conversationKey } = await conversation();
      await seed(t, conversationKey, "s1", 40, BIG_ENTRY);

      await t.mutation(internal.runtime.deleteAgentRuntimeData, {
        accountId: accountId,
        agentId: "test-agent",
      });
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect(await entryCount(t, conversationKey)).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("account runtime deletion removes 20 MB of entries in bounded batches", async (): Promise<void> => {
    const { t, accountId, conversationKey } = await conversation();
    await seed(t, conversationKey, "s1", 40, BIG_ENTRY);

    let deleted = 1;
    while (deleted > 0) {
      deleted = (
        await t.mutation(internal.runtime.deleteAccountRuntimeData, {
          accountId: accountId,
        })
      ).totalDeleted;
    }
    expect(await entryCount(t, conversationKey)).toBe(0);
  });

  test("the account cascade removes 20 MB of entries in bounded batches", async (): Promise<void> => {
    const { t, accountId, conversationKey } = await conversation();
    await seed(t, conversationKey, "s1", 40, BIG_ENTRY);

    while (
      !(await t.mutation(internal.account.accounts.removeBatch, {
        accountId: accountId,
      }))
    ) {
      continue;
    }
    expect(await entryCount(t, conversationKey)).toBe(0);
  });

  test("the next save prunes the entries its chat still has", async (): Promise<void> => {
    vi.useFakeTimers();
    try {
      const { t, conversationKey } = await conversation();
      for (const sessionId of ["s1", "s2"]) {
        await t.mutation(internal.runtimeIngress.saveHarnessSession, {
          conversationKey: conversationKey,
          ...OWNER,
          harnessType: "pi",
          sessionId: sessionId,
          resumeState: null,
        });
        if (sessionId === "s1") await seed(t, conversationKey, "s1", 300, "{}");
      }
      await t.finishAllScheduledFunctions(vi.runAllTimers);

      expect(await entryCount(t, conversationKey)).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

async function conversation(): Promise<Conversation> {
  const t = convexTest({
    schema: schema,
    modules: modules,
    transactionLimits: true,
  });
  const now = Date.now();
  const accountId = await t.run(
    async (ctx) =>
      await ctx.db.insert("accounts", {
        orgId: `org-${crypto.randomUUID()}`,
        username: `user-${crypto.randomUUID()}`,
        secretHash: crypto.randomUUID(),
        status: "active",
        createdAt: now,
        updatedAt: now,
      }),
  );
  const conversationKey = `acct:${accountId}:agent:test-agent:api:entries`;
  await t.mutation(internal.runtimeIngress.accept, {
    accountId: accountId,
    agentId: "test-agent",
    conversationKey: conversationKey,
    eventId: "owner",
    runId: "run_owner",
    idempotencyKey: "owner",
    payloadDigest: "digest:owner",
    events: [{ role: "user", content: "owner" }],
    delivery: {
      kind: "async",
      publicEventId: "owner",
      publicConversationKey: conversationKey,
      statusUrl: "https://example.test/v1/runs/run_owner",
    },
    requestedMode: "reject",
    sizeBytes: 32,
    leaseTtlMs: 60_000,
    envelopeTtlMs: 60_000,
    statusTtlMs: 7 * 24 * 60 * 60 * 1000,
    maxQueuedCount: 100,
    maxQueuedBytes: 1024 * 1024,
  });

  return { t: t, accountId: accountId, conversationKey: conversationKey };
}

async function entryCount(
  t: TestConvex<typeof schema>,
  conversationKey: string,
): Promise<number> {
  let count = 0;
  let cursor: string | null = null;
  for (;;) {
    const page: { count: number; next: string | null } = await t.run(
      async (ctx) => {
        const rows = await ctx.db
          .query("runtimeHarnessSessionEntries")
          .withIndex("by_conversationKey_and_sessionId_and_sequence", (q) =>
            q.eq("conversationKey", conversationKey),
          )
          .paginate({ cursor: cursor, numItems: 10 });

        return {
          count: rows.page.length,
          next: rows.isDone ? null : rows.continueCursor,
        };
      },
    );
    count += page.count;
    if (page.next === null) return count;
    cursor = page.next;
  }
}

// Written straight to the table, a few rows per transaction, as many turns would.
async function seed(
  t: TestConvex<typeof schema>,
  conversationKey: string,
  sessionId: string,
  count: number,
  entry: string,
): Promise<void> {
  const accountId = conversationKey.split(":")[1] as Id<"accounts">;
  const perTransaction = entry.length > 1_024 ? 5 : 200;
  for (let start = 0; start < count; start += perTransaction) {
    await t.run(async (ctx) => {
      for (
        let index = start;
        index < Math.min(count, start + perTransaction);
        index += 1
      ) {
        await ctx.db.insert("runtimeHarnessSessionEntries", {
          accountId: accountId,
          conversationKey: conversationKey,
          sessionId: sessionId,
          sequence: 1_000 + index,
          entryId: `seed-${index}`,
          version: 3,
          entry: entry,
        });
      }
    });
  }
}
