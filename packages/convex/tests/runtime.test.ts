/// <reference types="vite/client" />
import { convexTest, type TestConvex } from "convex-test";
import { describe, expect, test } from "vitest";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import {
  asyncToolResultDedupeKey,
  subagentResultDedupeKey,
} from "../model/subagentResults";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

function runtimeTest(): TestConvex<typeof schema> {
  return convexTest(schema, modules);
}

async function createActiveAccount(
  t: ReturnType<typeof runtimeTest>,
): Promise<Id<"accounts">> {
  const now = Date.now();

  return await t.run(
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
}

function conversationKeyFor(accountId: string): string {
  return `acct:${accountId}:agent:test-agent:api:test-conversation`;
}

describe("runtime persistence", () => {
  test("event claims are atomic", async () => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    expect(
      await t.mutation(internal.runtime.claimEvent, {
        accountId: accountId,
        key: `acct:${accountId}:event`,
        ttlSeconds: 60,
      }),
    ).toBe(true);
    expect(
      await t.mutation(internal.runtime.claimEvent, {
        accountId: accountId,
        key: `acct:${accountId}:event`,
        ttlSeconds: 60,
      }),
    ).toBe(false);
  });

  test("a limited claim is taken up to its limit", async (): Promise<void> => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    const claim = async (): Promise<boolean> =>
      await t.mutation(internal.runtime.claimEvent, {
        accountId: accountId,
        key: "message-turns:root",
        ttlSeconds: 60,
        limit: 2,
      });

    expect([await claim(), await claim(), await claim()]).toEqual([
      true,
      true,
      false,
    ]);
    // A use that started nothing is given back.
    await t.mutation(internal.runtime.releaseClaim, {
      accountId: accountId,
      key: "message-turns:root",
    });
    expect([await claim(), await claim()]).toEqual([true, false]);
  });

  test("orders conversation events", async () => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    const conversationKey = conversationKeyFor(accountId);
    await t.mutation(internal.runtime.appendConversationEvent, {
      conversationKey: conversationKey,
      events: [{ cursor: "002", event: { message: "two" } }],
    });
    await t.mutation(internal.runtime.appendConversationEvent, {
      conversationKey: conversationKey,
      events: [{ cursor: "001", event: { message: "one" } }],
    });
    expect(
      await t.query(internal.runtime.listConversationEvents, {
        conversationKey: conversationKey,
      }),
    ).toEqual({
      page: [
        { cursor: "001", event: { message: "one" } },
        { cursor: "002", event: { message: "two" } },
      ],
      isDone: true,
      continueCursor: null,
    });
  });

  test("pages across the conversation boundary without dropping later events", async () => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    const conversationKey = conversationKeyFor(accountId);
    await t.run(async (ctx) => {
      for (let index = 0; index < 513; index += 1) {
        await ctx.db.insert("runtimeConversationEvents", {
          accountId: accountId,
          conversationKey: conversationKey,
          cursor: String(index).padStart(4, "0"),
          event:
            index === 512
              ? { role: "system", content: "later compaction summary" }
              : { index: index },
        });
      }
    });

    // Small rows fill a page to the row cap in one trip.
    const first = await t.query(internal.runtime.listConversationEvents, {
      conversationKey: conversationKey,
    });
    expect(first.page).toHaveLength(512);
    expect(first).toMatchObject({
      isDone: false,
      continueCursor: "0511",
    });
    const second = await t.query(internal.runtime.listConversationEvents, {
      conversationKey: conversationKey,
      afterCursor: first.continueCursor ?? undefined,
    });
    expect(second).toEqual({
      page: [
        {
          cursor: "0512",
          event: { role: "system", content: "later compaction summary" },
        },
      ],
      isDone: true,
      continueCursor: null,
    });
  });

  test("starts a long conversation at its latest compaction summary in one read", async () => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    const conversationKey = conversationKeyFor(accountId);
    const summary = (text: string): unknown => ({
      message: { role: "system", content: `<summary>${text}` },
    });
    await t.run(async (ctx) => {
      for (let index = 0; index < 1_200; index += 1) {
        await ctx.db.insert("runtimeConversationEvents", {
          accountId: accountId,
          conversationKey: conversationKey,
          cursor: String(index).padStart(4, "0"),
          event:
            index === 300
              ? summary("old")
              : index === 1_197
                ? summary("latest")
                : { message: { role: "user", content: `turn ${index}` } },
        });
      }
    });

    const page = await t.query(internal.runtime.listConversationEvents, {
      conversationKey: conversationKey,
      fromSystemPrefix: "<summary>",
    });
    expect(page.page.map((row): string => row.cursor)).toEqual([
      "1197",
      "1198",
      "1199",
    ]);
    expect(page).toMatchObject({ isDone: true, continueCursor: null });
  });

  test("pages a conversation with no summary backward to its first row", async () => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    const conversationKey = conversationKeyFor(accountId);
    await t.run(async (ctx) => {
      for (let index = 0; index < 600; index += 1) {
        await ctx.db.insert("runtimeConversationEvents", {
          accountId: accountId,
          conversationKey: conversationKey,
          cursor: String(index).padStart(4, "0"),
          event: { message: { role: "user", content: `turn ${index}` } },
        });
      }
    });

    const newest = await t.query(internal.runtime.listConversationEvents, {
      conversationKey: conversationKey,
      fromSystemPrefix: "<summary>",
    });
    expect(newest.page).toHaveLength(512);
    expect(newest.page.at(0)?.cursor).toBe("0088");
    expect(newest.page.at(-1)?.cursor).toBe("0599");
    expect(newest).toMatchObject({ isDone: false, continueCursor: "0088" });
    const oldest = await t.query(internal.runtime.listConversationEvents, {
      conversationKey: conversationKey,
      beforeCursor: newest.continueCursor ?? undefined,
      fromSystemPrefix: "<summary>",
    });
    expect(oldest.page.map((row): string => row.cursor)).toEqual(
      Array.from({ length: 88 }, (_, index) => String(index).padStart(4, "0")),
    );
    expect(oldest).toMatchObject({ isDone: true, continueCursor: null });
  });

  test("reads back to the newest row of a role, or only one role's rows", async () => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    const conversationKey = conversationKeyFor(accountId);
    const roles = ["system", "user", "system", "assistant", "user", "system"];
    await t.run(async (ctx) => {
      for (const [index, role] of [
        "user",
        ...roles,
        "assistant",
        "system",
        "user",
      ].entries()) {
        await ctx.db.insert("runtimeConversationEvents", {
          accountId: accountId,
          conversationKey: conversationKey,
          cursor: String(index).padStart(2, "0"),
          event: {
            message: {
              role: role,
              content: index === 1 ? "<summary>" : `row ${index}`,
            },
          },
        });
      }
    });
    const read = async (args: {
      beforeCursor?: string;
      role?: "system";
      stopAtRole?: "assistant" | "user";
    }): Promise<string[]> =>
      (
        await t.query(internal.runtime.listConversationEvents, {
          conversationKey: conversationKey,
          fromSystemPrefix: "<summary>",
          ...args,
        })
      ).page.map((row): string => row.cursor);

    expect(await read({ stopAtRole: "assistant" })).toEqual(["07", "08", "09"]);
    expect(await read({ beforeCursor: "07", stopAtRole: "user" })).toEqual([
      "05",
      "06",
    ]);
    // Only system rows, still none past the latest summary.
    expect(await read({ role: "system" })).toEqual(["01", "03", "06", "08"]);
  });

  test("splits fat rows by bytes without skipping or repeating one", async () => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    const conversationKey = conversationKeyFor(accountId);
    const cursors = ["001", "002", "003", "004", "005", "006", "007"];
    await t.run(async (ctx) => {
      for (const cursor of cursors) {
        await ctx.db.insert("runtimeConversationEvents", {
          accountId: accountId,
          conversationKey: conversationKey,
          cursor: cursor,
          event: { output: "x".repeat(900 * 1_024) },
        });
      }
    });

    // Five 900 KiB rows pass the 4 MiB budget; the row cap is nowhere near.
    const first = await t.query(internal.runtime.listConversationEvents, {
      conversationKey: conversationKey,
    });
    expect(first.page.map((row): string => row.cursor)).toEqual(
      cursors.slice(0, 5),
    );
    expect(first).toMatchObject({ isDone: false, continueCursor: "005" });
    const second = await t.query(internal.runtime.listConversationEvents, {
      conversationKey: conversationKey,
      afterCursor: first.continueCursor ?? undefined,
    });
    expect(second.page.map((row): string => row.cursor)).toEqual(
      cursors.slice(5),
    );
    expect(second).toMatchObject({ isDone: true, continueCursor: null });
  });

  test("rejects a harness checkpoint stored under another account", async () => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    const otherAccountId = await createActiveAccount(t);
    const conversationKey = conversationKeyFor(accountId);
    await t.run(async (ctx) => {
      await ctx.db.insert("runtimeHarnessSessions", {
        accountId: otherAccountId,
        conversationKey: conversationKey,
        harnessType: "pi",
        sessionId: "foreign-session",
        resumeState: {
          type: "resume-session",
          harnessId: "pi",
          specificationVersion: "harness-v1",
          data: {},
        },
        updatedAt: Date.now(),
      });
    });

    await expect(
      t.query(internal.runtime.getHarnessSession, {
        conversationKey: conversationKey,
      }),
    ).rejects.toThrow(
      "Harness session does not belong to conversation account",
    );
  });

  test("reports whether a bounded conversation clear has more events", async () => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    const conversationKey = conversationKeyFor(accountId);
    await t.run(async (ctx) => {
      for (let index = 0; index < 101; index += 1) {
        await ctx.db.insert("runtimeConversationEvents", {
          accountId: accountId,
          conversationKey: conversationKey,
          cursor: String(index).padStart(3, "0"),
          event: { index: index },
        });
      }
    });

    expect(
      await t.mutation(internal.runtime.clearConversation, {
        conversationKey: conversationKey,
      }),
    ).toEqual({ deleted: 100, hasMore: true });
    expect(
      await t.mutation(internal.runtime.clearConversation, {
        conversationKey: conversationKey,
      }),
    ).toEqual({ deleted: 1, hasMore: false });
  });

  test("keeps who started the launching run on async tool and subagent rows", async (): Promise<void> => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    const chain = [
      { kind: "user" as const, id: "user_01", channel: "mcp" },
      { kind: "api" as const, keyKind: "account" as const },
    ];
    await t.mutation(internal.runtime.createAsyncToolResult, {
      resultId: "result-chain",
      parentEventId: `acct:${accountId}:parent`,
      conversationKey: conversationKeyFor(accountId),
      toolName: "bash",
      toolCallId: "call-1",
      input: {},
      principalChain: chain,
    });
    await t.mutation(internal.runtime.createAsyncAgentResult, {
      eventId: "child-chain",
      conversationKey: conversationKeyFor(accountId),
      subagent: {
        parentConversationKey: conversationKeyFor(accountId),
        parentPrincipalChain: chain,
      },
    });

    expect(
      await t.query(internal.runtime.getAsyncToolResult, {
        resultId: "result-chain",
      }),
    ).toMatchObject({ principalChain: chain });
    expect(
      await t.query(internal.runtime.getAsyncAgentResult, {
        eventId: "child-chain",
      }),
    ).toMatchObject({ subagent: { parentPrincipalChain: chain } });
    await expect(
      t.mutation(internal.runtime.createAsyncToolResult, {
        resultId: "result-bad-chain",
        parentEventId: `acct:${accountId}:parent`,
        conversationKey: conversationKeyFor(accountId),
        toolName: "bash",
        toolCallId: "call-2",
        input: {},
        principalChain: [{ kind: "user", name: "no id" }] as never,
      }),
    ).rejects.toThrow();
  });

  test("marking an async tool row stored moves a finished row and leaves a running one", async (): Promise<void> => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    await t.mutation(internal.runtime.createAsyncToolResult, {
      resultId: "result-handback",
      parentEventId: `acct:${accountId}:parent`,
      conversationKey: conversationKeyFor(accountId),
      toolName: "bash",
      toolCallId: "call-1",
      input: {},
    });
    await t.mutation(internal.runtime.markAsyncToolHandback, {
      resultId: "result-handback",
      handback: "stored",
    });
    const running = await t.query(internal.runtime.getAsyncToolResult, {
      resultId: "result-handback",
    });
    expect(running).toMatchObject({ status: "processing" });
    expect(running).not.toHaveProperty("handback");

    await t.mutation(internal.runtime.updateAsyncToolResult, {
      resultId: "result-handback",
      status: "completed",
      response: { ok: true },
      onlyWhenProcessing: true,
    });
    await t.mutation(internal.runtime.markAsyncToolHandback, {
      resultId: "result-handback",
      handback: "stored",
    });
    expect(
      await t.query(internal.runtime.getAsyncToolResult, {
        resultId: "result-handback",
      }),
    ).toMatchObject({
      status: "completed",
      response: { ok: true },
      handback: "stored",
    });
    // Stored is final: a later detach does not reopen it.
    await t.mutation(internal.runtime.markAsyncToolHandback, {
      resultId: "result-handback",
      handback: "detached",
    });
    expect(
      await t.query(internal.runtime.getAsyncToolResult, {
        resultId: "result-handback",
      }),
    ).toMatchObject({ handback: "stored" });
  });

  test("a finished async tool row is pending until the parent's append stores it", async (): Promise<void> => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    const conversationKey = conversationKeyFor(accountId);
    const row = async (
      resultId: string,
    ): Promise<{ handback?: string } | null> =>
      await t.query(internal.runtime.getAsyncToolResult, {
        resultId: resultId,
      });
    for (const resultId of ["tool-stored", "tool-detached"]) {
      await t.mutation(internal.runtime.createAsyncToolResult, {
        resultId: resultId,
        parentEventId: `acct:${accountId}:parent`,
        conversationKey: conversationKey,
        toolName: "lookup",
        toolCallId: `call-${resultId}`,
        input: {},
      });
      expect(await row(resultId)).not.toHaveProperty("handback");
      await t.mutation(internal.runtime.updateAsyncToolResult, {
        resultId: resultId,
        status: resultId === "tool-stored" ? "completed" : "failed",
        ...(resultId === "tool-stored"
          ? { response: "answer" }
          : { error: "boom" }),
        onlyWhenProcessing: true,
      });
      // The run that started it owes the result its write.
      expect(await row(resultId)).toMatchObject({ handback: "pending" });
    }

    await t.mutation(internal.runtime.appendConversationEvent, {
      conversationKey: conversationKey,
      events: [
        {
          cursor: "001",
          dedupeKey: asyncToolResultDedupeKey("tool-stored", "completed"),
          event: { role: "user", content: "async tool result" },
        },
      ],
    });
    expect(await row("tool-stored")).toMatchObject({
      handback: "stored",
    });
    // The failed write of the other one detaches it, and the sweep owns it.
    await t.mutation(internal.runtime.markAsyncToolHandback, {
      resultId: "tool-detached",
      handback: "detached",
    });
    expect(await row("tool-detached")).toMatchObject({
      handback: "detached",
    });
  });

  test("lists pending and detached async tool results in their own windows, of active accounts only", async (): Promise<void> => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    const disabledId = await createActiveAccount(t);
    const rows: Array<[string, Id<"accounts">]> = [
      ["running", accountId],
      ["pending", accountId],
      ["detached", accountId],
      ["stored", accountId],
      ["disabled", disabledId],
    ];
    for (const [resultId, owner] of rows) {
      await t.mutation(internal.runtime.createAsyncToolResult, {
        resultId: resultId,
        parentEventId: `acct:${owner}:parent`,
        conversationKey: conversationKeyFor(owner),
        toolName: "lookup",
        toolCallId: `call-${resultId}`,
        input: {},
      });
    }
    for (const resultId of ["pending", "detached", "stored", "disabled"]) {
      await t.mutation(internal.runtime.updateAsyncToolResult, {
        resultId: resultId,
        status: "completed",
        response: "answer",
        onlyWhenProcessing: true,
      });
    }
    for (const resultId of ["detached", "disabled"]) {
      await t.mutation(internal.runtime.markAsyncToolHandback, {
        resultId: resultId,
        handback: "detached",
      });
    }
    await t.mutation(internal.runtime.markAsyncToolHandback, {
      resultId: "stored",
      handback: "stored",
    });
    // No resume of a disabled account's row can be admitted.
    await t.run(
      async (ctx) =>
        await ctx.db.patch(disabledId, {
          status: "disabled",
          updatedAt: Date.now(),
        }),
    );
    const listed = async (
      handback: "pending" | "detached",
      status: "completed" | "failed" | "processing",
      updatedBefore: number,
    ): Promise<string[]> => {
      const result = await t.query(internal.runtime.listOwedAsyncToolResults, {
        handback: handback,
        status: status,
        updatedAfter: new Date(Date.now() - 60_000).toISOString(),
        updatedBefore: new Date(updatedBefore).toISOString(),
        cursor: null,
      });
      expect(result.isDone).toBe(true);

      return result.page.map((row) => row.resultId);
    };
    const soon = Date.now() + 60_000;

    expect(await listed("pending", "completed", soon)).toEqual(["pending"]);
    expect(await listed("detached", "completed", soon)).toEqual(["detached"]);
    expect(await listed("pending", "failed", soon)).toEqual([]);
    // A running row has no hand-back yet: its settle is what sets it.
    expect(await listed("pending", "processing", soon)).toEqual([]);
    // Nothing written inside the grace before `updatedBefore` yet.
    expect(await listed("pending", "completed", Date.now() - 30_000)).toEqual(
      [],
    );
  });

  test("lists detached and pending subagent results in their own windows, of active accounts only", async (): Promise<void> => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    const disabledId = await createActiveAccount(t);
    const rows: Array<[string, Id<"accounts">]> = [
      ["running", accountId],
      ["orphan", accountId],
      ["detached", accountId],
      ["stored", accountId],
      ["in-turn", accountId],
      ["disabled", disabledId],
    ];
    for (const [eventId, owner] of rows) {
      await t.mutation(internal.runtime.createAsyncAgentResult, {
        eventId: eventId,
        conversationKey: conversationKeyFor(owner),
        subagent: { parentConversationKey: conversationKeyFor(owner) },
      });
    }
    for (const eventId of ["running", "detached", "stored", "disabled"]) {
      await t.mutation(internal.runtime.markAsyncAgentHandback, {
        eventId: eventId,
        handback: "detached",
      });
    }
    for (const eventId of ["detached", "stored", "in-turn", "disabled"]) {
      await t.mutation(internal.runtime.updateAsyncAgentResult, {
        eventId: eventId,
        status: "completed",
        response: "answer",
      });
    }
    // Only a finished row can be stored.
    for (const eventId of ["running", "stored"]) {
      await t.mutation(internal.runtime.markAsyncAgentHandback, {
        eventId: eventId,
        handback: "stored",
      });
    }
    // No resume of a disabled account's row can be admitted.
    await t.run(
      async (ctx) =>
        await ctx.db.patch(disabledId, {
          status: "disabled",
          updatedAt: Date.now(),
        }),
    );
    const listed = async (
      handback: "pending" | "detached",
      status: "completed" | "processing",
      updatedBefore: number,
    ): Promise<string[]> => {
      const result = await t.query(internal.runtime.listOwedAsyncAgentResults, {
        handback: handback,
        status: status,
        updatedAfter: new Date(Date.now() - 60_000).toISOString(),
        updatedBefore: new Date(updatedBefore).toISOString(),
        cursor: null,
      });
      expect(result.isDone).toBe(true);

      return result.page.map((row) => row.eventId);
    };
    const soon = Date.now() + 60_000;

    expect(await listed("detached", "completed", soon)).toEqual(["detached"]);
    expect(await listed("detached", "processing", soon)).toEqual(["running"]);
    // A finished row no run detached is the parent's until it stores it.
    expect(await listed("pending", "completed", soon)).toEqual(["in-turn"]);
    // A child still running whose parent never detached it: once past the
    // bound, it died with its pod and so did the parent's run.
    expect(await listed("pending", "processing", soon)).toEqual(["orphan"]);
    // Nothing written inside the grace before `updatedBefore` yet.
    expect(await listed("detached", "completed", Date.now() - 30_000)).toEqual(
      [],
    );
  });

  test("the sweep fails a dead child and detaches it in one write, never a stored one", async (): Promise<void> => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    const conversationKey = conversationKeyFor(accountId);
    const row = async (
      eventId: string,
    ): Promise<{ status: string; handback?: string } | null> =>
      await t.query(internal.runtime.getAsyncAgentResult, {
        eventId: eventId,
      });
    for (const eventId of ["dead", "told"]) {
      await t.mutation(internal.runtime.createAsyncAgentResult, {
        eventId: eventId,
        conversationKey: `acct:${accountId}:agent:child:api:${eventId}`,
        subagent: { parentConversationKey: conversationKey },
      });
    }
    // A result already handed back as stored stays stored, whatever the sweep says.
    await t.mutation(internal.runtime.updateAsyncAgentResult, {
      eventId: "told",
      status: "completed",
      response: "answer",
    });
    await t.mutation(internal.runtime.markAsyncAgentHandback, {
      eventId: "told",
      handback: "stored",
    });
    for (const eventId of ["dead", "told"]) {
      await t.mutation(internal.runtime.updateAsyncAgentResult, {
        eventId: eventId,
        status: "failed",
        error: "restarted",
        handback: "detached",
      });
    }

    expect(await row("dead")).toMatchObject({
      status: "failed",
      handback: "detached",
    });
    expect(await row("told")).toMatchObject({
      status: "failed",
      handback: "stored",
    });
  });

  test("a finished subagent result starts pending and the parent's append stores it", async (): Promise<void> => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    const conversationKey = conversationKeyFor(accountId);
    const row = async (
      eventId: string,
    ): Promise<{ handback?: string } | null> =>
      await t.query(internal.runtime.getAsyncAgentResult, {
        eventId: eventId,
      });
    for (const eventId of ["child", "plain"]) {
      await t.mutation(internal.runtime.createAsyncAgentResult, {
        eventId: eventId,
        conversationKey: `acct:${accountId}:agent:child:api:${eventId}`,
        ...(eventId === "child"
          ? { subagent: { parentConversationKey: conversationKey } }
          : {}),
      });
      // Owed from the start: a child whose parent dies before any detach is
      // the sweep's, not unseen until it expires.
      if (eventId === "child") {
        expect(await row("child")).toMatchObject({
          status: "processing",
          handback: "pending",
        });
      }
      await t.mutation(internal.runtime.updateAsyncAgentResult, {
        eventId: eventId,
        status: "completed",
        response: "answer",
      });
    }

    expect(await row("child")).toMatchObject({ handback: "pending" });
    // Only a subagent's row is owed to a parent.
    expect(await row("plain")).not.toHaveProperty("handback");

    // A running notice is not the result.
    await t.mutation(internal.runtime.appendConversationEvent, {
      conversationKey: conversationKey,
      events: [
        {
          cursor: "001",
          dedupeKey: subagentResultDedupeKey("child", "running"),
          event: { role: "user", content: "still working" },
        },
      ],
    });
    expect(await row("child")).toMatchObject({ handback: "pending" });

    await t.mutation(internal.runtime.appendConversationEvent, {
      conversationKey: conversationKey,
      events: [
        {
          cursor: "002",
          dedupeKey: subagentResultDedupeKey("child", "completed"),
          event: { role: "user", content: "subagent result" },
        },
      ],
    });
    expect(await row("child")).toMatchObject({
      handback: "stored",
    });
    // Stored is final: a later detach does not reopen it.
    await t.mutation(internal.runtime.markAsyncAgentHandback, {
      eventId: "child",
      handback: "detached",
    });
    expect(await row("child")).toMatchObject({
      handback: "stored",
    });
  });

  test("the answer of a child that saves no history stores the results it read, of its own conversation only", async (): Promise<void> => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    const childKey = `acct:${accountId}:agent:child:api:subagent-1`;
    for (const [resultId, conversationKey] of [
      ["result-read", childKey],
      ["result-unread", childKey],
      ["result-foreign", conversationKeyFor(accountId)],
    ] as const) {
      await t.mutation(internal.runtime.createAsyncToolResult, {
        resultId: resultId,
        parentEventId: `acct:${accountId}:parent`,
        conversationKey: conversationKey,
        toolName: "bash",
        toolCallId: `call-${resultId}`,
        input: {},
      });
      await t.mutation(internal.runtime.updateAsyncToolResult, {
        resultId: resultId,
        status: "completed",
        response: { ok: true },
        onlyWhenProcessing: true,
      });
    }
    await t.mutation(internal.runtime.createAsyncAgentResult, {
      eventId: "child",
      conversationKey: childKey,
      subagent: { parentConversationKey: conversationKeyFor(accountId) },
    });

    await t.mutation(internal.runtime.updateAsyncAgentResult, {
      eventId: "child",
      status: "completed",
      response: "answer",
      toolResultIds: ["result-read", "result-foreign", "result-missing"],
    });

    const handback = async (resultId: string): Promise<string | undefined> =>
      (
        await t.query(internal.runtime.getAsyncToolResult, {
          resultId: resultId,
        })
      )?.handback;
    expect(await handback("result-read")).toBe("stored");
    expect(await handback("result-unread")).toBe("pending");
    expect(await handback("result-foreign")).toBe("pending");
  });

  test("a subagent's message to its parent keeps its text and the parent's append stores it", async (): Promise<void> => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    const conversationKey = conversationKeyFor(accountId);
    await t.mutation(internal.runtime.createAsyncAgentResult, {
      eventId: "child",
      conversationKey: `acct:${accountId}:agent:child:api:child`,
      subagent: { parentConversationKey: conversationKey },
    });
    await t.mutation(internal.runtime.updateAsyncAgentResult, {
      eventId: "child",
      status: "awaiting_input",
      question: "Which region?",
    });
    const row = async (): Promise<{
      status?: string;
      question?: string;
      handback?: string;
    } | null> =>
      await t.query(internal.runtime.getAsyncAgentResult, { eventId: "child" });
    expect(await row()).toMatchObject({
      status: "awaiting_input",
      question: "Which region?",
      handback: "pending",
    });

    await t.mutation(internal.runtime.appendConversationEvent, {
      conversationKey: conversationKey,
      events: [
        {
          cursor: "001",
          dedupeKey: subagentResultDedupeKey("child", "awaiting_input"),
          event: { role: "user", content: "subagent question" },
        },
      ],
    });
    expect(await row()).toMatchObject({ handback: "stored" });
  });

  test("a detached subagent result is not downgraded by its finish", async (): Promise<void> => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    await t.mutation(internal.runtime.createAsyncAgentResult, {
      eventId: "child",
      conversationKey: `acct:${accountId}:agent:child:api:child`,
      subagent: { parentConversationKey: conversationKeyFor(accountId) },
    });
    // The parent stops waiting while the child still runs.
    await t.mutation(internal.runtime.markAsyncAgentHandback, {
      eventId: "child",
      handback: "detached",
    });
    await t.mutation(internal.runtime.updateAsyncAgentResult, {
      eventId: "child",
      status: "failed",
      error: "boom",
    });

    expect(
      await t.query(internal.runtime.getAsyncAgentResult, {
        eventId: "child",
      }),
    ).toMatchObject({
      status: "failed",
      handback: "detached",
    });
  });

  test("fails a dead child's row only while it is still processing", async (): Promise<void> => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    for (const eventId of ["dead", "landed"]) {
      await t.mutation(internal.runtime.createAsyncAgentResult, {
        eventId: eventId,
        conversationKey: conversationKeyFor(accountId),
      });
    }
    // The child's own outcome lands after the sweep listed its row.
    await t.mutation(internal.runtime.updateAsyncAgentResult, {
      eventId: "landed",
      status: "completed",
      response: "answer",
    });
    for (const eventId of ["dead", "landed"]) {
      await t.mutation(internal.runtime.updateAsyncAgentResult, {
        eventId: eventId,
        status: "failed",
        error: "lost",
        onlyWhileProcessing: true,
      });
    }

    expect(
      await t.query(internal.runtime.getAsyncAgentResult, { eventId: "dead" }),
    ).toMatchObject({ status: "failed", error: "lost" });
    expect(
      await t.query(internal.runtime.getAsyncAgentResult, {
        eventId: "landed",
      }),
    ).toMatchObject({ status: "completed", response: "answer" });
  });

  test("settles async tools once and keeps the callback token hashed", async () => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    const conversationKey = conversationKeyFor(accountId);
    const parentEventId = `acct:${accountId}:parent`;
    expect(
      await t.mutation(internal.runtime.createAsyncToolResult, {
        resultId: "result-1",
        parentEventId: parentEventId,
        conversationKey: conversationKey,
        toolName: "bash",
        toolCallId: "call-1",
        input: { command: "true" },
        delivery: { kind: "async" },
        completionToken: "secret",
      }),
    ).toBe(true);
    expect(
      await t.mutation(internal.runtime.createAsyncToolResult, {
        resultId: "result-1",
        parentEventId: parentEventId,
        conversationKey: conversationKey,
        toolName: "bash",
        toolCallId: "call-1",
        input: {},
      }),
    ).toBe(false);
    expect(
      await t.mutation(internal.runtime.updateAsyncToolResult, {
        resultId: "result-1",
        status: "completed",
        response: { ok: true },
        onlyWhenProcessing: true,
      }),
    ).toMatchObject({ status: "completed" });
    expect(
      await t.mutation(internal.runtime.updateAsyncToolResult, {
        resultId: "result-1",
        status: "failed",
        error: "late",
        onlyWhenProcessing: true,
      }),
    ).toBeNull();
    expect(
      await t.query(internal.runtime.getAsyncToolToken, {
        resultId: "result-1",
        completionToken: "secret",
      }),
    ).toBe(true);
    expect(
      await t.query(internal.runtime.getAsyncToolToken, {
        resultId: "result-1",
        completionToken: "wrong-secret",
      }),
    ).toBe(false);
    expect(
      await t.query(internal.runtime.getAsyncToolResult, {
        resultId: "result-1",
      }),
    ).not.toHaveProperty("completionTokenHash");
    const persisted = await t.run(
      async (ctx) =>
        await ctx.db
          .query("runtimeAsyncToolResults")
          .withIndex("by_resultId", (q) => q.eq("resultId", "result-1"))
          .unique(),
    );
    expect(persisted?.completionTokenHash).toBeDefined();
    expect(persisted?.completionTokenHash).not.toBe("secret");
    await t.mutation(internal.runtime.markAsyncToolHandback, {
      resultId: "result-1",
      handback: "stored",
    });
    expect(
      await t.query(internal.runtime.getAsyncToolResult, {
        resultId: "result-1",
      }),
    ).toMatchObject({
      handback: "stored",
      response: { ok: true },
    });
  });

  test("lists the reservation keys of one workspace folder, under every sandbox config", async () => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    const folder = "fs-1/team@a/fs-2";
    for (const [index, key] of [
      folder,
      `${folder}@sbx_1`,
      `${folder}@sbx_2`,
      `${folder}2@sbx_1`,
      `${folder}/agent/fs-3@sbx_1`,
      "fs-1@sbx_1",
    ].entries())
      await t.mutation(internal.runtime.claimSandboxReservation, {
        provider: index % 2 ? "lambda" : "sandbox",
        reservationKey: key,
        externalId: `machine-${index}`,
        accountId: accountId,
      });

    const keys = await t.query(internal.runtime.listFolderReservationKeys, {
      accountId: accountId,
      namespace: folder,
    });
    expect(keys.sort((a, b) => a.localeCompare(b))).toEqual([
      folder,
      `${folder}@sbx_1`,
      `${folder}@sbx_2`,
    ]);
  });

  test("claims sandbox reservations and honors expected-id deletes", async () => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    const args = {
      provider: "sandbox" as const,
      reservationKey: `acct:${accountId}:workspace:one`,
      externalId: "sandbox-1",
      accountId: accountId,
      mountRoot: "/data/ws",
      mountSub: "session-1",
    };
    const mounts = {
      externalId: "sandbox-1",
      mountRoot: "/data/ws",
      mountSub: "session-1",
    };
    expect(
      await t.mutation(internal.runtime.claimSandboxReservation, args),
    ).toBe(true);
    // Both the run that reconnects and the one that releases learn of its mounts.
    expect(
      await t.query(internal.runtime.getSandboxReservationRecord, {
        provider: args.provider,
        reservationKey: args.reservationKey,
      }),
    ).toMatchObject(mounts);
    expect(
      await t.query(internal.runtime.getSandboxReleaseTarget, {
        accountId: accountId,
        provider: args.provider,
        reservationKey: args.reservationKey,
      }),
    ).toMatchObject(mounts);
    expect(
      await t.mutation(internal.runtime.claimSandboxReservation, args),
    ).toBe(false);
    await t.mutation(internal.runtime.deleteSandboxReservation, {
      provider: args.provider,
      reservationKey: args.reservationKey,
      expectedExternalId: "sandbox-2",
      accountId: accountId,
    });
    expect(
      await t.query(internal.runtime.getSandboxReservation, {
        provider: args.provider,
        reservationKey: args.reservationKey,
      }),
    ).toBe("sandbox-1");
    await t.mutation(internal.runtime.deleteSandboxReservation, {
      provider: args.provider,
      reservationKey: args.reservationKey,
      expectedExternalId: "sandbox-1",
      accountId: accountId,
    });
    expect(
      await t.query(internal.runtime.getSandboxReservation, {
        provider: args.provider,
        reservationKey: args.reservationKey,
      }),
    ).toBeNull();
  });

  test("a shorter reservation window lapses on its own deadline", async () => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    const reservation = {
      provider: "sandbox" as const,
      reservationKey: `acct:${accountId}:conversation:one`,
      externalId: "sandbox-1",
      accountId: accountId,
      ttlSeconds: 60,
    };
    await t.mutation(internal.runtime.claimSandboxReservation, reservation);
    const row = await t.run((ctx) =>
      ctx.db.query("sandboxReservations").first(),
    );
    const now = Math.floor(Date.now() / 1000);

    expect(row?.expiresAt).toBeGreaterThanOrEqual(now + 59);
    expect(row?.expiresAt).toBeLessThanOrEqual(now + 61);

    // A sweep that could not clear it defers it by its own window, not a week.
    await t.mutation(internal.runtime.deferSandboxReservations, {
      accountId: accountId,
      reservations: [
        { provider: "sandbox", reservationKey: reservation.reservationKey },
      ],
    });
    const deferred = await t.run((ctx) =>
      ctx.db.query("sandboxReservations").first(),
    );

    expect(deferred?.expiresAt).toBeLessThanOrEqual(
      Math.floor(Date.now() / 1000) + 61,
    );
  });

  test("fails a detached job whose sandbox the reservation stopped naming", async () => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    const conversationKey = conversationKeyFor(accountId);
    const sandbox = {
      provider: "sandbox" as const,
      reservationKey: `acct:${accountId}:workspace:one`,
      externalId: "sandbox-1",
    };
    const reservation = { ...sandbox, accountId: accountId };
    await t.mutation(internal.runtime.claimSandboxReservation, reservation);
    const createJob = (resultId: string): Promise<boolean> =>
      t.mutation(internal.runtime.createAsyncToolResult, {
        resultId: resultId,
        parentEventId: `acct:${accountId}:parent:${resultId}`,
        conversationKey: conversationKey,
        toolName: "bash",
        toolCallId: `call-${resultId}`,
        input: { kind: "sandbox_job" },
        completionToken: "tok",
      });
    const bind = (resultId: string): Promise<null> =>
      t.mutation(internal.runtime.bindAsyncToolResultSandbox, {
        resultId: resultId,
        sandbox: sandbox,
      });
    const settle = (resultId: string): Promise<unknown> =>
      t.mutation(internal.runtime.updateAsyncToolResult, {
        resultId: resultId,
        status: "completed",
        response: { ok: true },
        onlyWhenProcessing: true,
      });

    // Bound while the reservation still names the machine: the report counts.
    await createJob("job-1");
    await bind("job-1");
    await settle("job-1");
    expect(
      await t.query(internal.runtime.getAsyncToolResult, { resultId: "job-1" }),
    ).toMatchObject({ status: "completed", response: { ok: true } });

    // The key moved to another machine before this job reported.
    await createJob("job-2");
    await bind("job-2");
    await t.mutation(internal.runtime.deleteSandboxReservation, {
      provider: sandbox.provider,
      reservationKey: sandbox.reservationKey,
      expectedExternalId: "sandbox-1",
      accountId: accountId,
    });
    await t.mutation(internal.runtime.claimSandboxReservation, {
      ...reservation,
      externalId: "sandbox-2",
    });
    await settle("job-2");
    expect(
      await t.query(internal.runtime.getAsyncToolResult, { resultId: "job-2" }),
    ).toMatchObject({
      status: "failed",
      error: "Background job ran on a sandbox that has since been replaced",
    });
  });

  test("a job watch moves to another pod only once its lease lapses or is handed over", async () => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    const sandbox = {
      provider: "sandbox" as const,
      reservationKey: `acct:${accountId}:workspace:one`,
      externalId: "sandbox-1",
    };
    await t.mutation(internal.runtime.claimSandboxReservation, {
      ...sandbox,
      accountId: accountId,
    });
    await t.mutation(internal.runtime.createAsyncToolResult, {
      resultId: "job-1",
      parentEventId: `acct:${accountId}:parent:job-1`,
      conversationKey: conversationKeyFor(accountId),
      toolName: "bash",
      toolCallId: "call-1",
      input: { kind: "sandbox_job" },
    });
    await t.mutation(internal.runtime.bindAsyncToolResultSandbox, {
      resultId: "job-1",
      sandbox: sandbox,
      jobWatch: {
        owner: "pod-a",
        project: "shop",
        stage: "development",
        sandboxName: "files",
        secretsHash: "hash",
      },
    });
    const claim = async (owner: string): Promise<unknown[][]> =>
      (
        await t.mutation(internal.runtime.claimJobWatches, {
          owner: owner,
          limit: 10,
        })
      ).map((row) => [
        row.jobWatch?.shippedBytes,
        row.jobWatch?.restingReservedUntil,
      ]);
    const checkpoint = (
      owner: string,
      shippedBytes: number,
      flags: { ended?: boolean; handOver?: boolean; resting?: boolean } = {},
    ): Promise<{ resultId: string; reservedUntil?: number }[]> =>
      t.mutation(internal.runtime.checkpointJobWatches, {
        owner: owner,
        watches: [
          {
            resultId: "job-1",
            shippedBytes: shippedBytes,
            ...(flags.ended ? { ended: true } : {}),
            ...(flags.resting ? { resting: true } : {}),
          },
        ],
        ...(flags.handOver ? { handOver: true } : {}),
      });

    expect(await claim("pod-b")).toEqual([]);
    expect(await checkpoint("pod-b", 99)).toEqual([]);
    const [renewed] = await checkpoint("pod-a", 10);
    expect(renewed?.resultId).toBe("job-1");
    // A resting job leaves the reservation alone, so only real use moves it. It counts in seconds.
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(await checkpoint("pod-a", 10, { resting: true })).toEqual([
      renewed!,
    ]);
    await t.mutation(internal.runtime.saveSandboxReservation, {
      ...sandbox,
      accountId: accountId,
    });
    const [used] = await checkpoint("pod-a", 10, { resting: true });
    expect(used!.reservedUntil!).toBeGreaterThan(renewed!.reservedUntil!);
    // Used after the last checkpoint: the next pod still gets the expiry seen before that.
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await t.mutation(internal.runtime.saveSandboxReservation, {
      ...sandbox,
      accountId: accountId,
    });
    await checkpoint("pod-a", 20, { handOver: true, resting: true });
    expect(await claim("pod-b")).toEqual([[20, used!.reservedUntil]]);
    // It began to rest after its last checkpoint: a use since then would be missed.
    await checkpoint("pod-b", 20);
    await checkpoint("pod-b", 20, { handOver: true, resting: true });
    expect(await claim("pod-b")).toEqual([[20, undefined]]);
    // The pod that lost it can neither move the position nor end the watch.
    expect(await checkpoint("pod-a", 5)).toEqual([]);

    expect(await checkpoint("pod-b", 30, { ended: true })).toEqual([]);
    const row = await t.query(internal.runtime.getAsyncToolResult, {
      resultId: "job-1",
    });
    expect(row?.jobWatch).toBeUndefined();
    expect(row?.status).toBe("processing");
  });

  test("a job that settled before its watch was bound is still followed", async () => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    await t.mutation(internal.runtime.createAsyncToolResult, {
      resultId: "job-1",
      parentEventId: `acct:${accountId}:parent:job-1`,
      conversationKey: conversationKeyFor(accountId),
      toolName: "bash",
      toolCallId: "call-1",
      input: { kind: "sandbox_job" },
    });
    await t.mutation(internal.runtime.updateAsyncToolResult, {
      resultId: "job-1",
      status: "completed",
      response: { logs: "done" },
      onlyWhenProcessing: true,
    });
    await t.mutation(internal.runtime.bindAsyncToolResultSandbox, {
      resultId: "job-1",
      sandbox: {
        provider: "sandbox",
        reservationKey: `acct:${accountId}:workspace:one`,
        externalId: "sandbox-1",
      },
      jobWatch: {
        owner: "pod-a",
        project: "shop",
        stage: "development",
        sandboxName: "files",
        secretsHash: "hash",
      },
    });

    expect(
      await t.query(internal.runtime.getAsyncToolResult, { resultId: "job-1" }),
    ).toMatchObject({
      status: "completed",
      response: { logs: "done" },
      jobWatch: { owner: "pod-a", shippedBytes: 0 },
    });
  });

  test("refreshes a reservation only while it still names the same sandbox", async () => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    const lookup = {
      provider: "sandbox" as const,
      reservationKey: `acct:${accountId}:workspace:one`,
    };
    const ref = { ...lookup, accountId: accountId };
    // A refresh for a key nobody claimed must not conjure a reservation.
    await t.mutation(internal.runtime.saveSandboxReservation, {
      ...ref,
      externalId: "sandbox-ghost",
    });
    expect(
      await t.query(internal.runtime.getSandboxReservation, lookup),
    ).toBeNull();

    await t.mutation(internal.runtime.claimSandboxReservation, {
      ...ref,
      externalId: "sandbox-1",
    });
    // A late refresh from a caller still holding the replaced id is dropped.
    await t.mutation(internal.runtime.saveSandboxReservation, {
      ...ref,
      externalId: "sandbox-stale",
    });
    expect(await t.query(internal.runtime.getSandboxReservation, lookup)).toBe(
      "sandbox-1",
    );

    // Another account naming the same key can neither refresh nor drop the row.
    const otherAccountId = await createActiveAccount(t);
    await t.mutation(internal.runtime.saveSandboxReservation, {
      ...lookup,
      accountId: otherAccountId,
      externalId: "sandbox-1",
    });
    await t.mutation(internal.runtime.deleteSandboxReservation, {
      ...lookup,
      accountId: otherAccountId,
      expectedExternalId: "sandbox-1",
    });
    expect(await t.query(internal.runtime.getSandboxReservation, lookup)).toBe(
      "sandbox-1",
    );
  });

  test("a machine kept for unsaved writes is swept again soon, until a run uses it", async () => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    const lookup = {
      provider: "sandbox" as const,
      reservationKey: `acct:${accountId}:workspace:one`,
    };
    const claim = {
      ...lookup,
      accountId: accountId,
      externalId: "sandbox-1",
      ttlSeconds: 86_400,
      mountSub: "session-1",
    };
    const secondsLeft = async (): Promise<number> => {
      const row = await t.query(
        internal.runtime.getSandboxReservationRecord,
        lookup,
      );

      return row!.expiresAt - Math.floor(Date.now() / 1000);
    };
    const mark = (externalId: string): Promise<number> =>
      t.mutation(internal.runtime.markSandboxUnsaved, {
        ...lookup,
        externalId: externalId,
      });
    await t.mutation(internal.runtime.claimSandboxReservation, claim);

    await mark("sandbox-replaced");
    expect(await secondsLeft()).toBeGreaterThan(80_000);
    const since = await mark("sandbox-1");
    expect(await secondsLeft()).toBeLessThanOrEqual(60);
    expect(await mark("sandbox-1")).toBe(since);

    // The sweeper's own hand-back and deferral keep the short wait and the first time.
    await t.mutation(internal.runtime.deleteSandboxReservation, {
      ...lookup,
      accountId: accountId,
    });
    await t.mutation(internal.runtime.claimSandboxReservation, {
      ...claim,
      unsavedSince: since,
    });
    await t.mutation(internal.runtime.deferSandboxReservations, {
      accountId: accountId,
      reservations: [lookup],
    });
    expect(await secondsLeft()).toBeLessThanOrEqual(60);
    expect(await mark("sandbox-1")).toBe(since);

    for (const mountRoot of ["/first", "/moved"])
      await t.mutation(internal.runtime.saveSandboxReservation, {
        ...lookup,
        accountId: accountId,
        externalId: "sandbox-1",
        mountRoot: mountRoot,
      });
    expect(await secondsLeft()).toBeGreaterThan(80_000);
    const row = await t.run((ctx) =>
      ctx.db.query("sandboxReservations").first(),
    );
    expect(row?.unsavedSince).toBeUndefined();
    expect(row?.mountSub).toBe("session-1");
    // The machine keeps the root it was mounted under.
    expect(row?.mountRoot).toBe("/first");
  });

  test("rejects admitted runtime writes after account disable or removal", async () => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    const conversationKey = conversationKeyFor(accountId);
    const eventKey = `acct:${accountId}:event:existing`;
    const rawEventKey = "gh:delivery-existing";
    const storedRawEventKey = `acct:${accountId}:claim:${rawEventKey}`;
    const parentEventId = `acct:${accountId}:parent`;
    const reservationKey = `acct:${accountId}:workspace:one`;

    await t.mutation(internal.runtime.claimEvent, {
      accountId: accountId,
      key: eventKey,
      ttlSeconds: 60,
    });
    await t.mutation(internal.runtime.claimEvent, {
      accountId: accountId,
      key: rawEventKey,
      ttlSeconds: 60,
    });
    await t.mutation(internal.runtime.appendConversationEvent, {
      conversationKey: conversationKey,
      events: [{ cursor: "001", event: { role: "user", content: "existing" } }],
    });
    await t.mutation(internal.runtime.createAsyncAgentResult, {
      eventId: `acct:${accountId}:async-agent`,
      conversationKey: conversationKey,
    });
    await t.mutation(internal.runtime.createAsyncToolResult, {
      resultId: `acct:${accountId}:async-tool`,
      parentEventId: parentEventId,
      conversationKey: conversationKey,
      toolName: "bash",
      toolCallId: "call-existing",
      input: {},
      delivery: { kind: "async" },
    });
    await t.mutation(internal.runtime.claimSandboxReservation, {
      provider: "sandbox",
      reservationKey: reservationKey,
      externalId: "sandbox-existing",
      accountId: accountId,
    });

    await t.run(
      async (ctx) =>
        await ctx.db.patch(accountId, {
          status: "disabled",
          updatedAt: Date.now(),
        }),
    );

    const blockedWrites = [
      () =>
        t.mutation(internal.runtime.claimEvent, {
          accountId: accountId,
          key: `acct:${accountId}:event:new`,
          ttlSeconds: 60,
        }),
      () =>
        t.mutation(internal.runtime.claimEvent, {
          accountId: accountId,
          key: "zalo:event:new",
          ttlSeconds: 60,
        }),
      () =>
        t.mutation(internal.runtime.releaseClaim, {
          accountId: accountId,
          key: eventKey,
        }),
      () =>
        t.mutation(internal.runtime.releaseClaim, {
          accountId: accountId,
          key: rawEventKey,
        }),
      () =>
        t.mutation(internal.runtime.appendConversationEvent, {
          conversationKey: conversationKey,
          events: [
            { cursor: "002", event: { role: "assistant", content: "late" } },
          ],
        }),
      () =>
        t.mutation(internal.runtime.clearConversation, {
          conversationKey: conversationKey,
        }),
      () =>
        t.mutation(internal.runtime.createAsyncAgentResult, {
          eventId: `acct:${accountId}:async-agent-new`,
          conversationKey: conversationKey,
        }),
      () =>
        t.mutation(internal.runtime.updateAsyncAgentResult, {
          eventId: `acct:${accountId}:async-agent`,
          status: "completed",
        }),
      () =>
        t.mutation(internal.runtime.createAsyncToolResult, {
          resultId: `acct:${accountId}:async-tool-new`,
          parentEventId: parentEventId,
          conversationKey: conversationKey,
          toolName: "bash",
          toolCallId: "call-new",
          input: {},
        }),
      () =>
        t.mutation(internal.runtime.updateAsyncToolResult, {
          resultId: `acct:${accountId}:async-tool`,
          status: "completed",
        }),
      () =>
        t.mutation(internal.runtime.claimSandboxReservation, {
          provider: "sandbox",
          reservationKey: `acct:${accountId}:workspace:new`,
          externalId: "sandbox-new",
          accountId: accountId,
        }),
      () =>
        t.mutation(internal.runtime.saveSandboxReservation, {
          provider: "sandbox",
          reservationKey: reservationKey,
          externalId: "sandbox-late",
          accountId: accountId,
        }),
      () =>
        t.mutation(internal.runtime.deleteSandboxReservation, {
          provider: "sandbox",
          reservationKey: reservationKey,
          accountId: accountId,
        }),
    ];
    for (const write of blockedWrites) {
      await expect(write()).rejects.toThrow(
        `Account is not active: ${accountId}`,
      );
    }

    expect(
      await t.run(async (ctx) => ({
        claims: await ctx.db.query("runtimeClaims").collect(),
        events: await ctx.db.query("runtimeConversationEvents").collect(),
        agentResults: await ctx.db.query("runtimeAsyncAgentResults").collect(),
        toolResults: await ctx.db.query("runtimeAsyncToolResults").collect(),
        reservations: await ctx.db.query("sandboxReservations").collect(),
      })),
    ).toMatchObject({
      claims: expect.arrayContaining([
        expect.objectContaining({ key: eventKey }),
        expect.objectContaining({ key: storedRawEventKey }),
      ]),
      events: [expect.objectContaining({ cursor: "001" })],
      agentResults: [expect.objectContaining({ status: "processing" })],
      toolResults: [expect.objectContaining({ status: "processing" })],
      reservations: [
        expect.objectContaining({ externalId: "sandbox-existing" }),
      ],
    });

    await t.run(async (ctx) => await ctx.db.delete(accountId));
    await expect(
      t.mutation(internal.runtime.appendConversationEvent, {
        conversationKey: conversationKey,
        events: [
          { cursor: "003", event: { role: "assistant", content: "orphan" } },
        ],
      }),
    ).rejects.toThrow(`Account is not active: ${accountId}`);
  });

  test("deletes account runtime data across bounded batches", async () => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    await t.run(async (ctx) => {
      for (let index = 0; index < 101; index += 1) {
        await ctx.db.insert("runtimeConversationEvents", {
          accountId: accountId,
          conversationKey: `acct:${accountId}:conversation:${index}`,
          cursor: String(index).padStart(3, "0"),
          event: { index: index },
        });
        await ctx.db.insert("sandboxReservations", {
          accountId: accountId,
          provider: "sandbox",
          reservationKey: `acct:${accountId}:workspace:${index}`,
          externalId: `sandbox-${index}`,
          expiresAt: 2_000_000_000,
        });
      }
    });

    const results = [];
    for (;;) {
      const result = await t.mutation(
        internal.runtime.deleteAccountRuntimeData,
        { accountId: accountId },
      );
      results.push(result);
      if (result.totalDeleted === 0) break;
    }
    expect(results).toEqual([
      {
        conversationsDeleted: 100,
        processedEventsDeleted: 0,
        asyncAgentResultDeleted: 0,
        asyncToolResultDeleted: 0,
        harnessSessionDeleted: 0,
        sandboxReservationDeleted: 100,
        totalDeleted: 200,
      },
      {
        conversationsDeleted: 1,
        processedEventsDeleted: 0,
        asyncAgentResultDeleted: 0,
        asyncToolResultDeleted: 0,
        harnessSessionDeleted: 0,
        sandboxReservationDeleted: 1,
        totalDeleted: 2,
      },
      {
        conversationsDeleted: 0,
        processedEventsDeleted: 0,
        asyncAgentResultDeleted: 0,
        asyncToolResultDeleted: 0,
        harnessSessionDeleted: 0,
        sandboxReservationDeleted: 0,
        totalDeleted: 0,
      },
    ]);
    expect(
      await t.run(async (ctx) => ({
        events: await ctx.db.query("runtimeConversationEvents").collect(),
        reservations: await ctx.db.query("sandboxReservations").collect(),
      })),
    ).toEqual({ events: [], reservations: [] });
  });

  test("prunes expired operational rows without removing live rows", async () => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    const now = Math.floor(Date.now() / 1000);
    await t.run(async (ctx) => {
      for (const [suffix, expiresAt] of [
        ["expired", now - 1],
        ["live", now + 60],
      ] as const) {
        await ctx.db.insert("runtimeClaims", {
          accountId: accountId,
          key: `${suffix}-claim`,
          kind: "event",
          expiresAt: expiresAt,
        });
        await ctx.db.insert("runtimeAsyncAgentResults", {
          accountId: accountId,
          eventId: `${suffix}-agent`,
          conversationKey: `acct:${accountId}:${suffix}`,
          status: "processing",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          expiresAt: expiresAt,
        });
        await ctx.db.insert("runtimeAsyncToolResults", {
          accountId: accountId,
          resultId: `${suffix}-tool`,
          parentEventId: `${suffix}-parent`,
          conversationKey: `acct:${accountId}:${suffix}`,
          toolName: "bash",
          toolCallId: `${suffix}-call`,
          input: {},
          status: "processing",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          expiresAt: expiresAt,
        });
        await ctx.db.insert("sandboxReservations", {
          accountId: accountId,
          provider: "sandbox",
          reservationKey: `acct:${accountId}:${suffix}`,
          externalId: `${suffix}-sandbox`,
          expiresAt: expiresAt,
        });
      }
    });

    expect(await t.mutation(internal.runtime.pruneExpired, {})).toBe(3);
    expect(
      await t.run(async (ctx) => ({
        claims: (await ctx.db.query("runtimeClaims").collect()).map(
          (row) => row.key,
        ),
        agents: (await ctx.db.query("runtimeAsyncAgentResults").collect()).map(
          (row) => row.eventId,
        ),
        tools: (await ctx.db.query("runtimeAsyncToolResults").collect()).map(
          (row) => row.resultId,
        ),
        reservations: (await ctx.db.query("sandboxReservations").collect()).map(
          (row) => row.externalId,
        ),
      })),
    ).toEqual({
      claims: ["live-claim"],
      agents: ["live-agent"],
      tools: ["live-tool"],
      // Both survive: deleting an expired reservation here would drop the only
      // copy of its provider id and strand the sandbox. The core sweeper owns it.
      reservations: ["expired-sandbox", "live-sandbox"],
    });
  });
});

