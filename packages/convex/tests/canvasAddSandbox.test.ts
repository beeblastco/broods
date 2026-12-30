/// <reference types="vite/client" />

import cronsComponent from "@convex-dev/crons/test";
import workosTest from "@convex-dev/workos-authkit/test";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, components, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { accountCipher } from "../model/accountKeys";
import { sha256Hex } from "../model/accountSecrets";
import { decryptSandboxConfig } from "../model/cliSync";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

const AUTH_ID = "user_add_sandbox";
const CONFIG = { provider: "lambda", permissionMode: "ask" };
const KEY_BODY = "aB3-_xYzaB3-_xYzaB3-_xYzaB3-_xYzaB3-_xYzabc";
const ACCOUNT_KEY = `bask_${KEY_BODY}`;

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

test("a canvas save refuses a retired mount option typed into a config, and saves without it", async () => {
  const t = convexTest(schema, modules);
  const scope = await seed(t);
  const caller = t.withIdentity({ subject: AUTH_ID });
  await caller.mutation(api.canvas.addSandbox, {
    ...scope,
    name: "builder",
    config: CONFIG,
  });
  const layout = (await caller.query(api.canvas.getByProject, scope))!;
  const saveConfig = async (
    config: Record<string, unknown>,
  ): Promise<unknown> =>
    await caller.mutation(api.canvas.saveLayout, {
      ...scope,
      nodes: layout.nodes.map((node) => ({
        ...node,
        data: { ...node.data, config: config },
      })),
      edges: layout.edges,
    });

  await expect(
    saveConfig({ ...CONFIG, options: { mountAwsS3Buckets: true } }),
  ).rejects.toThrow("config.options.mountAwsS3Buckets was removed");
  await expect(
    caller.mutation(api.canvas.addSandbox, {
      ...scope,
      name: "tester",
      config: { ...CONFIG, options: { s3Endpoint: "https://s3.example.com" } },
    }),
  ).rejects.toThrow("config.options.s3Endpoint was removed");
  await saveConfig({ ...CONFIG, permissionMode: "bypass" });
});

test("the CLI adds the same card, and --agent wires a dashboard agent only", async () => {
  const t = convexTest(schema, modules);
  const scope = await seed(t);
  const caller = t.withIdentity({ subject: AUTH_ID });
  const agents = await t.run(async (ctx) => {
    const agent = async (
      name: string,
      managedBy?: "cli",
    ): Promise<Id<"agentConfigs">> =>
      await ctx.db.insert("agentConfigs", {
        ...scope,
        authId: AUTH_ID,
        name: name,
        managedBy: managedBy,
        updatedAt: Date.now(),
      });
    const support = await agent("support");
    await agent("coded", "cli");
    await ctx.db.insert("canvasLayouts", {
      ...scope,
      authId: AUTH_ID,
      nodes: [
        {
          id: "a1",
          type: "agent",
          position: { x: 0, y: 0 },
          data: { label: "support", agentConfigId: support },
        },
      ],
      edges: [],
      updatedAt: Date.now(),
    });

    return { support: support };
  });
  const add = async (
    name: string,
    agent?: string,
  ): Promise<{ nodeId: string; sandboxId: Id<"sandboxConfigs"> }> =>
    await t.mutation(internal.canvas.addSandboxBySecretHash, {
      secretHash: await sha256Hex(ACCOUNT_KEY),
      project: "add",
      stage: "development",
      name: name,
      config: CONFIG,
      agent: agent,
      actorKind: "cli",
      actorId: AUTH_ID,
    });

  const added = await add("builder", "support");
  const layout = (await caller.query(api.canvas.getByProject, scope))!;
  const stored = await t.run(async (ctx) => ({
    agent: await ctx.db.get(agents.support),
    sandbox: await ctx.db.get(added.sandboxId),
    audits: await ctx.db.query("auditEvents").collect(),
  }));

  expect(layout.edges).toEqual([
    { id: `xy-edge__a1-${added.nodeId}`, source: "a1", target: added.nodeId },
  ]);
  expect(stored.agent?.extraConfig?.sandboxes).toEqual([added.sandboxId]);
  expect(stored.sandbox).toMatchObject({
    name: "builder",
    managedBy: "dashboard",
  });
  expect(stored.audits.map((event) => event.resource.name)).toEqual([
    "builder",
  ]);
  await expect(add("other", "coded")).rejects.toThrow("defined in code");
  await expect(add("other", "missing")).rejects.toThrow("not found");
  expect(
    await t.run(async (ctx) => await ctx.db.query("sandboxConfigs").collect()),
  ).toHaveLength(1);
});

