/// <reference types="vite/client" />

import { convexTest, type TestConvex } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { internal } from "../_generated/api";
import { sha256Hex } from "../model/accountSecrets";
import schema from "../schema";
import { deleteStageContents } from "../stage";

const modules = import.meta.glob("../**/*.ts");

const ACCOUNT_KEY = "bask_test-owner-secret";

const tokenTest = (): TestConvex<typeof schema> => convexTest(schema, modules);

type T = ReturnType<typeof tokenTest>;

interface Machine {
  sandboxId: string;
  keyId: string;
  allowedAgents: string[];
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
  vi.stubEnv("SERVICE_AUTH_SECRET", "test-service-secret");
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a registered computer", () => {
  test("is registered with its public key, pins one account-level machine sandbox and starts with no agents", async () => {
    const t = await seeded();
    const sandboxId = await machineSandbox(t, "my-mac");
    const key = await publicKey();

    const issued = await register(t, sandboxId, key);
    const machine: Machine = await issued.json();

    expect(issued.status).toBe(201);
    expect(machine).toMatchObject({
      sandboxId: sandboxId,
      keyId: await sha256Hex(key),
      allowedAgents: [],
    });
    expect(await resolve(t, key)).toMatchObject({
      sandboxConfigId: sandboxId,
      publicKey: key,
      allowedAgents: [],
    });
    const listed: { machines: Machine[] } = await (
      await call(t, "GET", "/v1/machines")
    ).json();
    expect(listed.machines).toEqual([
      expect.objectContaining({ sandboxId: sandboxId, name: "my-mac" }),
    ]);
  });

  test("refuses a key that is not a P-256 public key", async () => {
    const t = await seeded();
    const sandboxId = await machineSandbox(t, "my-mac");

    const offCurve = `${(await publicKey()).slice(0, 40)}${"A".repeat(82)}==`;
    const padded = ` ${await publicKey()}`;
    const compressed = await publicKey(true);
    for (const key of ["", "bmac_secret", offCurve, padded, compressed]) {
      expect((await register(t, sandboxId, key)).status, key).toBe(400);
    }
  });

  test("refuses a key another computer already registered", async () => {
    const t = await seeded();
    const key = await publicKey();
    await register(t, await machineSandbox(t, "my-mac"), key);

    const taken = await register(t, await machineSandbox(t, "other-mac"), key);

    expect(taken.status).toBe(409);
    expect(await resolve(t, key)).toMatchObject({ publicKey: key });
  });

  test("refuses a second registration, and rotates only when asked: the old key dies, the allow list stays", async () => {
    const t = await seeded();
    const sandboxId = await machineSandbox(t, "my-mac");
    const first = await publicKey();
    const second = await publicKey();
    await register(t, sandboxId, first);
    const allowed = await call(t, "PATCH", `/v1/machines/${sandboxId}`, {
      allowedAgents: ["agent_a", "agent_a", "agent_b"],
    });
    expect(allowed.status).toBe(200);

    expect((await register(t, sandboxId, second)).status).toBe(409);
    expect((await register(t, sandboxId, first, true)).status).toBe(409);
    expect(await resolve(t, first)).not.toBeNull();
    expect(await resolve(t, second)).toBeNull();

    const rotated = await register(t, sandboxId, second, true);

    expect(rotated.status).toBe(200);
    expect(await resolve(t, first)).toBeNull();
    expect(await resolve(t, second)).toMatchObject({
      allowedAgents: ["agent_a", "agent_b"],
    });
  });

