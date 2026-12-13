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

test("the sweep deletes a deleted workspace's disks only when it sees them orphaned again a day later", async () => {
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
  const deletes: string[] = [];
  vi.stubGlobal(
    "fetch",
    async (url: string, init?: RequestInit): Promise<Response> => {
      const parsed = new URL(url);
      const id = parsed.pathname.split("/")[3];
      if (!id) return Response.json({ disks: [...disks] });
      if (init?.method === "DELETE") {
        deletes.push(`${id}${parsed.search}`);
        disks.delete(id);
      }

      return Response.json({});
    },
  );
  const sweep = internal.aws.workspaceFiles.sweepOrphanDisks;

  // The first sighting deletes nothing and asks again a day later.
  expect(await t.action(sweep, {})).toBe(0);
  expect(disks.size).toBe(5);
  // A disk not seen orphaned the first time waits for its own second sighting.
  expect(
    await t.action(sweep, { confirm: [deleted, live, "not-a-workspace"] }),
  ).toBe(1);
  expect(deletes).toEqual([deleted]);
  expect(
    await t.action(sweep, { confirm: [`${deleted}-0123456789abcdef0123`] }),
  ).toBe(1);
  // Plain deletes, which Byeol keeps in its trash for 7 days.
  expect(deletes).toEqual([deleted, `${deleted}-0123456789abcdef0123`]);
  expect([...disks]).toEqual([
    live,
    `${live}-0123456789abcdef0123`,
    "not-a-workspace",
  ]);
});

test("the sweep deletes a repo disk no repo row names only on its second sighting", async () => {
  vi.stubEnv("BYEOL_URL", "http://byeol.test");
  vi.stubEnv("BYEOL_ADMIN_SECRET", "admin-secret-0123456789abcdef0123456789");
  const kept = `git-${"a".repeat(32)}`;
  const gone = `git-${"b".repeat(32)}`;
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    const now = Date.now();
    const orgId = await ctx.db.insert("orgs", {
      name: "repos",
      slug: "repos",
      ownerAuthId: "auth_owner",
      plan: "free",
      createdAt: now,
    });
    const accountId = await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "repos",
      secretHash: "hash",
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert("gitRepos", {
      accountId: accountId,
      name: "kept",
      diskId: kept,
      defaultBranch: "main",
      createdAt: now,
    });
  });
  const disks = new Set([kept, gone, "git-not-a-repo"]);
  const deletes: string[] = [];
  vi.stubGlobal(
    "fetch",
    async (url: string, init?: RequestInit): Promise<Response> => {
      const parsed = new URL(url);
      const id = parsed.pathname.split("/")[3];
      if (!id) return Response.json({ disks: [...disks] });
      if (init?.method === "DELETE") {
        deletes.push(`${id}${parsed.search}`);
        disks.delete(id);
      }

      return Response.json({});
    },
  );
  const sweep = internal.aws.workspaceFiles.sweepOrphanDisks;

  expect(await t.action(sweep, {})).toBe(0);
  expect(deletes).toEqual([]);
  expect(
    await t.action(sweep, { confirm: [gone, kept, "git-not-a-repo"] }),
  ).toBe(1);
  expect(deletes).toEqual([gone]);
  expect([...disks]).toEqual([kept, "git-not-a-repo"]);
});

test("the first sighting schedules the confirming sweep a day out", async () => {
  vi.useFakeTimers();
  vi.stubEnv("BYEOL_URL", "http://byeol.test");
  vi.stubEnv("BYEOL_ADMIN_SECRET", "admin-secret-0123456789abcdef0123456789");
  const orphan = `fs-${"a".repeat(40)}`;
  const deletes: string[] = [];
  vi.stubGlobal(
    "fetch",
    async (url: string, init?: RequestInit): Promise<Response> => {
      const id = new URL(url).pathname.split("/")[3];
      if (!id) return Response.json({ disks: deletes.length ? [] : [orphan] });
      if (init?.method === "DELETE") deletes.push(id);

      return Response.json({});
    },
  );
  const t = convexTest(schema, modules);

  await t.action(internal.aws.workspaceFiles.sweepOrphanDisks, {});
  vi.advanceTimersByTime(24 * 60 * 60 * 1000 - 1000);
  await t.finishInProgressScheduledFunctions();
  expect(deletes).toEqual([]);
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  expect(deletes).toEqual([orphan]);
  vi.useRealTimers();
});
