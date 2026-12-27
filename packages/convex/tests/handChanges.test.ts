/// <reference types="vite/client" />

import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { sha256Hex } from "../model/accountSecrets";
import { appendAuditEvent, type AuditActor } from "../model/auditEvents";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

const KEY_BODY = "aB3-_xYzaB3-_xYzaB3-_xYzaB3-_xYzaB3-_xYzabc";
const ACCOUNT_KEY = `bask_${KEY_BODY}`;
const T0 = 1_800_000_000_000;
const ANN: AuditActor = { kind: "dashboardUser", id: "u_ann", name: "Ann" };
const API: AuditActor = { kind: "apiAccountSecret" };
const DEPLOY: AuditActor = { kind: "cli", id: "u_ann" };

type T = ReturnType<typeof convexTest>;
type Scope = {
  accountId: Id<"accounts">;
  projectId: Id<"projects">;
  stageId: Id<"stages">;
};

beforeEach((): void => {
  vi.useFakeTimers({ now: T0 });
});
afterEach((): void => {
  vi.useRealTimers();
});

test("a stage that never synced has nothing to compare", async (): Promise<void> => {
  const t = convexTest(schema, modules);
  const scope = await seed(t);
  await sandbox(t, scope, "builder", "dashboard");

  expect(await handChanges(t)).toBeNull();
});

test("only what people changed after the last sync is listed", async (): Promise<void> => {
  const t = convexTest(schema, modules);
  const scope = await seed(t);
  await sandbox(t, scope, "old-manual", "dashboard");
  await audit(t, scope, ANN, "updated", "agent", "before-sync");
  vi.setSystemTime(T0 + 10);
  await t.run(async (ctx) => {
    await ctx.db.insert("stageSyncs", {
      stageId: scope.stageId,
      revision: 1,
      syncedAt: T0 + 10,
    });
  });

  vi.setSystemTime(T0 + 20);
  await sandbox(t, scope, "builder", "dashboard");
  await sandbox(t, scope, "from-code", "cli");
  await t.run(async (ctx) => {
    await ctx.db.insert("agentConfigs", {
      authId: "auth_owner",
      name: "support",
      agentId: "agent_support",
      projectId: scope.projectId,
      stageId: scope.stageId,
      managedBy: "cli",
      updatedAt: Date.now(),
    });
    // The agents API writes its events without a stage.
    await appendAuditEvent(ctx.db, {
      accountId: scope.accountId,
      actor: API,
      action: "updated",
      resource: { kind: "agent", id: "agent_support", name: "support" },
      summary: "Agent updated",
    });
    await appendAuditEvent(ctx.db, {
      accountId: scope.accountId,
      actor: API,
      action: "updated",
      resource: { kind: "agent", id: "agent_other_stage", name: "stranger" },
      summary: "Agent updated",
    });
  });
  vi.setSystemTime(T0 + 30);
  await audit(t, scope, API, "deleted", "sandbox", "scratch");
  await audit(t, scope, DEPLOY, "deleted", "sandbox", "pruned-by-dev");
  await audit(t, scope, ANN, "created", "agent", "helper");
  await audit(t, scope, ANN, "updated", "agent", "helper");
  await audit(t, scope, ANN, "created", "workspace", "gone-again");
  await audit(t, scope, ANN, "deleted", "workspace", "gone-again");
  await audit(t, scope, ANN, "set", "environmentVariable", "OPENAI_KEY");
  await t.run(async (ctx) => {
    // An agent the API parked in this stage.
    await ctx.db.insert("agentConfigs", {
      authId: "auth_owner",
      name: "sdk-made",
      agentId: "agent_sdk",
      projectId: scope.projectId,
      stageId: scope.stageId,
      managedBy: "api",
      updatedAt: Date.now(),
    });
    await appendAuditEvent(ctx.db, {
      accountId: scope.accountId,
      actor: API,
      action: "created",
      resource: { kind: "agent", id: "agent_sdk", name: "sdk-made" },
      summary: "Agent created",
    });
    for (let turn = 0; turn < 400; turn += 1) {
      await appendAuditEvent(ctx.db, {
        accountId: scope.accountId,
        actor: { kind: "service" },
        action: "run.completed",
        resource: { kind: "run", id: `run_${turn}` },
        summary: "Run completed",
      });
    }
  });
  await audit(
    t,
    { ...scope, stageId: await otherStage(t, scope) },
    ANN,
    "updated",
    "agent",
    "elsewhere",
  );

  const found = await handChanges(t);

  expect(found?.syncedAt).toBe(T0 + 10);
  expect(found?.changes.every((change) => change.at > T0 + 10)).toBe(true);
  expect(found?.changes.map(({ at: _at, ...rest }) => rest)).toEqual([
    {
      change: "added",
      kind: "sandbox",
      name: "builder",
      by: "dashboard",
    },
    {
      change: "changed",
      kind: "agent",
      name: "support",
      by: "API",
    },
    {
      change: "removed",
      kind: "sandbox",
      name: "scratch",
      by: "API",
    },
    { change: "added", kind: "agent", name: "helper", by: "Ann" },
  ]);
});