  test("stops resolving when it is revoked, its sandbox is deleted or its account is disabled", async () => {
    for (const lapse of ["revoked", "sandbox deleted", "disabled"] as const) {
      const t = await seeded();
      const sandboxId = await machineSandbox(t, "my-mac");
      const key = await publicKey();
      await register(t, sandboxId, key);

      if (lapse === "revoked") {
        const revoked = await call(t, "DELETE", `/v1/machines/${sandboxId}`);
        expect(revoked.status).toBe(200);
      }
      if (lapse === "sandbox deleted") {
        const deleted = await call(t, "DELETE", `/v1/sandboxes/${sandboxId}`);
        expect(deleted.status).toBe(200);
      }
      if (lapse === "disabled") {
        await t.run(async (ctx) => {
          const account = await ctx.db.query("accounts").first();
          if (account) await ctx.db.patch(account._id, { status: "disabled" });
        });
      }
      await t.finishAllScheduledFunctions(vi.runAllTimers);

      expect(await resolve(t, key), lapse).toBeNull();
    }
  });

  test("keeps its registration when the sandbox is switched to another provider, which is refused", async () => {
    const t = await seeded();
    const sandboxId = await machineSandbox(t, "my-mac");
    const key = await publicKey();
    await register(t, sandboxId, key);

    const changed = await call(t, "PATCH", `/v1/sandboxes/${sandboxId}`, {
      config: { provider: "e2b" },
    });

    expect(changed.status).toBe(409);
    expect(await resolve(t, key)).not.toBeNull();
  });

