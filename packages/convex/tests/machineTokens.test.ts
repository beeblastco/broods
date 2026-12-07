/// <reference types="vite/client" />

import { convexTest, type TestConvex } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { internal } from "../_generated/api";
import { sha256Hex } from "../model/accountSecrets";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

const ACCOUNT_KEY = "bask_test-owner-secret";

const tokenTest = (): TestConvex<typeof schema> => convexTest(schema, modules);

type T = ReturnType<typeof tokenTest>;

interface Machine {
  sandboxId: string;
  tokenHint: string;
  allowedAgents: string[];
  token?: string;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
  vi.stubEnv("SERVICE_AUTH_SECRET", "test-service-secret");
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a machine token", () => {
  test("is issued once, pins one account-level machine sandbox and starts with no agents", async () => {
    const t = await seeded();
    const sandboxId = await machineSandbox(t, "my-mac");

    const issued = await call(t, "PUT", `/v1/machines/${sandboxId}`);
    const machine: Machine = await issued.json();

    expect(issued.status).toBe(201);
    expect(machine.token).toMatch(/^bmac_[A-Za-z0-9_-]{43}$/);
    expect(machine).toMatchObject({ sandboxId: sandboxId, allowedAgents: [] });
    expect(await resolve(t, machine.token)).toMatchObject({
      sandboxConfigId: sandboxId,
      allowedAgents: [],
    });
    const listed: { machines: Machine[] } = await (
      await call(t, "GET", "/v1/machines")
    ).json();
    expect(listed.machines).toEqual([
      expect.objectContaining({ sandboxId: sandboxId, name: "my-mac" }),
    ]);
    expect(JSON.stringify(listed)).not.toContain(machine.token ?? "");
  });

  test("rotates on a second issue: the old token dies, the allow list stays", async () => {
    const t = await seeded();
    const sandboxId = await machineSandbox(t, "my-mac");
    const first: Machine = await (
      await call(t, "PUT", `/v1/machines/${sandboxId}`)
    ).json();
    const allowed = await call(t, "PATCH", `/v1/machines/${sandboxId}`, {
      allowedAgents: ["agent_a", "agent_a", "agent_b"],
    });
    expect(allowed.status).toBe(200);

    const rotated = await call(t, "PUT", `/v1/machines/${sandboxId}`);
    const second: Machine = await rotated.json();

    expect(rotated.status).toBe(200);
    expect(await resolve(t, first.token)).toBeNull();
    expect(await resolve(t, second.token)).toMatchObject({
      allowedAgents: ["agent_a", "agent_b"],
    });
  });

  test("belongs to whoever rotated it last", async () => {
    const t = await seeded();
    const sandboxId = await machineSandbox(t, "my-mac");
    await call(t, "PUT", `/v1/machines/${sandboxId}`);
    const holder = async (): Promise<string> =>
      await t.run(
        async (ctx) =>
          (await ctx.db.query("machineTokens").first())?.createdByAuthId ??
          "the account key",
      );
    const rotate = async (authId?: string): Promise<void> => {
      await t.run(async (ctx) => {
        const row = await ctx.db.query("machineTokens").first();
        if (!row) throw new Error("no machine token");
        await ctx.runMutation(internal.account.machineTokens.issue, {
          accountId: row.accountId,
          sandboxConfigId: row.sandboxConfigId,
          tokenHash: `hash-${authId}`,
          tokenHint: "bmac_…abcd",
          ...(authId ? { createdByAuthId: authId } : {}),
        });
      });
    };

    await rotate("auth_admin");
    expect(await holder()).toBe("auth_admin");
    await rotate();
    expect(await holder()).toBe("the account key");
  });

  test("stops resolving when it is revoked, its sandbox is deleted or its account is disabled", async () => {
    for (const lapse of [
      "revoked",
      "sandbox deleted",
      "provider changed",
      "disabled",
    ] as const) {
      const t = await seeded();
      const sandboxId = await machineSandbox(t, "my-mac");
      const machine: Machine = await (
        await call(t, "PUT", `/v1/machines/${sandboxId}`)
      ).json();

      if (lapse === "revoked") {
        const revoked = await call(t, "DELETE", `/v1/machines/${sandboxId}`);
        expect(revoked.status).toBe(200);
      }
      if (lapse === "sandbox deleted") {
        const deleted = await call(t, "DELETE", `/v1/sandboxes/${sandboxId}`);
        expect(deleted.status).toBe(200);
      }
      if (lapse === "provider changed") {
        const changed = await call(t, "PATCH", `/v1/sandboxes/${sandboxId}`, {
          config: { provider: "e2b" },
        });
        expect(changed.status).toBe(200);
      }
      if (lapse === "disabled") {
        await t.run(async (ctx) => {
          const account = await ctx.db.query("accounts").first();
          if (account) await ctx.db.patch(account._id, { status: "disabled" });
        });
      }
      await t.finishAllScheduledFunctions(vi.runAllTimers);

      expect(await resolve(t, machine.token), lapse).toBeNull();
    }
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
      const refused = await call(t, "PUT", `/v1/machines/${sandboxId}`);
      expect(refused.status, sandboxId).toBe(status);
    }
    expect(
      await t.run(async (ctx) => ctx.db.query("machineTokens").collect()),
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
      await call(t, "PUT", `/v1/machines/${sandboxId}`)
    ).json();

    for (const path of ["/v1/agents", "/v1/machines", "/v1/sandboxes"]) {
      const refused = await t.fetch(path, {
        headers: { Authorization: `Bearer ${machine.token}` },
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

async function resolve(t: T, token: string | undefined): Promise<unknown> {
  return await t.query(internal.account.machineTokens.resolve, {
    tokenHash: await sha256Hex(token ?? ""),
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
