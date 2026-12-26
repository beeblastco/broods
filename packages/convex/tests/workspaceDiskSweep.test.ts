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
  vi.stubEnv("FILE_SYSTEM_URL", "http://file-system.test");
  vi.stubEnv(
    "FILE_SYSTEM_ADMIN_SECRET",
    "admin-secret-0123456789abcdef0123456789",
  );
  vi.stubEnv("FILE_SYSTEM_SWEEP_ORPHAN_DISKS", "true");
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
  // Plain deletes, which the file server keeps in its trash for 7 days.
  expect(deletes).toEqual([deleted, `${deleted}-0123456789abcdef0123`]);
  expect([...disks]).toEqual([
    live,
    `${live}-0123456789abcdef0123`,
    "not-a-workspace",
  ]);
});

test("the first sighting schedules the confirming sweep a day out", async () => {
  vi.useFakeTimers();
  vi.stubEnv("FILE_SYSTEM_URL", "http://file-system.test");
  vi.stubEnv(
    "FILE_SYSTEM_ADMIN_SECRET",
    "admin-secret-0123456789abcdef0123456789",
  );
  vi.stubEnv("FILE_SYSTEM_SWEEP_ORPHAN_DISKS", "true");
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

test("the sweep touches no disk unless the operator says the file server is this deployment's alone", async () => {
  vi.stubEnv("FILE_SYSTEM_URL", "http://file-system.test");
  vi.stubEnv(
    "FILE_SYSTEM_ADMIN_SECRET",
    "admin-secret-0123456789abcdef0123456789",
  );
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: string): Promise<Response> => {
    calls.push(url);

    return Response.json({ disks: [`fs-${"a".repeat(40)}`] });
  });
  const t = convexTest(schema, modules);

  expect(
    await t.action(internal.aws.workspaceFiles.sweepOrphanDisks, {
      confirm: [`fs-${"a".repeat(40)}`],
    }),
  ).toBe(0);
  expect(calls).toEqual([]);
});
