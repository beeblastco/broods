/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { sha256Hex } from "../model/accountSecrets";
import schema from "../schema";

const HOUR_MS = 60 * 60 * 1000;
const modules = import.meta.glob("../**/*.ts");
const EMPTY = {
  chatsRead: 1,
  changes: [],
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
};

type T = ReturnType<typeof convexTest>;

test("a dream covers the chats since the last finished one, never a subagent's or its own", async (): Promise<void> => {
  const t = convexTest(schema, modules);
  const ids = await seedAgent(t);
  expect(await t.mutation(internal.agent.dreams.begin, ids)).toBeNull();

  const key = (chat: string): string =>
    `acct:${ids.accountId}:agent:${ids.agentId}:${chat}`;
  await addRun(t, ids, key("api:old"), Date.now() - 20 * 24 * HOUR_MS);
  await addRun(t, ids, key("api:chat-1"), Date.now() - HOUR_MS);
  await addRun(t, ids, key("api:subagent-persistent-x"), Date.now() - HOUR_MS);
  await addRun(t, ids, key("dream:earlier"), Date.now() - HOUR_MS);
  // A scheduled job that inherits a conversation: `cron:<job>-<run>`.
  await addRun(t, ids, key("api:cron:job1-run-1"), Date.now() - HOUR_MS);

  const due = (): Promise<boolean> =>
    t.query(internal.agent.dreams.isDue, { agentId: ids.agentId });
  expect(await due()).toBe(true);
  const setStatus = (status: "active" | "disabled"): Promise<void> =>
    t.run((ctx) => ctx.db.patch(ids.accountId, { status: status }));
  await setStatus("disabled");
  expect(await due()).toBe(false);
  await setStatus("active");
  const first = await t.mutation(internal.agent.dreams.begin, ids);
  expect(first?.conversationKeys).toEqual([key("api:chat-1")]);
  // One at a time: a second start while it runs does nothing.
  expect(await t.mutation(internal.agent.dreams.begin, ids)).toBeNull();

  // A failed night leaves its chats to the next one; a finished night does not.
  await t.mutation(internal.agent.dreams.finish, {
    ...EMPTY,
    dreamId: first!.dreamId,
    status: "failed",
  });
  const second = await t.mutation(internal.agent.dreams.begin, ids);
  expect(second?.conversationKeys).toEqual([key("api:chat-1")]);
  await t.mutation(internal.agent.dreams.finish, {
    ...EMPTY,
    dreamId: second!.dreamId,
    status: "completed",
  });
  expect(await t.mutation(internal.agent.dreams.begin, ids)).toBeNull();
  expect(await due()).toBe(false);

  // Chats that broke three paid dreams are not paid for again.
  const now = Date.now();
  await addRun(t, ids, key("api:chat-2"), now + HOUR_MS);
  for (const night of [1, 2, 3]) {
    await t.run(async (ctx) => {
      await ctx.db.insert("dreams", {
        ...ids,
        ...EMPTY,
        inputTokens: 9,
        status: "failed",
        startedAt: now + night,
      });
    });
  }
  const after = await t.mutation(internal.agent.dreams.begin, ids);
  expect(after?.since).toBe(now + 1);
});

test("only the newest dream that changed memory can be undone, once", async (): Promise<void> => {
  const t = convexTest(schema, modules);
  const ids = await seedAgent(t);
  const workspaceId = await t.run(async (ctx) =>
    ctx.db.insert("workspaceConfigs", {
      accountId: ids.accountId,
      name: "notes",
      config: { storage: { provider: "s3" } },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }),
  );
  const file = {
    workspaceId: workspaceId,
    namespace: "ns",
    file: "a.md",
    after: "new",
  };
  const night = async (): Promise<Id<"dreams">> => {
    const dreamId = await t.run(async (ctx) =>
      ctx.db.insert("dreams", {
        ...ids,
        status: "running",
        startedAt: Date.now(),
        chatsRead: 0,
        changes: [],
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
      }),
    );
    await t.mutation(internal.agent.dreams.saveFiles, {
      dreamId: dreamId,
      files: [file],
    });
    expect(await filesOf(dreamId)).toBeNull();
    await t.mutation(internal.agent.dreams.finish, {
      ...EMPTY,
      dreamId: dreamId,
      status: "completed",
      changes: [{ kind: "learned", title: "Fact", note: "A fact." }],
    });

    return dreamId;
  };
  const filesOf = (dreamId: string): Promise<unknown> =>
    t.query(internal.agent.dreams.filesToUndo, {
      accountId: ids.accountId,
      dreamId: dreamId,
    });

  const first = await night();
  const second = await night();
  expect(await filesOf(first)).toBeNull();
  expect(await filesOf(second)).toEqual([file]);

  await t.mutation(internal.agent.dreams.markUndone, {
    dreamId: second,
    actor: { kind: "admin" },
  });
  expect(await filesOf(second)).toBeNull();
  const [newest] = await t.query(internal.agent.dreams.list, ids);
  expect(newest).toMatchObject({ canUndo: false, chatsRead: 1 });
  expect(newest?.undoneAt).toBeDefined();
});

