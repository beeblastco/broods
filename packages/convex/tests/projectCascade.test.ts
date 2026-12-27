/// <reference types="vite/client" />
import cronsComponent from "@convex-dev/crons/test";
import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import { purgeProject } from "../model/cascade";
import { workspaceNamespace } from "../model/workspaceRules";
import schema from "../schema";
import { everyPass } from "./workspaces.helper";

const { destroyed } = vi.hoisted(() => ({
  destroyed: vi.fn(async (_namespace: string): Promise<number> => 1),
}));

vi.mock("../model/fileSystem", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../model/fileSystem")>()),
  destroyFileSystemWorkspace: destroyed,
}));

const modules = import.meta.glob("../**/*.ts");

// An own bucket's disk goes too: the file server forgets it, and its files stay in that bucket.
test("project deletion drops the file system disks of every workspace it held", async () => {
  vi.useFakeTimers();

  try {
    const t = convexTest(schema, modules);
    const { accountId, projectId, workspaceId, ownBucketId } = await t.run(
      async (ctx) => {
        const now = Date.now();
        const orgId = await ctx.db.insert("orgs", {
          name: "beeblast",
          slug: "beeblast",
          ownerAuthId: "auth_owner",
          plan: "free",
          createdAt: now,
        });
        const accountId = await ctx.db.insert("accounts", {
          orgId: orgId,
          username: "beeblast",
          secretHash: "hash",
          status: "active",
          createdAt: now,
          updatedAt: now,
        });
        const projectId = await ctx.db.insert("projects", {
          authId: "auth_owner",
          orgId: orgId,
          name: "demo-app",
          slug: "demo-app",
          updatedAt: now,
        });
        const stageId = await ctx.db.insert("stages", {
          authId: "auth_owner",
          projectId: projectId,
          name: "Development",
          kind: "development",
          isDefault: true,
          updatedAt: now,
        });
        const workspaceId = await ctx.db.insert("workspaceConfigs", {
          accountId: accountId,
          projectId: projectId,
          stageId: stageId,
          name: "repo",
          config: { storage: { provider: "s3" } },
          createdAt: now,
          updatedAt: now,
        });
        const ownBucketId = await ctx.db.insert("workspaceConfigs", {
          accountId: accountId,
          projectId: projectId,
          stageId: stageId,
          name: "customer-files",
          config: {
            storage: {
              provider: "s3",
              bucket: "customer-owned-bucket",
              prefix: "broods",
            },
          },
          createdAt: now,
          updatedAt: now,
        });

        return {
          accountId: accountId,
          projectId: projectId,
          workspaceId: workspaceId,
          ownBucketId: ownBucketId,
        };
      },
    );

    await t.run(async (ctx) => {
      await purgeProject(ctx, projectId);
    });
    await everyPass(t);

    // More than once each: a run admitted before the delete may still make a disk.
    expect(
      new Set(destroyed.mock.calls.map(([namespace]) => namespace)),
    ).toEqual(
      new Set([
        await workspaceNamespace(accountId, workspaceId),
        await workspaceNamespace(accountId, ownBucketId),
      ]),
    );
  } finally {
    vi.useRealTimers();
  }
});

test("project deletion drains cron run history in scheduled batches", async () => {
  vi.useFakeTimers();

  try {
    const t = convexTest(schema, modules);
    cronsComponent.register(t);
    const { accountId, projectId, cronId } = await t.run(async (ctx) => {
      const now = Date.now();
      const orgId = await ctx.db.insert("orgs", {
        name: "beeblast",
        slug: "beeblast",
        ownerAuthId: "auth_owner",
        plan: "free",
        createdAt: now,
      });
      const accountId = await ctx.db.insert("accounts", {
        orgId: orgId,
        username: "beeblast",
        secretHash: "hash",
        status: "active",
        createdAt: now,
        updatedAt: now,
      });
      const projectId = await ctx.db.insert("projects", {
        authId: "auth_owner",
        orgId: orgId,
        name: "demo-app",
        slug: "demo-app",
        updatedAt: now,
      });
      const stageId = await ctx.db.insert("stages", {
        authId: "auth_owner",
        projectId: projectId,
        name: "Development",
        kind: "development",
        isDefault: true,
        updatedAt: now,
      });
      const agentId = await ctx.db.insert("agents", {
        accountId: accountId,
        name: "scheduler-agent",
        createdAt: now,
        updatedAt: now,
      });
      await ctx.db.insert("agentConfigs", {
        authId: "auth_owner",
        name: "scheduler-agent",
        agentId: agentId,
        projectId: projectId,
        stageId: stageId,
        updatedAt: now,
      });
      const cronId = await ctx.db.insert("crons", {
        accountId: accountId,
        name: "nightly",
        agentId: agentId,
        events: [],
        scheduleExpression: "cron(0 0 * * ? *)",
        status: "active",
        createdAt: now,
        updatedAt: now,
      });
      // More runs than one deletion batch holds, so the drain must reschedule.
      for (let index = 0; index < 120; index += 1) {
        await ctx.db.insert("cronRuns", {
          accountId: accountId,
          cronId: cronId,
          eventId: `event-${index}`,
          conversationKey: `cron:${index}`,
          status: "completed",
          startedAt: now - index,
        });
      }

      return { accountId: accountId, projectId: projectId, cronId: cronId };
    });

    await t.run(async (ctx) => {
      await purgeProject(ctx, projectId);
    });

    // The cron row goes in the purge transaction; its run history drains afterwards.
    await t.run(async (ctx) => {
      expect(await ctx.db.get(cronId)).toBeNull();
    });

    await t.finishAllScheduledFunctions(() => vi.runAllTimers());

    await t.run(async (ctx) => {
      const runs = await ctx.db
        .query("cronRuns")
        .withIndex("by_accountId_and_cronId_and_startedAt", (q) =>
          q.eq("accountId", accountId).eq("cronId", cronId),
        )
        .collect();
      expect(runs).toHaveLength(0);
    });
  } finally {
    vi.useRealTimers();
  }
});

test("project deletion skips a workspace file whose blob is already gone", async () => {
  const t = convexTest(schema, modules);
  const { projectId, fileId } = await t.run(async (ctx) => {
    const now = Date.now();
    const orgId = await ctx.db.insert("orgs", {
      name: "beeblast",
      slug: "beeblast",
      ownerAuthId: "auth_owner",
      plan: "free",
      createdAt: now,
    });
    const projectId = await ctx.db.insert("projects", {
      authId: "auth_owner",
      orgId: orgId,
      name: "demo-app",
      slug: "demo-app",
      updatedAt: now,
    });
    const storageId = await ctx.storage.store(new Blob(["# skill"]));
    const fileId = await ctx.db.insert("workspaceFiles", {
      authId: "auth_owner",
      projectId: projectId,
      nodeId: "node-1",
      path: "SKILL.md",
      name: "SKILL.md",
      isFolder: false,
      storageId: storageId,
      createdAt: now,
      updatedAt: now,
    });
    await ctx.storage.delete(storageId);

    return { projectId: projectId, fileId: fileId };
  });

  await t.run(async (ctx) => {
    await purgeProject(ctx, projectId);
  });

  await t.run(async (ctx) => {
    expect(await ctx.db.get(fileId)).toBeNull();
    expect(await ctx.db.get(projectId)).toBeNull();
  });
});