describe("sandbox reservation expiry", () => {
  let ACCOUNT: Id<"accounts">;

  async function reservation(
    t: ReturnType<typeof runtimeTest>,
    reservationKey: string,
    expiresAt: number,
  ): Promise<void> {
    await t.run(async (ctx) => {
      await ctx.db.insert("sandboxReservations", {
        accountId: ACCOUNT,
        provider: "sandbox",
        reservationKey: reservationKey,
        externalId: `sbx-${reservationKey}`,
        expiresAt: expiresAt,
      });
    });
  }

  test("lists only reservations whose idle window lapsed", async () => {
    const t = runtimeTest();
    ACCOUNT = await createActiveAccount(t);
    const now = Math.floor(Date.now() / 1000);
    await reservation(t, "abandoned", now - 60);
    await reservation(t, "active", now + 60);

    expect(
      await t.query(internal.runtime.listExpiredSandboxReservations, {
        limit: 10,
      }),
    ).toEqual([
      {
        accountId: ACCOUNT,
        provider: "sandbox",
        reservationKey: "abandoned",
        externalId: "sbx-abandoned",
      },
    ]);
  });

  // A release trusts a 404 only from the account that owns the machine, so the
  // instance row counts only while it still names the reserved machine.
  test("release target carries the instance row only while it names the machine", async () => {
    const t = runtimeTest();
    ACCOUNT = await createActiveAccount(t);
    await reservation(t, "byo", Math.floor(Date.now() / 1000) - 60);
    await t.run(async (ctx): Promise<void> => {
      await ctx.db.insert("sandboxInstances", {
        accountId: ACCOUNT,
        provider: "sandbox",
        reservationKey: "byo",
        externalId: "sbx-byo",
        name: "byo",
        status: "running",
        specs: { vcpu: 1, memoryMb: 2048, storageGb: 8 },
        ownCredentials: true,
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
      });
    });
    const target = (externalId?: string) =>
      t.query(internal.runtime.getSandboxReleaseTarget, {
        accountId: ACCOUNT,
        provider: "sandbox",
        reservationKey: "byo",
        externalId: externalId,
      });

    expect(await target()).toEqual({
      externalId: "sbx-byo",
      instance: { ownCredentials: true },
    });
    expect(await target("sbx-replaced")).toEqual({
      externalId: "sbx-replaced",
      instance: null,
    });
    // A failed teardown can leave the mirror after the reservation is gone.
    await t.run(async (ctx): Promise<void> => {
      for (const row of await ctx.db.query("sandboxReservations").collect()) {
        await ctx.db.delete(row._id);
      }
    });
    expect(await target()).toEqual({
      externalId: "sbx-byo",
      instance: { ownCredentials: true },
    });
  });

  test("release target under a kept key carries the row the machine was started under", async () => {
    const t = runtimeTest();
    ACCOUNT = await createActiveAccount(t);
    await t.run(async (ctx): Promise<void> => {
      await ctx.db.insert("sandboxReservations", {
        accountId: ACCOUNT,
        provider: "sandbox",
        reservationKey: "teardown:sbx-a",
        externalId: "sbx-a",
        expiresAt: Math.floor(Date.now() / 1000) - 60,
      });
      await ctx.db.insert("sandboxInstances", {
        accountId: ACCOUNT,
        provider: "sandbox",
        reservationKey: "workspace-a",
        externalId: "sbx-a",
        name: "workspace-a",
        status: "running",
        specs: { vcpu: 1, memoryMb: 2048, storageGb: 8 },
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
      });
    });

    expect(
      await t.query(internal.runtime.getSandboxReleaseTarget, {
        accountId: ACCOUNT,
        provider: "sandbox",
        reservationKey: "teardown:sbx-a",
        externalId: "sbx-a",
      }),
    ).toEqual({ externalId: "sbx-a", instance: { ownCredentials: false } });
  });

  test("deferral moves a row off the head of the expiry page", async () => {
    const t = runtimeTest();
    ACCOUNT = await createActiveAccount(t);
    const now = Math.floor(Date.now() / 1000);
    await reservation(t, "unreleasable", now - 60);

    expect(
      await t.mutation(internal.runtime.deferSandboxReservations, {
        accountId: ACCOUNT,
        reservations: [
          { provider: "sandbox", reservationKey: "unreleasable" },
          // Already released by the sweeper: a defer must never resurrect it.
          { provider: "sandbox", reservationKey: "gone" },
        ],
      }),
    ).toBe(1);
    expect(
      await t.query(internal.runtime.listExpiredSandboxReservations, {
        limit: 10,
      }),
    ).toEqual([]);
    expect(
      await t.run(async (ctx) =>
        (await ctx.db.query("sandboxReservations").collect()).map(
          (row) => row.reservationKey,
        ),
      ),
    ).toEqual(["unreleasable"]);
  });

  test("deferral ignores a row that belongs to another account", async () => {
    const t = runtimeTest();
    ACCOUNT = await createActiveAccount(t);
    const now = Math.floor(Date.now() / 1000);
    await reservation(t, "not-yours", now - 60);

    expect(
      await t.mutation(internal.runtime.deferSandboxReservations, {
        accountId: await createActiveAccount(t),
        reservations: [{ provider: "sandbox", reservationKey: "not-yours" }],
      }),
    ).toBe(0);
  });

  test("an expired-only delete takes a reservation that still names the sweeper's id", async () => {
    const t = runtimeTest();
    ACCOUNT = await createActiveAccount(t);
    const accountId = await createActiveAccount(t);
    const now = Math.floor(Date.now() / 1000);
    const lookup = { provider: "sandbox" as const, reservationKey: "idle" };
    await t.run(async (ctx) => {
      await ctx.db.insert("sandboxReservations", {
        accountId: accountId,
        ...lookup,
        externalId: "sbx-idle",
        expiresAt: now - 60,
      });
    });

    expect(
      await t.mutation(internal.runtime.deleteSandboxReservation, {
        onlyExpired: true,
        ...lookup,
        expectedExternalId: "sbx-idle",
        accountId: accountId,
      }),
    ).toBe(true);
    expect(await t.query(internal.runtime.getSandboxReservation, lookup)).toBe(
      null,
    );
    // Nothing names the key any more, so the machine is the sweeper's to tear down.
    expect(
      await t.mutation(internal.runtime.deleteSandboxReservation, {
        onlyExpired: true,
        ...lookup,
        expectedExternalId: "sbx-idle",
        accountId: accountId,
      }),
    ).toBe(true);
  });

  test("an expired-only delete refuses a reservation a run refreshed or replaced since the listing", async () => {
    const t = runtimeTest();
    ACCOUNT = await createActiveAccount(t);
    const accountId = await createActiveAccount(t);
    const now = Math.floor(Date.now() / 1000);
    await t.run(async (ctx) => {
      await ctx.db.insert("sandboxReservations", {
        accountId: accountId,
        provider: "sandbox",
        reservationKey: "refreshed",
        externalId: "sbx-refreshed",
        expiresAt: now + 60,
      });
      await ctx.db.insert("sandboxReservations", {
        accountId: accountId,
        provider: "sandbox",
        reservationKey: "replaced",
        externalId: "sbx-replaced-2",
        expiresAt: now - 60,
      });
    });

    expect(
      await t.mutation(internal.runtime.deleteSandboxReservation, {
        onlyExpired: true,
        provider: "sandbox",
        reservationKey: "refreshed",
        expectedExternalId: "sbx-refreshed",
        accountId: accountId,
      }),
    ).toBe(false);
    expect(
      await t.mutation(internal.runtime.deleteSandboxReservation, {
        onlyExpired: true,
        provider: "sandbox",
        reservationKey: "replaced",
        expectedExternalId: "sbx-replaced-1",
        accountId: accountId,
      }),
    ).toBe(false);
    expect(
      await t.run(async (ctx) =>
        (await ctx.db.query("sandboxReservations").collect()).map(
          (row) => row.reservationKey,
        ),
      ),
    ).toEqual(["refreshed", "replaced"]);
  });

  test("reports only idle mirror rows whose reservation is gone", async () => {
    const t = runtimeTest();
    ACCOUNT = await createActiveAccount(t);
    const accountId = await createActiveAccount(t);
    const idle = Date.now() - 30 * 24 * 60 * 60 * 1000;
    await t.run(async (ctx) => {
      for (const [reservationKey, lastUsedAt] of [
        ["orphan", idle],
        ["reserved", idle],
        ["recent", Date.now()],
        ["throwaway", idle - 60_000],
      ] as const) {
        await ctx.db.insert("sandboxInstances", {
          accountId: accountId,
          provider: "sandbox",
          reservationKey: reservationKey,
          externalId: `sbx-${reservationKey}`,
          name: reservationKey,
          status: "running",
          specs: { vcpu: 1, memoryMb: 2048, storageGb: 8 },
          createdAt: lastUsedAt,
          lastUsedAt: lastUsedAt,
          // A per-call instance keys on its provider id: no reconnect key adopts it back.
          ...(reservationKey === "throwaway" ? { ephemeral: true } : {}),
        });
      }
      // Still reachable through the normal acquire path: not an orphan.
      await ctx.db.insert("sandboxReservations", {
        accountId: accountId,
        provider: "sandbox",
        reservationKey: "reserved",
        externalId: "sbx-reserved",
        expiresAt: Math.floor(Date.now() / 1000) - 60,
      });
    });

    // The oldest row is ephemeral; it must not take the page's only slot.
    const first = await t.query(internal.runtime.listOrphanedSandboxInstances, {
      cursor: null,
      limit: 1,
    });
    expect(first.page).toEqual([
      {
        accountId: accountId,
        provider: "sandbox",
        reservationKey: "orphan",
        externalId: "sbx-orphan",
      },
    ]);
    // The reserved row follows, then the recent one ends the idle range.
    const second = await t.query(
      internal.runtime.listOrphanedSandboxInstances,
      { cursor: first.cursor, limit: 2 },
    );
    expect(second).toEqual({ page: [], cursor: null, isDone: true });
  });

  test("pages past a run of reserved mirrors longer than a page", async () => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    const idle = Date.now() - 10 * 24 * 60 * 60 * 1000;
    await t.run(async (ctx) => {
      for (let index = 0; index < 101; index += 1) {
        const key = `sandbox-${String(index).padStart(3, "0")}`;
        await ctx.db.insert("sandboxInstances", {
          accountId: accountId,
          provider: "sandbox",
          reservationKey: key,
          externalId: `sbx-${key}`,
          name: key,
          status: "running",
          specs: { vcpu: 1, memoryMb: 2048, storageGb: 8 },
          createdAt: idle + index,
          lastUsedAt: idle + index,
        });
        // A deferred teardown keeps its reservation and pushes its deadline,
        // but leaves the mirror's age alone.
        if (index === 100) continue;
        await ctx.db.insert("sandboxReservations", {
          accountId: accountId,
          provider: "sandbox",
          reservationKey: key,
          externalId: `sbx-${key}`,
          expiresAt: Math.floor(Date.now() / 1000) + 24 * 60 * 60,
        });
      }
    });

    const first = await t.query(internal.runtime.listOrphanedSandboxInstances, {
      cursor: null,
      limit: 100,
    });
    expect(first.page).toEqual([]);
    expect(first.isDone).toBe(false);
    // A row deleted between pages does not cost the cursor its place.
    await t.run(async (ctx) => {
      const gone = await ctx.db
        .query("sandboxInstances")
        .withIndex("by_reservationKey", (q) =>
          q.eq("reservationKey", "sandbox-099"),
        )
        .unique();
      await ctx.db.delete(gone!._id);
    });
    const second = await t.query(
      internal.runtime.listOrphanedSandboxInstances,
      { cursor: first.cursor, limit: 100 },
    );
    expect(second.page).toEqual([
      {
        accountId: accountId,
        provider: "sandbox",
        reservationKey: "sandbox-100",
        externalId: "sbx-sandbox-100",
      },
    ]);
    expect(second.isDone).toBe(true);
  });
});