test("a dream that changed a workspace in the trash is not undone, and keeps its copies", async (): Promise<void> => {
  vi.stubEnv("BROODS_ACCOUNT_MANAGE_URL", "http://core.test");
  vi.stubEnv("SERVICE_AUTH_SECRET", "test");
  const core = vi.fn(async (): Promise<Response> =>
    Response.json({ undone: true }),
  );
  vi.stubGlobal("fetch", core);
  try {
    const t = convexTest(schema, modules);
    const ids = await seedAgent(t);
    const now = Date.now();
    const { workspaceId, dreamId } = await t.run(async (ctx) => {
      await ctx.db.patch(ids.accountId, {
        secretHash: await sha256Hex("bask_dreams"),
      });
      const workspaceId = await ctx.db.insert("workspaceConfigs", {
        accountId: ids.accountId,
        name: "notes",
        config: { storage: { provider: "s3" } },
        createdAt: now,
        updatedAt: now,
        deletedAt: now,
      });
      const dreamId = await ctx.db.insert("dreams", {
        ...ids,
        ...EMPTY,
        status: "completed",
        startedAt: now,
        finishedAt: now,
        changes: [{ kind: "removed", title: "Fact", note: "Old." }],
      });
      await ctx.db.insert("dreamFiles", {
        accountId: ids.accountId,
        dreamId: dreamId,
        workspaceId: workspaceId,
        namespace: "ns",
        file: "a.md",
        before: "old",
      });

      return { workspaceId: workspaceId, dreamId: dreamId };
    });
    const undo = async (): Promise<{ status: number; body: string }> => {
      const response = await t.fetch(
        `/v1/agents/${ids.agentId}/dreams/${dreamId}/undo`,
        {
          method: "POST",
          headers: { Authorization: "Bearer bask_dreams" },
        },
      );

      return { status: response.status, body: await response.text() };
    };

    const refused = await undo();
    expect(refused.status).toBe(409);
    expect(refused.body).toContain("notes is in the trash: restore it first");
    expect(core).not.toHaveBeenCalled();

    await t.run((ctx) => ctx.db.patch(workspaceId, { deletedAt: undefined }));
    expect((await undo()).status).toBe(200);
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});

async function seedAgent(
  t: T,
): Promise<{ accountId: Id<"accounts">; agentId: Id<"agents"> }> {
  return await t.run(async (ctx) => {
    const now = Date.now();
    const orgId = await ctx.db.insert("orgs", {
      name: "Dream org",
      slug: "dream-org",
      ownerAuthId: "auth_dream",
      plan: "free",
      createdAt: now,
    });
    const accountId = await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "dream",
      secretHash: "hash",
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    const agentId = await ctx.db.insert("agents", {
      accountId: accountId,
      name: "support",
      dreaming: true,
      createdAt: now,
      updatedAt: now,
    });

    return { accountId: accountId, agentId: agentId };
  });
}

async function addRun(
  t: T,
  ids: { accountId: Id<"accounts">; agentId: Id<"agents"> },
  conversationKey: string,
  finishedAt: number,
): Promise<void> {
  await t.run(async (ctx) => {
    await ctx.db.insert("taskUsage", {
      ...ids,
      endpointId: "",
      conversationKey: conversationKey,
      taskId: `task-${conversationKey}`,
      modelProvider: "anthropic",
      modelId: "m",
      finishedAt: finishedAt,
      durationMs: 1,
      status: "completed",
      inputTokens: 1,
      outputTokens: 1,
      reasoningTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 2,
      runtimeKind: "container",
      runtimeWallMs: 1,
      runtimeMemoryMb: 1,
      sandboxUsage: [],
      stepCount: 1,
      toolCallCount: 0,
    });
  });
}
