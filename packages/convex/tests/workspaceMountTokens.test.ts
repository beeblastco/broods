/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { internal } from "../_generated/api";
import schema from "../schema";
import { markMountTokensRevoked } from "../workspace/mountTokens";

const modules = import.meta.glob("../**/*.ts");
const START = Date.now();
const ACTOR = { kind: "apiAccountSecret" as const };

// Only the session and terms are kept; a revoke answers the session the file server must end, once
// audited.
test("mount tokens list as active, expired or revoked, and revoke is the workspace's own", async (): Promise<void> => {
  const t = convexTest(schema, modules);
  const { accountId, workspaceId, otherWorkspaceId } = await t.run(
    async (ctx) => {
      const orgId = await ctx.db.insert("orgs", {
        name: "corp",
        slug: "corp",
        ownerAuthId: "owner",
        plan: "free",
        createdAt: 1,
      });
      const accountId = await ctx.db.insert("accounts", {
        orgId: orgId,
        username: "corp",
        secretHash: "hash",
        status: "active",
        createdAt: 1,
        updatedAt: 1,
      });
      const workspace = {
        accountId: accountId,
        config: {},
        createdAt: 1,
        updatedAt: 1,
      };

      return {
        accountId: accountId,
        workspaceId: await ctx.db.insert("workspaceConfigs", {
          ...workspace,
          name: "notes",
        }),
        otherWorkspaceId: await ctx.db.insert("workspaceConfigs", {
          ...workspace,
          name: "other",
        }),
      };
    },
  );
  const keys = { accountId: accountId, workspaceId: workspaceId };
  const mint = (name: string, expiresAt: number) =>
    t.mutation(internal.workspace.mountTokens.create, {
      ...keys,
      name: name,
      sub: `mt-${name}`,
      readOnly: name === "reader",
      expiresAt: expiresAt,
      now: START,
      actor: ACTOR,
    });

  const writer = await mint("writer", START + 90_000);
  await mint("reader", START + 90_000);
  await mint("short", START + 1);
  expect(
    await t.mutation(internal.workspace.mountTokens.revoke, {
      accountId: accountId,
      workspaceId: otherWorkspaceId,
      tokenId: writer.tokenId,
      now: START + 3_000,
      actor: ACTOR,
    }),
  ).toBeNull();
  expect(
    await t.query(internal.workspace.mountTokens.session, {
      ...keys,
      tokenId: writer.tokenId,
    }),
  ).toBe("mt-writer");
  const revoked = await t.mutation(internal.workspace.mountTokens.revoke, {
    ...keys,
    tokenId: writer.tokenId,
    now: START + 3_000,
    actor: ACTOR,
  });
  await t.mutation(internal.workspace.mountTokens.revoke, {
    ...keys,
    tokenId: writer.tokenId,
    now: START + 4_000,
    actor: ACTOR,
  });

  expect(revoked).toMatchObject({ name: "writer", status: "revoked" });
  const listed = await t.query(internal.workspace.mountTokens.list, {
    ...keys,
    now: START + 3_000,
  });
  expect(
    listed.map((token) => [token.name, token.status, token.readOnly]),
  ).toEqual([
    ["short", "expired", false],
    ["reader", "active", true],
    ["writer", "revoked", false],
  ]);
  const actions = await t.run(async (ctx) =>
    (await ctx.db.query("auditEvents").collect()).map((row) => row.action),
  );
  expect(actions).toEqual([
    "mount-token-created",
    "mount-token-created",
    "mount-token-created",
    "mount-token-revoked",
  ]);
  expect(JSON.stringify(listed)).not.toContain("mt-");

  // A delete ends them at the file server for good, so they no longer count; one that failed did
  // not.
  const statuses = async (): Promise<string[]> =>
    (
      await t.query(internal.workspace.mountTokens.list, {
        ...keys,
        now: START + 3_000,
      })
    ).map((token) => token.status);
  await t.mutation(internal.workspace.configs.trash, keys);
  expect(await statuses()).toEqual(["expired", "revoked", "revoked"]);
  await t.mutation(internal.workspace.configs.untrash, { ...keys, undo: true });
  expect(await statuses()).toEqual(["expired", "active", "revoked"]);
  await t.mutation(internal.workspace.configs.trash, keys);
  await t.mutation(internal.workspace.configs.untrash, keys);
  expect(await statuses()).toEqual(["expired", "revoked", "revoked"]);
});

// 500 newer rows push a live token off the newest page, where the cap and a delete must see it.
test("a live token stays listed, counted and revocable behind many newer ones", async (): Promise<void> => {
  const t = convexTest(schema, modules);
  const now = Date.now();
  const { accountId, workspaceId } = await t.run(async (ctx) => {
    const orgId = await ctx.db.insert("orgs", {
      name: "corp",
      slug: "corp",
      ownerAuthId: "owner",
      plan: "free",
      createdAt: 1,
    });
    const accountId = await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "corp",
      secretHash: "hash",
      status: "active",
      createdAt: 1,
      updatedAt: 1,
    });
    const workspaceId = await ctx.db.insert("workspaceConfigs", {
      accountId: accountId,
      name: "notes",
      config: {},
      createdAt: 1,
      updatedAt: 1,
    });
    const row = {
      accountId: accountId,
      workspaceId: workspaceId,
      readOnly: false,
      createdAt: now,
    };
    for (let i = 0; i < 100; i++)
      await ctx.db.insert("workspaceMountTokens", {
        ...row,
        name: `live-${i}`,
        sub: `live-${i}`,
        expiresAt: now + 60_000,
      });
    for (let i = 0; i < 500; i++)
      await ctx.db.insert("workspaceMountTokens", {
        ...row,
        name: `gone-${i}`,
        sub: `gone-${i}`,
        expiresAt: now + 60_000,
        revokedAt: now,
      });

    return { accountId: accountId, workspaceId: workspaceId };
  });
  const keys = { accountId: accountId, workspaceId: workspaceId, now: now };
  const active = async (): Promise<number> =>
    (await t.query(internal.workspace.mountTokens.list, keys)).filter(
      (token) => token.status === "active",
    ).length;

  expect(await active()).toBe(100);
  await expect(
    t.mutation(internal.workspace.mountTokens.create, {
      ...keys,
      name: "one-more",
      sub: "one-more",
      readOnly: false,
      expiresAt: now + 60_000,
      actor: ACTOR,
    }),
  ).rejects.toThrow("At most 100 live mount tokens");
  await t.run((ctx) =>
    markMountTokensRevoked(
      ctx,
      { accountId: accountId, workspaceId: workspaceId },
      now + 1,
    ),
  );
  expect(await active()).toBe(0);
  await t.run((ctx) =>
    markMountTokensRevoked(
      ctx,
      { accountId: accountId, workspaceId: workspaceId },
      undefined,
      now + 1,
    ),
  );
  expect(await active()).toBe(100);
});