describe("sandbox.instances.isControllable", () => {
  test("refuses an ephemeral row its own config would otherwise control", async () => {
    const t = runtimeTest();
    const accountId = await createActiveAccount(t);
    const sandboxConfigId = await t.run(
      async (ctx) =>
        await ctx.db.insert("sandboxConfigs", {
          accountId: accountId,
          name: "default",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }),
    );
    await t.run(async (ctx) => {
      for (const reservationKey of ["reserved", "vm-call"]) {
        await ctx.db.insert("sandboxInstances", {
          accountId: accountId,
          provider: "lambda",
          reservationKey: reservationKey,
          externalId: reservationKey,
          name: "default",
          status: "running",
          specs: { vcpu: 1, memoryMb: 2048, storageGb: 8 },
          sandboxConfigId: sandboxConfigId,
          createdAt: Date.now(),
          lastUsedAt: Date.now(),
          ...(reservationKey === "vm-call" ? { ephemeral: true } : {}),
        });
      }
    });

    for (const [reservationKey, controllable] of [
      ["reserved", true],
      ["vm-call", false],
    ] as const) {
      expect(
        await t.query(internal.sandbox.instances.isControllable, {
          accountId: accountId,
          sandboxConfigId: sandboxConfigId,
          reservationKey: reservationKey,
        }),
      ).toBe(controllable);
    }
  });
});

