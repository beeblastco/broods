/// <reference types="vite/client" />

import { convexTest } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { workspaceNamespace } from "../model/workspaceRules";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

const NOW = Date.UTC(2026, 9, 16, 3);
const GB = 1e9;

// Bytes per S3 prefix and per the file system disk, filled per test.
const stored = vi.hoisted(() => new Map<string, number>());
const disks = vi.hoisted(() => new Map<string, number>());

// Only the S3 listing is replaced; the snapshot's reads and writes stay real.
vi.mock("../model/s3", async (importOriginal) => {
  const original = await importOriginal<typeof import("../model/s3")>();

  return {
    ...original,
    listS3Prefix: async (bucket: string, prefix: string) => {
      const size = stored.get(`${bucket}/${prefix}`);

      return size === undefined ? [] : [{ key: `${prefix}x`, size: size }];
    },
  };
});

afterEach(() => {
  stored.clear();
  disks.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

test("bills each project its own workspaces and the account everything, listing disks once", async () => {
  vi.useFakeTimers({ now: NOW });
  let listings = 0;
  vi.stubEnv("FILESYSTEM_BUCKET_NAME", "fs");
  vi.stubEnv("SKILLS_BUCKET_NAME", "skills");
  vi.stubEnv("FILE_SYSTEM_URL", "http://file-system.test");
  vi.stubEnv(
    "FILE_SYSTEM_ADMIN_SECRET",
    "admin-secret-0123456789abcdef0123456789",
  );
  vi.stubGlobal("fetch", async (url: string): Promise<Response> => {
    const id = new URL(url).pathname.split("/")[3];
    if (!id) listings++;

    return Response.json(
      id ? { bytes: disks.get(id) } : { disks: [...disks.keys()] },
    );
  });
  const t = convexTest(schema, modules);
  const seeded = await t.run(async (ctx) => {
    const orgId = await ctx.db.insert("orgs", {
      name: "beeblast",
      slug: "beeblast",
      ownerAuthId: "auth_owner",
      plan: "pro",
      createdAt: NOW,
    });
    const accountId = await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "beeblast",
      secretHash: "hash",
      status: "active" as const,
      createdAt: NOW,
      updatedAt: NOW,
    });
    const project = async (name: string): Promise<Id<"projects">> =>
      await ctx.db.insert("projects", {
        authId: "auth_owner",
        orgId: orgId,
        name: name,
        slug: name,
        updatedAt: NOW,
      });
    // A second account with a workspace of its own: the run still lists the disks once.
    const otherAccount = await ctx.db.insert("accounts", {
      orgId: await ctx.db.insert("orgs", {
        name: "other",
        slug: "other",
        ownerAuthId: "auth_other",
        plan: "pro",
        createdAt: NOW,
      }),
      username: "other",
      secretHash: "other-hash",
      status: "active" as const,
      createdAt: NOW,
      updatedAt: NOW,
    });
    await ctx.db.insert("workspaceConfigs", {
      accountId: otherAccount,
      name: "other",
      config: {},
      createdAt: NOW,
      updatedAt: NOW,
    });
    const support = await project("support");
    const sales = await project("sales");
    const workspace = async (
      name: string,
      projectId?: Id<"projects">,
      config: Record<string, unknown> = {},
    ): Promise<Id<"workspaceConfigs">> =>
      await ctx.db.insert("workspaceConfigs", {
        accountId: accountId,
        ...(projectId ? { projectId: projectId } : {}),
        name: name,
        config: config,
        createdAt: NOW,
        updatedAt: NOW,
      });

    return {
      accountId: accountId,
      support: support,
      sales: sales,
      workspaces: {
        supportA: await workspace("a", support),
        supportB: await workspace("b", support),
        sales: await workspace("c", sales),
        shared: await workspace("shared"),
        ownBucket: await workspace("own", sales, {
          storage: { provider: "s3", bucket: "customer", prefix: "a/" },
        }),
      },
    };
  });
  const holds = async (
    workspaceId: Id<"workspaceConfigs">,
    bytes: number,
  ): Promise<void> => {
    disks.set(await workspaceNamespace(seeded.accountId, workspaceId), bytes);
  };
  await holds(seeded.workspaces.supportA, 1.5 * GB);
  // An isolated folder is a disk of its own, billed to its workspace.
  disks.set(
    `${await workspaceNamespace(seeded.accountId, seeded.workspaces.supportA)}-0123456789abcdef0123`,
    0.5 * GB,
  );
  await holds(seeded.workspaces.ownBucket, 9 * GB);
  await holds(seeded.workspaces.supportB, 1 * GB);
  await holds(seeded.workspaces.sales, 0);
  await holds(seeded.workspaces.shared, 4 * GB);
  stored.set(`skills/${seeded.accountId}/`, 0.5 * GB);

  await t.action(internal.aws.storageMeter.snapshotAll, {});
  await t.finishAllScheduledFunctions(vi.runAllTimers);

  const { meter, days } = await t.run(async (ctx) => ({
    meter: await ctx.db
      .query("usageMeters")
      .filter((q) => q.eq(q.field("accountId"), seeded.accountId))
      .unique(),
    days: await ctx.db.query("usageProjectDays").collect(),
  }));
  expect(listings).toBe(1);
  expect(meter?.storageGb).toBeCloseTo(7.5, 9);
  const byProject = new Map(days.map((day) => [day.projectId, day]));
  expect(byProject.get(seeded.support)?.storageGb).toBeCloseTo(3, 9);
  expect(byProject.get(seeded.sales)?.storageGb).toBe(0);
  expect(days).toHaveLength(2);
});

test("a file server that does not answer leaves out only what the disks hold, and the run fails", async () => {
  vi.useFakeTimers({ now: NOW });
  vi.stubEnv("FILESYSTEM_BUCKET_NAME", "fs");
  vi.stubEnv("SKILLS_BUCKET_NAME", "skills");
  vi.stubEnv("FILE_SYSTEM_URL", undefined);
  const t = convexTest(schema, modules);
  const accountIds = await t.run(async (ctx) => {
    const ids: Id<"accounts">[] = [];
    for (const name of ["first", "second"]) {
      const orgId = await ctx.db.insert("orgs", {
        name: name,
        slug: name,
        ownerAuthId: `auth_${name}`,
        plan: "pro",
        createdAt: NOW,
      });
      const accountId = await ctx.db.insert("accounts", {
        orgId: orgId,
        username: name,
        secretHash: name,
        status: "active" as const,
        createdAt: NOW,
        updatedAt: NOW,
      });
      await ctx.db.insert("workspaceConfigs", {
        accountId: accountId,
        projectId: await ctx.db.insert("projects", {
          authId: `auth_${name}`,
          orgId: orgId,
          name: name,
          slug: name,
          updatedAt: NOW,
        }),
        name: name,
        config: {},
        createdAt: NOW,
        updatedAt: NOW,
      });
      ids.push(accountId);
    }

    return ids;
  });
  for (const id of accountIds) stored.set(`skills/${id}/`, 2 * GB);

  await expect(
    t.action(internal.aws.storageMeter.snapshotAll, {}),
  ).rejects.toThrow("FILE_SYSTEM_URL");
  await t.finishAllScheduledFunctions(vi.runAllTimers);

  const { meters, days } = await t.run(async (ctx) => ({
    meters: await ctx.db.query("usageMeters").collect(),
    days: await ctx.db.query("usageProjectDays").collect(),
  }));
  expect(meters.map(({ storageGb }) => storageGb)).toEqual([2, 2]);
  // Unknown is not 0 GB.
  expect(days).toEqual([]);
});
