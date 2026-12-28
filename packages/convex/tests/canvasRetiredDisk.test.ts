/// <reference types="vite/client" />

import cronsComponent from "@convex-dev/crons/test";
import workosTest from "@convex-dev/workos-authkit/test";
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { api, components } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { CanvasNode } from "../model/canvasShapes";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

const AUTH_ID = "user_retired_disk";
const DISK = { storage: { provider: "disk" } };

type T = ReturnType<typeof convexTest>;
interface Seed {
  projectId: Id<"projects">;
  stageId: Id<"stages">;
  diskId: Id<"workspaceConfigs">;
}

test("an old disk workspace does not block saving the rest of the canvas", async () => {
  const t = convexTest(schema, modules);
  const seeded = await seed(t);

  await save(t, seeded, [
    card("old", { resourceId: seeded.diskId, config: DISK }),
    card("fresh", { config: { storage: { provider: "s3" } } }),
  ]);

  const rows = await workspaces(t);
  expect(rows.map(({ name }) => name).sort()).toEqual(["fresh", "old"]);
  expect(rows.find(({ name }) => name === "old")?.config).toEqual(DISK);
});

test("a renamed disk workspace keeps the storage its files are in", async () => {
  const t = convexTest(schema, modules);
  const seeded = await seed(t);

  const saved = await save(t, seeded, [
    card("renamed", {
      resourceId: seeded.diskId,
      config: { ...DISK, isolation: "conversation" },
    }),
  ]);

  expect(await workspaces(t)).toMatchObject([
    { name: "renamed", config: DISK },
  ]);
  expect(saved.nodes[0]?.data.config).toEqual(DISK);
});

test("a save without an old disk workspace's card keeps the workspace, as its sandbox has its only files", async () => {
  const t = convexTest(schema, modules);
  const seeded = await seed(t);

  await save(t, seeded, [
    card("old", { resourceId: seeded.diskId, config: DISK }),
  ]);
  await save(t, seeded, []);

  expect(await workspaces(t)).toMatchObject([{ name: "old", config: DISK }]);
});

test("a new workspace on the disk provider is refused", async () => {
  const t = convexTest(schema, modules);
  const seeded = await seed(t);

  await expect(
    save(t, seeded, [card("new", { config: DISK })]),
  ).rejects.toThrow('"disk" was removed');
});

function card(label: string, data: Record<string, unknown>): CanvasNode {
  return {
    id: `node-${label}`,
    type: "workspace",
    position: { x: 0, y: 0 },
    data: { label: label, ...data },
  };
}

async function save(
  t: T,
  { projectId, stageId }: Seed,
  nodes: CanvasNode[],
): Promise<{ nodes: CanvasNode[] }> {
  return await t
    .withIdentity({ subject: AUTH_ID })
    .mutation(api.canvas.saveLayout, {
      projectId: projectId,
      stageId: stageId,
      nodes: nodes,
      edges: [],
    });
}

async function seed(t: T): Promise<Seed> {
  workosTest.register(t);
  cronsComponent.register(t);
  const now = new Date().toISOString();
  await t.mutation(components.workOSAuthKit.lib.onWebhookEvent, {
    event: {
      id: "evt_retired_disk",
      event: "user.created",
      createdAt: now,
      data: {
        id: AUTH_ID,
        email: "owner@example.com",
        emailVerified: true,
        metadata: {},
        createdAt: now,
        updatedAt: now,
      },
    },
  });

  return await t.run(async (ctx) => {
    const at = Date.now();
    const orgId = await ctx.db.insert("orgs", {
      name: "beeblast",
      slug: "beeblast",
      ownerAuthId: AUTH_ID,
      plan: "free" as const,
      createdAt: at,
    });
    const userId = await ctx.db.insert("users", {
      authId: AUTH_ID,
      email: "owner@example.com",
      name: "Owner",
      plan: "free" as const,
    });
    await ctx.db.insert("orgMembers", {
      orgId: orgId,
      userId: userId,
      role: "owner" as const,
      createdAt: at,
    });
    const accountId = await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "beeblast-dev",
      secretHash: "hash-retired-disk",
      status: "active" as const,
      createdAt: at,
      updatedAt: at,
    });
    const projectId = await ctx.db.insert("projects", {
      orgId: orgId,
      authId: AUTH_ID,
      name: "Retired",
      slug: "retired",
      updatedAt: at,
    });
    const stageId = await ctx.db.insert("stages", {
      authId: AUTH_ID,
      projectId: projectId,
      name: "development",
      kind: "development" as const,
      isDefault: true,
      updatedAt: at,
    });
    const diskId = await ctx.db.insert("workspaceConfigs", {
      accountId: accountId,
      projectId: projectId,
      stageId: stageId,
      name: "old",
      config: DISK,
      managedBy: "dashboard" as const,
      createdAt: at,
      updatedAt: at,
    });

    return { projectId: projectId, stageId: stageId, diskId: diskId };
  });
}

async function workspaces(t: T): Promise<Doc<"workspaceConfigs">[]> {
  return await t.run(
    async (ctx) => await ctx.db.query("workspaceConfigs").collect(),
  );
}