test("POST .../sandboxes adds a default sandbox and refuses a bad body", async () => {
  const t = convexTest(schema, modules);
  await seed(t);
  const post = async (body: unknown): Promise<Response> =>
    await t.fetch("/v1/account/projects/add/stages/development/sandboxes", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ACCOUNT_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

  const created = await post({ name: "builder" });
  const rows = await t.run(
    async (ctx) => await ctx.db.query("sandboxConfigs").collect(),
  );

  expect(created.status).toBe(201);
  expect(await created.json()).toEqual({
    sandboxId: rows[0]._id,
    name: "builder",
  });
  expect((await post({ name: "builder" })).status).toBe(409);
  expect((await post({ name: "x", config: { provider: "nope" } })).status).toBe(
    400,
  );
  expect((await post({ name: "y", agent: "missing" })).status).toBe(404);
  expect(rows).toHaveLength(1);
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

test("a canvas edit keeps the settings its card never shows", async () => {
  const t = convexTest(schema, modules);
  const scope = await seed(t);
  const caller = t.withIdentity({ subject: AUTH_ID });
  const stored = {
    ...CONFIG,
    envVars: { API_KEY: "kept" },
    options: { region: "eu-west-1" },
    timeout: 60,
  };
  const { sandboxId } = await caller.mutation(api.canvas.addSandbox, {
    ...scope,
    name: "builder",
    config: stored,
  });
  const readConfig = async (): Promise<Record<string, unknown>> =>
    await t.run(async (ctx) => {
      const row = (await ctx.db.get(sandboxId))!;

      return await decryptSandboxConfig(
        row,
        await accountCipher(ctx, row.accountId),
      );
    });
  const save = async (
    data: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const layout = (await caller.query(api.canvas.getByProject, scope))!;
    const [card] = layout.nodes;
    await caller.mutation(api.canvas.saveLayout, {
      ...scope,
      nodes: [{ ...card, data: { ...card.data, ...data } }],
      edges: [],
    });

    return await readConfig();
  };

  await t.run(
    async (ctx) => await ctx.db.patch(sandboxId, { description: "Build box" }),
  );

  expect(await save({ label: "renamed" })).toEqual(stored);
  expect(
    await save({ config: { ...CONFIG, permissionMode: "bypass" } }),
  ).toEqual({ ...stored, permissionMode: "bypass" });
  expect(await t.run(async (ctx) => await ctx.db.get(sandboxId))).toMatchObject(
    { name: "renamed", description: "Build box" },
  );

  // A name the API set is not the card's to put back.
  await t.run(async (ctx) => await ctx.db.patch(sandboxId, { name: "ci-box" }));
  await save({ config: { ...CONFIG, permissionMode: "edit" } });
  expect((await t.run(async (ctx) => await ctx.db.get(sandboxId)))?.name).toBe(
    "ci-box",
  );

  // A new card without a config that finds the row by its name takes and shows the row's.
  await t.run(async (ctx) => {
    const layout = (await ctx.db.query("canvasLayouts").first())!;
    await ctx.db.patch(layout._id, { nodes: [] });
  });
  const taken = await caller.mutation(api.canvas.saveLayout, {
    ...scope,
    nodes: [
      {
        id: "new-card",
        type: "sandbox",
        position: { x: 0, y: 0 },
        data: { label: "ci-box" },
      },
    ],
    edges: [],
  });
  expect(await readConfig()).toEqual({ ...stored, permissionMode: "edit" });
  expect(taken.nodes[0].data.config).toEqual({
    ...CONFIG,
    permissionMode: "edit",
  });

  await t.run(
    async (ctx) => await ctx.db.patch(sandboxId, { encryptionTag: "broken" }),
  );
  await expect(save({ config: CONFIG })).rejects.toThrow("cannot be read");
});

test("a new card that takes over a sandbox's name gets only the settings it shows", async () => {
  const t = convexTest(schema, modules);
  const scope = await seed(t);
  const caller = t.withIdentity({ subject: AUTH_ID });
  const { sandboxId } = await caller.mutation(api.canvas.addSandbox, {
    ...scope,
    name: "builder",
    config: {
      ...CONFIG,
      envVars: { API_KEY: "old" },
      network: { mode: "allow-all" },
      persistent: true,
    },
  });
  await t.run(async (ctx) => {
    const layout = (await ctx.db.query("canvasLayouts").first())!;
    await ctx.db.patch(layout._id, { nodes: [] });
  });

  const saved = await caller.mutation(api.canvas.saveLayout, {
    ...scope,
    nodes: [
      {
        id: "new-card",
        type: "sandbox",
        position: { x: 0, y: 0 },
        data: { label: "builder", config: CONFIG },
      },
    ],
    edges: [],
  });
  const config = await t.run(async (ctx) => {
    const row = (await ctx.db.get(sandboxId))!;

    return await decryptSandboxConfig(
      row,
      await accountCipher(ctx, row.accountId),
    );
  });

  expect(saved.nodes[0].data.resourceId).toBe(sandboxId);
  expect(config).toEqual(CONFIG);
});

test("renaming a card shows the access the API turned on", async () => {
  const t = convexTest(schema, modules);
  const scope = await seed(t);
  const caller = t.withIdentity({ subject: AUTH_ID });
  await caller.mutation(api.canvas.addSandbox, {
    ...scope,
    name: "builder",
    config: { ...CONFIG, network: { mode: "allow-all" }, persistent: true },
  });
  const layout = (await caller.query(api.canvas.getByProject, scope))!;
  const [card] = layout.nodes;
  const stale = { ...card, data: { ...card.data, config: CONFIG } };
  await t.run(
    async (ctx) =>
      await ctx.db.patch((await ctx.db.query("canvasLayouts").first())!._id, {
        nodes: [stale],
      }),
  );

  const saved = await caller.mutation(api.canvas.saveLayout, {
    ...scope,
    nodes: [{ ...stale, data: { ...stale.data, label: "renamed" } }],
    edges: [],
  });

  expect(saved.nodes[0].data.config).toEqual({
    ...CONFIG,
    network: { mode: "allow-all" },
    persistent: true,
  });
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
      secretHash: await sha256Hex(ACCOUNT_KEY),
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
