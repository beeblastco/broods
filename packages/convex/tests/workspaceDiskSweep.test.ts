/// <reference types="vite/client" />

import { convexTest } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import { internal } from "../_generated/api";
import { workspaceNamespace } from "../model/workspaceRules";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("the sweep deletes the disks of a deleted workspace and keeps a live one's", async () => {
  vi.stubEnv("BYEOL_URL", "http://byeol.test");
  vi.stubEnv("BYEOL_ADMIN_SECRET", "admin-secret-0123456789abcdef0123456789");
  const t = convexTest(schema, modules);
  const { live, deleted } = await t.run(async (ctx) => {
    const now = Date.now();
    const orgId = await ctx.db.insert("orgs", {
      name: "sweep",
      slug: "sweep",
      ownerAuthId: "auth_owner",
      plan: "free",
      createdAt: now,
    });
    const accountId = await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "sweep",
      secretHash: "hash",
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    const workspace = async (name: string): Promise<string> =>
      await workspaceNamespace(
        accountId,
        await ctx.db.insert("workspaceConfigs", {
          accountId: accountId,
          name: name,
          config: {},
          createdAt: now,
          updatedAt: now,
        }),
      );
    const kept = await workspace("kept");
    const goneId = await ctx.db.insert("workspaceConfigs", {
      accountId: accountId,
      name: "gone",
      config: {},
      createdAt: now,
      updatedAt: now,
    });
    const gone = await workspaceNamespace(accountId, goneId);
    await ctx.db.delete(goneId);

    return { live: kept, deleted: gone };
  });
  const disks = new Set([
    live,
    `${live}-0123456789abcdef0123`,
    deleted,
    `${deleted}-0123456789abcdef0123`,
    "not-a-workspace",
  ]);
  vi.stubGlobal(
    "fetch",
    async (url: string, init?: RequestInit): Promise<Response> => {
      const id = new URL(url).pathname.split("/")[3];
      if (!id) return Response.json({ disks: [...disks] });
      if (init?.method === "DELETE") disks.delete(id);

      return Response.json({});
    },
  );

  expect(await t.action(internal.aws.workspaceFiles.sweepOrphanDisks, {})).toBe(
    2,
  );
  expect([...disks]).toEqual([
    live,
    `${live}-0123456789abcdef0123`,
    "not-a-workspace",
  ]);
});
