/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { internal } from "../_generated/api";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");
const ACTOR = { kind: "apiAccountSecret" as const };

// Only the session and terms are kept; a revoke answers the session Byeol must end, once audited.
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
      now: 1_000,
      actor: ACTOR,
    });

  const writer = await mint("writer", 90_000);
  await mint("reader", 90_000);
  await mint("short", 2_000);
  expect(
    await t.mutation(internal.workspace.mountTokens.revoke, {
      accountId: accountId,
      workspaceId: otherWorkspaceId,
      tokenId: writer.tokenId,
      now: 3_000,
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
    now: 3_000,
    actor: ACTOR,
  });
  await t.mutation(internal.workspace.mountTokens.revoke, {
    ...keys,
    tokenId: writer.tokenId,
    now: 4_000,
    actor: ACTOR,
  });

  expect(revoked).toMatchObject({ name: "writer", status: "revoked" });
  const listed = await t.query(internal.workspace.mountTokens.list, {
    ...keys,
    now: 3_000,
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

  // A delete ends them at Byeol for good, so they no longer count; one that failed did not.
  const statuses = async (): Promise<string[]> =>
    (
      await t.query(internal.workspace.mountTokens.list, {
        ...keys,
        now: 3_000,
      })
    ).map((token) => token.status);
  await t.mutation(internal.workspace.configs.trash, keys);
  expect(await statuses()).toEqual(["revoked", "revoked", "revoked"]);
  await t.mutation(internal.workspace.configs.untrash, { ...keys, undo: true });
  expect(await statuses()).toEqual(["expired", "active", "revoked"]);
  await t.mutation(internal.workspace.configs.trash, keys);
  await t.mutation(internal.workspace.configs.untrash, keys);
  expect(await statuses()).toEqual(["revoked", "revoked", "revoked"]);
});