describe("runtime.deleteAgentRuntimeData", () => {
  let ACCOUNT: Id<"accounts">;
  const AGENT = "purge-agent";
  const OTHER_AGENT = "keeper-agent";
  /** Mirrors the batch size the mutation pages with. */
  const RUNTIME_DELETE_BATCH_SIZE = 100;
  const FAR_FUTURE_EXPIRY = 9_999_999_999;

  async function seedTwoAgents(
    t: ReturnType<typeof runtimeTest>,
  ): Promise<void> {
    await t.run(async (ctx) => {
      for (const agentId of [AGENT, OTHER_AGENT]) {
        const conversationKey = `acct:${ACCOUNT}:agent:${agentId}:tg:1`;
        await ctx.db.insert("runtimeConversationEvents", {
          accountId: ACCOUNT,
          conversationKey: conversationKey,
          cursor: "001",
          event: { text: "hi" },
        });
        await ctx.db.insert("runtimeConversationCoordinators", {
          accountId: ACCOUNT,
          agentId: agentId,
          conversationKey: conversationKey,
          ownerGeneration: 1,
          queuedCount: 0,
          queuedBytes: 0,
          nextSequence: 1,
          updatedAt: 1,
        });
        await ctx.db.insert("runtimeHarnessSessions", {
          accountId: ACCOUNT,
          conversationKey: conversationKey,
          harnessType: "claude-code" as const,
          sessionId: `session-${agentId}`,
          resumeState: null,
          updatedAt: 1,
        });
      }
    });
  }

  test("deletes only the named agent's rows", async () => {
    const t = runtimeTest();
    ACCOUNT = await createActiveAccount(t);
    await seedTwoAgents(t);

    const result = await t.mutation(internal.runtime.deleteAgentRuntimeData, {
      accountId: ACCOUNT,
      agentId: AGENT,
    });

    expect(result).toMatchObject({
      conversationsDeleted: 1,
      coordinatorDeleted: 1,
      harnessSessionDeleted: 1,
      totalDeleted: 3,
    });
    await t.run(async (ctx) => {
      const survivors = await ctx.db
        .query("runtimeConversationCoordinators")
        .withIndex("by_accountId", (q) => q.eq("accountId", ACCOUNT))
        .collect();
      expect(survivors.map((row) => row.agentId)).toEqual([OTHER_AGENT]);
    });
  });

  test("reports nothing to do for an agent with no rows", async () => {
    const t = runtimeTest();
    ACCOUNT = await createActiveAccount(t);
    await seedTwoAgents(t);

    expect(
      await t.mutation(internal.runtime.deleteAgentRuntimeData, {
        accountId: ACCOUNT,
        agentId: "never-ran",
      }),
    ).toMatchObject({ totalDeleted: 0 });
  });

  test("an agent id that prefixes another does not take its rows", async () => {
    const t = runtimeTest();
    ACCOUNT = await createActiveAccount(t);
    await t.run(async (ctx) => {
      for (const agentId of ["ag1", "ag10"]) {
        await ctx.db.insert("runtimeConversationEvents", {
          accountId: ACCOUNT,
          conversationKey: `acct:${ACCOUNT}:agent:${agentId}:tg:1`,
          cursor: "001",
          event: { text: "hi" },
        });
      }
    });

    const result = await t.mutation(internal.runtime.deleteAgentRuntimeData, {
      accountId: ACCOUNT,
      agentId: "ag1",
    });

    expect(result.conversationsDeleted).toBe(1);
    await t.run(async (ctx) => {
      const left = await ctx.db
        .query("runtimeConversationEvents")
        .withIndex("by_accountId", (q) => q.eq("accountId", ACCOUNT))
        .collect();
      expect(left.map((row) => row.conversationKey)).toEqual([
        `acct:${ACCOUNT}:agent:ag10:tg:1`,
      ]);
    });
  });

  test("a busy sibling agent does not keep the purge rescheduling", async () => {
    const t = runtimeTest();
    ACCOUNT = await createActiveAccount(t);
    await t.run(async (ctx) => {
      // Someone else's rows: read over an index other than the conversation key, they
      // would come back every pass, delete nothing and reschedule forever.
      for (let index = 0; index < RUNTIME_DELETE_BATCH_SIZE; index += 1)
        await ctx.db.insert("runtimeAsyncAgentResults", {
          accountId: ACCOUNT,
          eventId: `keeper-${index}`,
          conversationKey: `acct:${ACCOUNT}:agent:${OTHER_AGENT}:api:c${index}`,
          status: "completed" as const,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          expiresAt: FAR_FUTURE_EXPIRY,
        });
      await ctx.db.insert("runtimeAsyncAgentResults", {
        accountId: ACCOUNT,
        eventId: "doomed",
        conversationKey: `acct:${ACCOUNT}:agent:${AGENT}:api:c0`,
        status: "completed" as const,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        expiresAt: FAR_FUTURE_EXPIRY,
      });
    });

    expect(
      await t.mutation(internal.runtime.deleteAgentRuntimeData, {
        accountId: ACCOUNT,
        agentId: AGENT,
      }),
    ).toMatchObject({ asyncAgentResultDeleted: 1, totalDeleted: 1 });
    await t.run(async (ctx) => {
      const survivors = await ctx.db
        .query("runtimeAsyncAgentResults")
        .withIndex("by_accountId", (q) => q.eq("accountId", ACCOUNT))
        .collect();
      expect(survivors).toHaveLength(RUNTIME_DELETE_BATCH_SIZE);
      const pending = await ctx.db.system
        .query("_scheduled_functions")
        .collect();
      expect(pending).toHaveLength(0);
    });
  });
});
