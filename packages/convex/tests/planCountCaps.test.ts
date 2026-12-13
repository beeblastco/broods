/// <reference types="vite/client" />

import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { sha256Hex } from "../model/accountSecrets";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

const ACCOUNT_SECRET = "bask_plan-count-caps";

beforeEach((): void => {
  vi.stubEnv("BYEOL_URL", "http://byeol.test");
  vi.stubEnv("BYEOL_ADMIN_SECRET", "admin-secret-0123456789abcdef0123456789");
  vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
  vi.stubGlobal("fetch", async (): Promise<Response> => Response.json({}));
});

afterEach((): void => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("a workspace past the operator's cap answers 403 plan_limit_exceeded", async (): Promise<void> => {
  const t = convexTest(schema, modules);
  await seedAccount(t);
  const create = async (name: string): Promise<Response> =>
    await t.fetch("/v1/workspaces", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ACCOUNT_SECRET}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: name }),
    });

  expect((await create("uncapped")).status).toBe(201);
  vi.stubEnv("BROODS_MAX_WORKSPACES", "2");
  expect((await create("second")).status).toBe(201);
  const refused = await create("third");
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({
    error: { code: "plan_limit_exceeded" },
  });
});

test("a sandbox launch past the operator's cap is refused; the running one stays", async (): Promise<void> => {
  const t = convexTest(schema, modules);
  const accountId = await seedAccount(t);
  const claim = async (key: string): Promise<boolean> =>
    await t.mutation(internal.runtime.claimSandboxReservation, {
      accountId: accountId,
      provider: "daytona",
      reservationKey: key,
      externalId: `machine-${key}`,
    });
  vi.stubEnv("BROODS_MAX_RUNNING_SANDBOXES", "1");

  expect(await claim("first")).toBe(true);
  await expect(claim("second")).rejects.toThrow(
    "This account already runs 1 sandboxes",
  );
  await t.mutation(internal.sandbox.instances.upsert, {
    accountId: accountId,
    provider: "daytona",
    reservationKey: "first",
    externalId: "machine-first",
    name: "first",
    specs: { vcpu: 1, memoryMb: 1024 },
  });
  await expect(claim("second")).rejects.toThrow(
    "the most this deployment allows",
  );
  await t.mutation(internal.sandbox.instances.setStatus, {
    accountId: accountId,
    reservationKey: "first",
    status: "suspended",
  });
  expect(await claim("second")).toBe(true);
  vi.stubEnv("BROODS_MAX_RUNNING_SANDBOXES", "");
  expect(await claim("third")).toBe(true);
});

test("a running lambda or e2b machine counts though it claimed no reservation", async (): Promise<void> => {
  const t = convexTest(schema, modules);
  const accountId = await seedAccount(t);
  const check = async (reservationKey?: string): Promise<string | null> =>
    await t.query(internal.runtime.runningSandboxCapCheck, {
      accountId: accountId,
      ...(reservationKey ? { reservationKey: reservationKey } : {}),
    });
  await t.run(async (ctx): Promise<void> => {
    const now = Date.now();
    await ctx.db.insert("sandboxInstances", {
      accountId: accountId,
      provider: "lambda",
      reservationKey: "vm-1",
      externalId: "vm-1",
      name: "vm",
      status: "running",
      specs: { vcpu: 1, memoryMb: 1024 },
      createdAt: now,
      lastUsedAt: now,
    });
  });

  expect(await t.query(internal.runtime.runningSandboxCapSetting, {})).toBe(
    null,
  );
  expect(await check()).toBeNull();
  vi.stubEnv("BROODS_MAX_RUNNING_SANDBOXES", "1");
  expect(await t.query(internal.runtime.runningSandboxCapSetting, {})).toBe(1);
  expect(await check()).toContain("This account already runs 1 sandboxes");
  // Reconnecting to the machine that runs is not a second one.
  expect(await check("vm-1")).toBeNull();
});

async function seedAccount(
  t: ReturnType<typeof convexTest>,
): Promise<Id<"accounts">> {
  return await t.run(async (ctx): Promise<Id<"accounts">> => {
    const now = Date.now();
    const orgId = await ctx.db.insert("orgs", {
      name: "caps",
      slug: "caps",
      ownerAuthId: "auth_owner",
      plan: "free",
      createdAt: now,
    });

    return await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "caps",
      secretHash: await sha256Hex(ACCOUNT_SECRET),
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
  });
}