test("something code owns that was removed, made again and removed is still removed", async (): Promise<void> => {
  const t = convexTest(schema, modules);
  const scope = await seed(t);
  await t.run(async (ctx) => {
    await ctx.db.insert("stageSyncs", {
      stageId: scope.stageId,
      revision: 1,
      syncedAt: T0,
    });
  });
  vi.setSystemTime(T0 + 10);
  await audit(t, scope, API, "deleted", "sandbox", "scratch");
  await audit(t, scope, API, "created", "sandbox", "scratch");
  await audit(t, scope, API, "deleted", "sandbox", "kept");
  await audit(t, scope, API, "created", "sandbox", "kept");
  await audit(t, scope, API, "deleted", "sandbox", "scratch");

  expect(
    (await handChanges(t))?.changes.map(
      (change) => `${String(change.change)} ${String(change.name)}`,
    ),
  ).toEqual(["removed scratch", "changed kept"]);
});

test("an edit is still listed behind hundreds of later API calls", async (): Promise<void> => {
  const t = convexTest(schema, modules);
  const scope = await seed(t);
  await synced(t, scope);
  vi.setSystemTime(T0 + 10);
  await audit(t, scope, ANN, "updated", "agent", "support");
  await t.run(async (ctx) => {
    for (let index = 0; index < 301; index += 1) {
      await appendAuditEvent(ctx.db, {
        accountId: scope.accountId,
        actor: API,
        action: "updated",
        resource: { kind: "agent", id: `agent_${index}`, name: `a${index}` },
        summary: "Agent updated",
      });
    }
  });

  const hand = await handChanges(t);

  expect(hand?.changes.map((change) => change.name)).toEqual(["support"]);
  expect(hand?.unchecked).toBeNull();
});

test("storing the repo after a deploy does not restart the list", async (): Promise<void> => {
  const t = convexTest(schema, modules);
  const scope = await seed(t);
  await synced(t, scope);
  vi.setSystemTime(T0 + 10);
  await audit(t, scope, ANN, "updated", "agent", "support");
  vi.setSystemTime(T0 + 20);
  await t.mutation(internal.stageSources.recordSync, {
    stageId: scope.stageId,
    manifestHash: "m",
    uploaded: false,
  });

  expect((await handChanges(t))?.changes).toHaveLength(1);

  await t.mutation(internal.stageSources.recordSync, {
    stageId: scope.stageId,
    manifestHash: "m",
    uploaded: true,
  });

  expect((await handChanges(t))?.changes).toHaveLength(0);
});