  test("pulled into a stage still rotates, and goes with the stage when it is deleted", async () => {
    const t = await seeded();
    const sandboxId = await machineSandbox(t, "my-mac");
    const first = await publicKey();
    const second = await publicKey();
    await register(t, sandboxId, first);
    const stageId = await t.run(async (ctx) => {
      const projectId = await ctx.db.insert("projects", {
        authId: "auth_owner",
        orgId: (await ctx.db.query("orgs").first())!._id,
        name: "demo-app",
        slug: "demo-app",
        updatedAt: Date.now(),
      });
      const stage = await ctx.db.insert("stages", {
        authId: "auth_owner",
        projectId: projectId,
        name: "development",
        kind: "development",
        isDefault: true,
        updatedAt: Date.now(),
      });
      const id = ctx.db.normalizeId("sandboxConfigs", sandboxId);
      if (id) await ctx.db.patch(id, { projectId: projectId, stageId: stage });

      return stage;
    });

    const rotated = await register(t, sandboxId, second, true);
    expect(rotated.status).toBe(200);

    await t.run(async (ctx) => {
      const stage = await ctx.db.get(stageId);
      if (stage) await deleteStageContents(ctx, stage);
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(
      await t.run(async (ctx) => ctx.db.query("machineKeys").collect()),
    ).toEqual([]);
  });

  test("is refused for a cloud sandbox, a stage sandbox and an unknown one", async () => {
    const t = await seeded();
    const cloud: { sandboxId: string } = await (
      await call(t, "POST", "/v1/sandboxes", {
        name: "cloud-box",
        config: { provider: "lambda" },
      })
    ).json();
    const staged = await machineSandbox(t, "stage-mac");
    await t.run(async (ctx) => {
      const projectId = await ctx.db.insert("projects", {
        authId: "auth_owner",
        orgId: (await ctx.db.query("orgs").first())!._id,
        name: "demo-app",
        slug: "demo-app",
        updatedAt: Date.now(),
      });
      const stageId = await ctx.db.insert("stages", {
        authId: "auth_owner",
        projectId: projectId,
        name: "development",
        kind: "development",
        isDefault: true,
        updatedAt: Date.now(),
      });
      const id = ctx.db.normalizeId("sandboxConfigs", staged);
      if (id)
        await ctx.db.patch(id, { projectId: projectId, stageId: stageId });
    });

    for (const [sandboxId, status] of [
      [cloud.sandboxId, 409],
      [staged, 409],
      ["missing", 404],
    ] as const) {
      const refused = await register(t, sandboxId, await publicKey());
      expect(refused.status, sandboxId).toBe(status);
    }
    expect(
      await t.run(async (ctx) => ctx.db.query("machineKeys").collect()),
    ).toEqual([]);
  });

  test("is managed only with the account key, never a role session", async () => {
    const t = await seeded();
    const sandboxId = await machineSandbox(t, "my-mac");
    const role: { roleId: string } = await (
      await call(t, "POST", "/v1/roles", {
        name: "sandboxes",
        policy: {
          version: 1,
          rules: [
            {
              id: "r",
              effect: "allow",
              actions: ["sandboxes:read", "sandboxes:write", "account:write"],
            },
          ],
        },
      })
    ).json();
    const session: { token: string } = await (
      await call(t, "POST", "/v1/account/assume-role", { roleId: role.roleId })
    ).json();

    for (const [method, path] of [
      ["GET", "/v1/machines"],
      ["PUT", `/v1/machines/${sandboxId}`],
      ["PATCH", `/v1/machines/${sandboxId}`],
      ["DELETE", `/v1/machines/${sandboxId}`],
    ]) {
      const refused = await t.fetch(path as string, {
        method: method,
        headers: { Authorization: `Bearer ${session.token}` },
      });
      expect(refused.status, `${method} ${path}`).toBe(403);
    }
    expect(session.token).toMatch(/^bsts_/);
  });

  test("opens no config route itself", async () => {
    const t = await seeded();
    const sandboxId = await machineSandbox(t, "my-mac");
    const machine: Machine = await (
      await register(t, sandboxId, await publicKey())
    ).json();

    for (const path of ["/v1/agents", "/v1/machines", "/v1/sandboxes"]) {
      const refused = await t.fetch(path, {
        headers: { Authorization: `Bearer bmac_${machine.keyId}.1.n.sig` },
      });
      expect(refused.status, path).toBe(401);
    }
  });
});

async function call(
  t: T,
  method: string,
  path: string,
  body?: Record<string, unknown>,
): Promise<Response> {
  const response = await t.fetch(path, {
    method: method,
    headers: { Authorization: `Bearer ${ACCOUNT_KEY}` },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  await t.finishAllScheduledFunctions(vi.runAllTimers);

  return response;
}

async function machineSandbox(t: T, name: string): Promise<string> {
  const created = await call(t, "POST", "/v1/sandboxes", {
    name: name,
    config: { provider: "machine", network: { mode: "allow-all" } },
  });
  const sandbox: { sandboxId: string } = await created.json();

  return sandbox.sandboxId;
}

async function publicKey(compressed = false): Promise<string> {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign"],
  );
  const spki = Buffer.from(
    await crypto.subtle.exportKey("spki", pair.publicKey),
  );
  if (!compressed) return spki.toString("base64");
  // The same key with its point compressed: a shorter SPKI that still imports.
  const point = spki.subarray(-65);
  const header = Buffer.from(spki.subarray(0, 26));
  header[1] = 0x39;
  header[24] = 0x22;

  return Buffer.concat([
    header,
    Buffer.from([0x02 + ((point[64] ?? 0) & 1)]),
    point.subarray(1, 33),
  ]).toString("base64");
}

function register(
  t: T,
  sandboxId: string,
  key: string,
  rotate?: boolean,
): Promise<Response> {
  return call(t, "PUT", `/v1/machines/${sandboxId}`, {
    publicKey: key,
    ...(rotate ? { rotate: true } : {}),
  });
}

async function resolve(t: T, key: string): Promise<unknown> {
  return await t.query(internal.account.machineKeys.resolve, {
    keyHash: await sha256Hex(key),
  });
}

async function seeded(): Promise<T> {
  const t = tokenTest();
  await t.run(async (ctx) => {
    const orgId = await ctx.db.insert("orgs", {
      name: "beeblast",
      slug: "beeblast",
      ownerAuthId: "auth_owner",
      plan: "free",
      createdAt: Date.now(),
    });
    await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "beeblast",
      secretHash: await sha256Hex(ACCOUNT_KEY),
      status: "active",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
  });

  return t;
}
