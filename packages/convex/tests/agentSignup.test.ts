/// <reference types="vite/client" />

import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { sha256Hex } from "../model/accountSecrets";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

interface Signup {
  accountId: Id<"accounts">;
  secret: string;
  claimCode: string;
}

beforeEach((): void => {
  vi.stubEnv("SERVICE_AUTH_SECRET", "service-secret");
  vi.stubEnv("BYEOL_URL", "http://byeol.test");
  vi.stubEnv("BYEOL_ADMIN_SECRET", "admin-secret-0123456789abcdef0123456789");
  vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
  vi.stubGlobal("fetch", async (): Promise<Response> => Response.json({}));
});

afterEach((): void => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

// Off by default; on, an agent gets a capped account, a source gets three a day, and a claim
// by a person lifts the caps and makes them the org's owner.
test("an agent signs up for a capped account a person later claims", async (): Promise<void> => {
  const t = convexTest(schema, modules);
  const signup = (): Promise<Response> =>
    t.fetch("/v1/account/signup", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "203.0.113.7",
      },
      body: JSON.stringify({ name: "research bot" }),
    });

  expect((await signup()).status).toBe(403);
  vi.stubEnv("BROODS_AGENT_SIGNUP", "true");
  const created = await signup();
  expect(created.status).toBe(201);
  const agent = (await created.json()) as Signup;
  expect(agent.claimCode.startsWith("bclaim_")).toBe(true);
  const createWorkspace = (name: string): Promise<Response> =>
    t.fetch("/v1/workspaces", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${agent.secret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: name }),
    });
  expect((await createWorkspace("one")).status).toBe(201);
  expect((await createWorkspace("two")).status).toBe(201);
  expect((await createWorkspace("three")).status).toBe(403);

  expect((await signup()).status).toBe(201);
  expect((await signup()).status).toBe(201);
  expect((await signup()).status).toBe(403);

  await t.run(async (ctx): Promise<void> => {
    await ctx.db.insert("users", {
      authId: "user_owner",
      email: "owner@corp.test",
      name: "Owner",
      plan: "free",
    });
  });
  const claimed = await t.mutation(internal.account.signup.claim, {
    authId: "user_owner",
    claimHash: await sha256Hex(agent.claimCode),
  });
  expect(claimed.name).toBe("research bot");
  expect((await createWorkspace("three")).status).toBe(201);
  await expect(
    t.mutation(internal.account.signup.claim, {
      authId: "user_owner",
      claimHash: await sha256Hex(agent.claimCode),
    }),
  ).rejects.toThrow("unknown, used or expired");
  const owner = await t.run(async (ctx) => {
    const org = await ctx.db.get(claimed.orgId);
    const members = await ctx.db
      .query("orgMembers")
      .withIndex("by_orgId_and_userId", (q) => q.eq("orgId", claimed.orgId))
      .collect();

    return { ownerAuthId: org?.ownerAuthId, roles: members.map((m) => m.role) };
  });
  expect(owner).toEqual({ ownerAuthId: "user_owner", roles: ["owner"] });
});

test("an unclaimed signup is disabled when it expires; a claimed one is not", async (): Promise<void> => {
  vi.stubEnv("BROODS_AGENT_SIGNUP", "true");
  const t = convexTest(schema, modules);
  const make = (claimHash: string) =>
    t.mutation(internal.account.signup.create, {
      sourceKey: `source:${claimHash}`,
      secretHash: `hash-${claimHash}`,
      secretHint: "bask_…abcd",
      claimHash: claimHash,
    });
  const left = await make("left");
  const kept = await make("kept");
  await t.run(async (ctx): Promise<void> => {
    await ctx.db.insert("users", {
      authId: "user_owner",
      email: "owner@corp.test",
      name: "Owner",
      plan: "free",
    });
  });
  await t.mutation(internal.account.signup.claim, {
    authId: "user_owner",
    claimHash: "kept",
  });

  for (const signup of [left, kept])
    await t.mutation(internal.account.signup.expire, {
      accountId: signup.accountId,
    });

  const statuses = await t.run(async (ctx) =>
    Promise.all(
      [left, kept].map(async (s) => (await ctx.db.get(s.accountId))?.status),
    ),
  );
  expect(statuses).toEqual(["disabled", "active"]);
});