test("what the API made never counts, edited in the dashboard or deleted", async (): Promise<void> => {
  const t = convexTest(schema, modules);
  const scope = await seed(t);
  await synced(t, scope);
  vi.setSystemTime(T0 + 10);
  await t.run(async (ctx) => {
    const id = await ctx.db.insert("workspaceConfigs", {
      ...scope,
      name: "customer-1",
      config: {},
      managedBy: "api",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    await appendAuditEvent(ctx.db, {
      ...scope,
      actor: API,
      action: "updated",
      resource: { kind: "workspace", id: id, name: "customer-1" },
      summary: "Workspace updated",
    });
    await ctx.db.delete(id);
    await appendAuditEvent(ctx.db, {
      ...scope,
      actor: API,
      action: "deleted",
      resource: { kind: "workspace", id: id, name: "customer-1" },
      summary: "Workspace deleted",
      detailsJson: JSON.stringify({ workspaceId: id, managedBy: "api" }),
    });
    await ctx.db.insert("agentConfigs", {
      authId: "auth_owner",
      name: "sdk-made",
      agentId: "agent_sdk",
      projectId: scope.projectId,
      stageId: scope.stageId,
      managedBy: "api",
      updatedAt: Date.now(),
    });
    await appendAuditEvent(ctx.db, {
      ...scope,
      actor: ANN,
      action: "updated",
      resource: { kind: "agent", id: "agent_sdk", name: "sdk-made" },
      summary: "Agent configuration updated",
    });
    await appendAuditEvent(ctx.db, {
      ...scope,
      actor: ANN,
      action: "deleted",
      resource: { kind: "agent", id: "agent_gone", name: "sdk-gone" },
      summary: "Agent configuration deleted",
      detailsJson: JSON.stringify({ managedBy: "api" }),
    });
  });

  expect((await handChanges(t))?.changes).toEqual([]);
});

test("an agent code owns that the API deleted is listed as removed", async (): Promise<void> => {
  const t = convexTest(schema, modules);
  const scope = await seed(t);
  await synced(t, scope);
  vi.setSystemTime(T0 + 10);
  const agentId = await t.run(async (ctx) => {
    const id = await ctx.db.insert("agents", {
      accountId: scope.accountId,
      name: "support",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    await ctx.db.insert("agentConfigs", {
      authId: "auth_owner",
      name: "support",
      agentId: id,
      projectId: scope.projectId,
      stageId: scope.stageId,
      managedBy: "cli",
      updatedAt: Date.now(),
    });

    return id;
  });
  // The route needs real timers; the clock stays after the sync.
  vi.useFakeTimers({ now: T0 + 10, toFake: ["Date"] });

  const response = await t.fetch(`/v1/agents/${agentId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${ACCOUNT_KEY}` },
  });

  expect(response.status).toBe(200);
  expect(
    (await handChanges(t))?.changes.map(
      (change) => `${String(change.change)} ${String(change.name)}`,
    ),
  ).toEqual(["removed support"]);
});

test("more records than one read covers marks the list busy", async (): Promise<void> => {
  const t = convexTest(schema, modules);
  const scope = await seed(t);
  await synced(t, scope);
  vi.setSystemTime(T0 + 10);
  await t.run(async (ctx) => {
    // Not appendAuditEvent: its query makes convex-test rescan every uncommitted write.
    for (let index = 0; index < 5000; index += 1) {
      await ctx.db.insert("auditEvents", {
        accountId: scope.accountId,
        seq: index + 1,
        prevHash: "",
        hash: "",
        at: Date.now(),
        actor: API,
        action: "updated",
        resource: { kind: "agent", id: `agent_${index}`, name: `a${index}` },
        summary: "Agent updated",
      });
    }
  });

  expect((await handChanges(t))?.unchecked).toBeNull();

  await audit(t, scope, API, "updated", "sandbox", "one-more");

  expect((await handChanges(t))?.unchecked).toBe("busy");
});

test("a stage last deployed before the audit retention is marked old", async (): Promise<void> => {
  const t = convexTest(schema, modules);
  const scope = await seed(t);
  await synced(t, scope);
  vi.setSystemTime(T0 + 91 * 86_400_000);

  expect((await handChanges(t))?.unchecked).toBe("old");
});

async function audit(
  t: T,
  scope: Scope,
  actor: AuditActor,
  action: string,
  kind: "agent" | "sandbox" | "workspace" | "environmentVariable",
  name: string,
): Promise<void> {
  await t.run(async (ctx) => {
    await appendAuditEvent(ctx.db, {
      accountId: scope.accountId,
      projectId: scope.projectId,
      stageId: scope.stageId,
      actor: actor,
      action: action,
      resource: { kind: kind, name: name },
      summary: `${kind} ${action}`,
    });
  });
}

async function handChanges(t: T): Promise<{
  syncedAt: number;
  unchecked: "busy" | "old" | null;
  changes: Array<{ at: number; [key: string]: unknown }>;
} | null> {
  const read = await t.query(internal.cli.sync.handChangesBySecretHash, {
    secretHash: await sha256Hex(ACCOUNT_KEY),
    project: "hand",
    stage: "production",
  });

  return read?.handChanges ?? null;
}

async function otherStage(t: T, scope: Scope): Promise<Id<"stages">> {
  return await t.run(
    async (ctx) =>
      await ctx.db.insert("stages", {
        authId: "auth_owner",
        projectId: scope.projectId,
        name: "development",
        kind: "development",
        isDefault: false,
        updatedAt: Date.now(),
      }),
  );
}

async function synced(t: T, scope: Scope): Promise<void> {
  await t.run(async (ctx) => {
    await ctx.db.insert("stageSyncs", {
      stageId: scope.stageId,
      revision: 1,
      syncedAt: T0,
    });
  });
}

async function sandbox(
  t: T,
  scope: Scope,
  name: string,
  managedBy: "cli" | "dashboard",
): Promise<void> {
  await t.run(async (ctx) => {
    await ctx.db.insert("sandboxConfigs", {
      ...scope,
      name: name,
      managedBy: managedBy,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
  });
}

async function seed(t: T): Promise<Scope> {
  return await t.run(async (ctx): Promise<Scope> => {
    const now = Date.now();
    const orgId = await ctx.db.insert("orgs", {
      name: "acme",
      slug: "acme",
      ownerAuthId: "auth_owner",
      plan: "free",
      createdAt: now,
    });
    const accountId = await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "acme-hand",
      secretHash: await sha256Hex(ACCOUNT_KEY),
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    const projectId = await ctx.db.insert("projects", {
      authId: "auth_owner",
      orgId: orgId,
      name: "Hand",
      slug: "hand",
      updatedAt: now,
    });
    const stageId = await ctx.db.insert("stages", {
      authId: "auth_owner",
      projectId: projectId,
      name: "production",
      kind: "production",
      isDefault: true,
      updatedAt: now,
    });

    return { accountId: accountId, projectId: projectId, stageId: stageId };
  });
}
