/// <reference types="vite/client" />
import { convexTest, type TestConvex } from "convex-test";
import { describe, expect, test, vi } from "vitest";
import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import { isStorageOwned } from "../model/uploads";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

interface Conversation {
  t: TestConvex<typeof schema>;
  accountId: Id<"accounts">;
  conversationKey: string;
}

describe("harness checkpoints", () => {
  test("loads what the last save stored and deletes the file it replaced", async (): Promise<void> => {
    const { t, conversationKey } = await conversation();
    const first = await save(t, conversationKey, "first");
    const second = await save(t, conversationKey, "second");

    expect(await load(t, second)).toBe("second");
    expect(await load(t, first)).toBeNull();
    expect(await owned(t, second)).toBe(true);
  });

  test("a save without a checkpoint deletes the stored file", async (): Promise<void> => {
    const { t, conversationKey } = await conversation();
    const checkpointId = await save(t, conversationKey, "first");
    await t.mutation(internal.runtimeIngress.saveHarnessSession, {
      conversationKey: conversationKey,
      ownerEventId: "owner",
      ownerGeneration: 1,
      harnessType: "codex",
      sessionId: "s1",
      resumeState: null,
    });

    expect(await load(t, checkpointId)).toBeNull();
    expect(await storedCheckpoint(t, conversationKey)).toBeUndefined();
  });

  test("takes the save a core before harness-v2 sends during a rollout", async (): Promise<void> => {
    const { t, conversationKey } = await conversation();

    await expect(
      t.mutation(internal.runtimeIngress.saveHarnessSession, {
        conversationKey: conversationKey,
        ownerEventId: "owner",
        ownerGeneration: 1,
        harnessType: "opencode",
        sessionId: "s1",
        resumeState: { id: "s1" },
        afterSequence: 0,
        entries: [],
      }),
    ).resolves.toBeNull();
  });

  test("a stale owner cannot replace the checkpoint, and its file belongs to nobody", async (): Promise<void> => {
    const { t, conversationKey } = await conversation();
    const checkpointId = await save(t, conversationKey, "first");

    await expect(save(t, conversationKey, "stale", 0)).rejects.toThrow(
      "Stale conversation owner generation",
    );
    expect(await storedCheckpoint(t, conversationKey)).toBe(checkpointId);
    const files = await t.run((ctx) =>
      ctx.db.system.query("_storage").collect(),
    );
    const refused = files.filter((file) => file._id !== checkpointId);
    expect(refused).toHaveLength(1);
    expect(await owned(t, refused[0]!._id)).toBe(false);
  });

  test.each(["owner clear", "unfenced clear", "agent", "account"] as const)(
    "%s deletes the file with the session",
    async (kind): Promise<void> => {
      vi.useFakeTimers();
      try {
        const { t, accountId, conversationKey } = await conversation();
        const checkpointId = await save(t, conversationKey, "first");
        const deletions = {
          "owner clear": () =>
            t.mutation(internal.runtimeIngress.clearConversation, {
              conversationKey: conversationKey,
              ownerEventId: "owner",
              ownerGeneration: 1,
            }),
          "unfenced clear": () =>
            t.mutation(internal.runtime.clearConversation, {
              conversationKey: conversationKey,
            }),
          agent: () =>
            t.mutation(internal.runtime.deleteAgentRuntimeData, {
              accountId: accountId,
              agentId: "test-agent",
            }),
          account: () =>
            t.mutation(internal.runtime.deleteAccountRuntimeData, {
              accountId: accountId,
            }),
        };
        await deletions[kind]();
        await t.finishAllScheduledFunctions(vi.runAllTimers);

        expect(await load(t, checkpointId)).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

async function conversation(): Promise<Conversation> {
  const t = convexTest({ schema: schema, modules: modules });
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
  const conversationKey = `acct:${accountId}:agent:test-agent:api:checkpoints`;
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

async function load(
  t: TestConvex<typeof schema>,
  checkpointId: Id<"_storage">,
): Promise<string | null> {
  const sealed = await t.action(internal.harnessCheckpoints.load, {
    checkpointId: checkpointId,
  });

  return sealed && new TextDecoder().decode(sealed);
}

async function owned(
  t: TestConvex<typeof schema>,
  storageId: Id<"_storage">,
): Promise<boolean> {
  return await t.run((ctx) => isStorageOwned(ctx, storageId));
}

async function save(
  t: TestConvex<typeof schema>,
  conversationKey: string,
  sealed: string,
  ownerGeneration: number = 1,
): Promise<Id<"_storage">> {
  await t.action(internal.harnessCheckpoints.save, {
    conversationKey: conversationKey,
    ownerEventId: "owner",
    ownerGeneration: ownerGeneration,
    harnessType: "codex",
    sessionId: "s1",
    machine: "sandbox:s1",
    sealed: new TextEncoder().encode(sealed).buffer,
  });

  const session = await t.query(internal.runtime.getHarnessSession, {
    conversationKey: conversationKey,
  });
  expect(session?.machine).toBe("sandbox:s1");

  return session!.checkpointId!;
}

async function storedCheckpoint(
  t: TestConvex<typeof schema>,
  conversationKey: string,
): Promise<Id<"_storage"> | undefined> {
  const session = await t.query(internal.runtime.getHarnessSession, {
    conversationKey: conversationKey,
  });

  return session?.checkpointId;
}
