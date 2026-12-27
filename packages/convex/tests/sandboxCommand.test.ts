/// <reference types="vite/client" />

import cronsComponent from "@convex-dev/crons/test";
import workosTest from "@convex-dev/workos-authkit/test";
import { convexTest } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import { api, components, internal } from "../_generated/api";
import { apiErrorBody } from "../model/apiError";
import { clientErrorData } from "../model/clientError";
import schema from "../schema";

const AUTH_ID = "user_sandbox_command_owner";
const ENDED = "The sandbox ended.";
const KEY = "fs-0123456789abcdef0123456789abcdef01234567@sb_1";
const modules = import.meta.glob("../**/*.ts");

afterEach((): void => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("core's 409 to a dashboard command reaches the dashboard with its text", async (): Promise<void> => {
  vi.stubEnv("SERVICE_AUTH_SECRET", "test-service-secret");
  vi.stubEnv("BROODS_ACCOUNT_MANAGE_URL", "https://core.test");
  const t = convexTest(schema, modules);
  workosTest.register(t);
  cronsComponent.register(t);
  const now = new Date().toISOString();
  await t.mutation(components.workOSAuthKit.lib.onWebhookEvent, {
    event: {
      id: "evt_sandbox_command_signup",
      event: "user.created",
      createdAt: now,
      data: {
        id: AUTH_ID,
        email: "sandbox-command@example.invalid",
        emailVerified: true,
        metadata: {},
        createdAt: now,
        updatedAt: now,
      },
    },
  });
  await t.run(async (ctx): Promise<void> => {
    await ctx.db.insert("users", {
      authId: AUTH_ID,
      email: "sandbox-command@example.invalid",
      name: "Sandbox command owner",
      plan: "free",
    });
  });
  const caller = t.withIdentity({ subject: AUTH_ID });
  const orgId = await caller.mutation(api.org.orgs.create, {
    name: "Sandbox command",
  });
  const { _id: accountId } = await t.mutation(
    internal.account.accounts.create,
    { orgId: orgId, username: "sandbox-command", secretHash: "hash" },
  );
  const sandboxId = await t.run(async (ctx) => {
    const id = await ctx.db.insert("sandboxConfigs", {
      accountId: accountId,
      name: "box",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    await ctx.db.insert("sandboxInstances", {
      accountId: accountId,
      provider: "sandbox",
      reservationKey: KEY,
      sandboxConfigId: id,
      externalId: "sbx_ended",
      name: "box",
      status: "running",
      specs: { vcpu: 1, memoryMb: 1024 },
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    });

    return id;
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(apiErrorBody(409, ENDED), { status: 409 })),
  );

  const refused = await caller
    .action(api.sandbox.public.runSandboxCommand, {
      sandboxId: sandboxId,
      reservationKey: KEY,
      code: "ls",
    })
    .catch((error: unknown) => error);

  expect(clientErrorData(refused)).toEqual({
    code: "conflict",
    message: ENDED,
  });
});
