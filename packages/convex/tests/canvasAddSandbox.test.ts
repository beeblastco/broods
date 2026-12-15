/// <reference types="vite/client" />

import cronsComponent from "@convex-dev/crons/test";
import workosTest from "@convex-dev/workos-authkit/test";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, components } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

const AUTH_ID = "user_add_sandbox";
const CONFIG = { provider: "lambda", permissionMode: "ask" };

type T = ReturnType<typeof convexTest>;
type Scope = { projectId: Id<"projects">; stageId: Id<"stages"> };

beforeEach(() => {
  vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

test("a sandbox added off the canvas gets a card and survives a canvas save that prunes", async () => {
  const t = convexTest(schema, modules);
  const scope = await seed(t);
  const caller = t.withIdentity({ subject: AUTH_ID });

  const added = await caller.mutation(api.canvas.addSandbox, {
    ...scope,
    name: " builder ",
    config: CONFIG,
  });
  const layout = (await caller.query(api.canvas.getByProject, scope))!;
  const card = layout.nodes.find((node) => node.id === added.nodeId)!;
  const second = await caller.mutation(api.canvas.addSandbox, {
    ...scope,
    name: "tester",
    config: CONFIG,
  });
  // Dropping the second card changes the referenced set, so the save prunes.
  const saved = await caller.mutation(api.canvas.saveLayout, {
    ...scope,
    nodes: layout.nodes,
    edges: layout.edges,
  });
  const rows = await t.run(
    async (ctx) => await ctx.db.query("sandboxConfigs").collect(),
  );

  expect(card).toMatchObject({
    type: "sandbox",
    data: { label: "builder", resourceId: added.sandboxId, config: CONFIG },
  });
  expect(layout.edges).toEqual([]);
  expect(saved.nodes.map((node) => node.id)).toEqual([added.nodeId]);
  expect(rows.map((row) => row._id)).toEqual([added.sandboxId]);
  expect(rows[0]).toMatchObject({
    name: "builder",
    managedBy: "dashboard",
    stageId: scope.stageId,
  });
  expect(rows[0].encryptedConfig).toBeTruthy();
  expect(second.sandboxId).not.toBe(added.sandboxId);
});

test("a second sandbox of the same name is refused, and two cards never overlap", async () => {
  const t = convexTest(schema, modules);
  const scope = await seed(t);
  const caller = t.withIdentity({ subject: AUTH_ID });

  await caller.mutation(api.canvas.addSandbox, {
    ...scope,
    name: "builder",
    config: CONFIG,
  });
  await caller.mutation(api.canvas.addSandbox, {
    ...scope,
    name: "tester",
    config: CONFIG,
  });
  const layout = (await caller.query(api.canvas.getByProject, scope))!;

  await expect(
    caller.mutation(api.canvas.addSandbox, {
      ...scope,
      name: "builder",
      config: CONFIG,
    }),
  ).rejects.toThrow("already exists in this stage");
  expect(layout.nodes[0].position).not.toEqual(layout.nodes[1].position);
});

test("a canvas save from before the add keeps the new card, a later one can delete it", async () => {
  const t = convexTest(schema, modules);
  const scope = await seed(t);
  const caller = t.withIdentity({ subject: AUTH_ID });
  await caller.mutation(api.canvas.addSandbox, {
    ...scope,
    name: "first",
    config: CONFIG,
  });
  const stale = (await caller.query(api.canvas.getByProject, scope))!;
  vi.useFakeTimers({ now: Date.now() + 1000 });
  const added = await caller.mutation(api.canvas.addSandbox, {
    ...scope,
    name: "second",
    config: CONFIG,
  });
  vi.useRealTimers();
  const ids = async (): Promise<Id<"sandboxConfigs">[]> =>
    await t.run(async (ctx) =>
      (await ctx.db.query("sandboxConfigs").collect()).map((row) => row._id),
    );

  const kept = await caller.mutation(api.canvas.saveLayout, {
    ...scope,
    nodes: stale.nodes,
    edges: stale.edges,
    seen: stale.updatedAt,
  });
  expect(kept.nodes.map((node) => node.id)).toContain(added.nodeId);
  expect(await ids()).toContain(added.sandboxId);

  const fresh = (await caller.query(api.canvas.getByProject, scope))!;
  await caller.mutation(api.canvas.saveLayout, {
    ...scope,
    nodes: stale.nodes,
    edges: stale.edges,
    seen: fresh.updatedAt,
  });
  expect(await ids()).not.toContain(added.sandboxId);
});

async function seed(t: T): Promise<Scope> {
  workosTest.register(t);
  cronsComponent.register(t);
  const createdAt = new Date().toISOString();
  await t.mutation(components.workOSAuthKit.lib.onWebhookEvent, {
    event: {
      id: "evt_add_sandbox",
      event: "user.created",
      createdAt: createdAt,
      data: {
        id: AUTH_ID,
        email: "owner@example.com",
        emailVerified: true,
        metadata: {},
        createdAt: createdAt,
        updatedAt: createdAt,
      },
    },
  });

  return await t.run(async (ctx): Promise<Scope> => {
    const now = Date.now();
    const orgId = await ctx.db.insert("orgs", {
      name: "acme",
      slug: "acme",
      ownerAuthId: AUTH_ID,
      plan: "free",
      createdAt: now,
    });
    const userId = await ctx.db.insert("users", {
      authId: AUTH_ID,
      email: "owner@example.com",
      name: "Owner",
      plan: "free",
    });
    await ctx.db.insert("orgMembers", {
      orgId: orgId,
      userId: userId,
      role: "owner",
      createdAt: now,
    });
    await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "acme-dev",
      secretHash: "hash-add-sandbox",
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    const projectId = await ctx.db.insert("projects", {
      authId: AUTH_ID,
      orgId: orgId,
      name: "Add",
      slug: "add",
      updatedAt: now,
    });
    const stageId = await ctx.db.insert("stages", {
      authId: AUTH_ID,
      projectId: projectId,
      name: "development",
      kind: "development",
      isDefault: true,
      updatedAt: now,
    });

    return { projectId: projectId, stageId: stageId };
  });
}
