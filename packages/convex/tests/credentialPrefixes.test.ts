/// <reference types="vite/client" />

import { convexTest, type TestConvex } from "convex-test";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { Id } from "../_generated/dataModel";
import { sha256Hex } from "../model/accountSecrets";
import type { PolicyRule } from "../model/policyDocument";
import {
  openStageSessionTicket,
  type StageSessionTicket,
} from "../model/stageSessionTicket";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

const AUTH_ID = "auth_owner";
const BODY = "aB3-_xYzaB3-_xYzaB3-_xYzaB3-_xYzaB3-_xYzabc";
const ENV_PATH = "/v1/account/projects/demo-app/stages/development/env";

const prefixTest = (): TestConvex<typeof schema> => convexTest(schema, modules);

type T = ReturnType<typeof prefixTest>;

beforeEach(() => {
  vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
  vi.stubEnv("SERVICE_AUTH_SECRET", "test-service-secret");
});

describe("credential prefixes", () => {
  test("an old-prefix key gets 401 on every route, with its hash stored", async () => {
    const t = prefixTest();
    await seed(t, {
      accountKey: `ask_${BODY}`,
      runtimeKey: `sk_${BODY}`,
      projectKey: `pdk_${BODY}`,
      cliToken: `fp_cli_${BODY}`,
    });

    for (const key of [`ask_${BODY}`, `sk_${BODY}`, `fp_agent_${BODY}`]) {
      expect((await get(t, "/v1/agents", key)).status).toBe(401);
      expect((await assumeRole(t, key)).status, `${key} on assume-role`).toBe(
        401,
      );
    }
    for (const key of [`ask_${BODY}`, `pdk_${BODY}`, `fp_cli_${BODY}`]) {
      expect((await get(t, ENV_PATH, key)).status, key).toBe(401);
    }
    expect(
      (await get(t, "/v1/account/projects", `fp_cli_${BODY}`)).status,
    ).toBe(401);
  });

  test("the same keys under the b prefix authenticate", async () => {
    const t = prefixTest();
    await seed(t, {
      accountKey: `bask_${BODY}`,
      runtimeKey: `bsk_${BODY}`,
      projectKey: `bpdk_${BODY}`,
      cliToken: `bcli_${BODY}`,
    });

    expect((await get(t, "/v1/agents", `bask_${BODY}`)).status).toBe(200);
    // An unknown role is past auth: a refused caller would get 401.
    expect((await assumeRole(t, `bask_${BODY}`)).status).toBe(404);
    expect((await assumeRole(t, `bsk_${BODY}`)).status).toBe(404);
    for (const key of [`bask_${BODY}`, `bpdk_${BODY}`, `bcli_${BODY}`]) {
      expect((await get(t, ENV_PATH, key)).status, key).toBe(200);
    }
    expect((await get(t, "/v1/account/projects", `bcli_${BODY}`)).status).toBe(
      200,
    );
  });
});

describe("a CLI login on the account API", () => {
  test("acts as the account, audited as cli, and never rotates the key", async () => {
    const t = prefixTest();
    const cli = `bcli_${BODY}`;
    await seed(t, {
      accountKey: `bask_${BODY}`,
      runtimeKey: `bsk_${BODY}`,
      projectKey: `bpdk_${BODY}`,
      cliToken: cli,
    });

    expect((await get(t, "/v1/agents", cli)).status).toBe(200);
    const patched = await t.fetch("/v1/account", {
      method: "PATCH",
      headers: { Authorization: `Bearer ${cli}` },
      body: JSON.stringify({ description: "from the dock" }),
    });
    expect(patched.status).toBe(200);
    const [token, events] = await t.run(async (ctx) =>
      Promise.all([
        ctx.db.query("cliTokens").first(),
        ctx.db.query("auditEvents").collect(),
      ]),
    );
    expect(events.map((event) => event.actor)).toContainEqual({
      kind: "cli",
      id: AUTH_ID,
    });
    const accountId = token?.accountId ?? "";
    for (const path of [
      "/v1/account/rotate-secret",
      `/v1/accounts/${accountId}/rotate-secret`,
    ]) {
      const rotated = await t.fetch(path, {
        method: "POST",
        headers: { Authorization: `Bearer ${cli}` },
      });
      expect(rotated.status, path).toBe(403);
    }
  });

  test("logout revokes it while its user is demoted or its account disabled", async () => {
    for (const lapse of ["demoted", "disabled"] as const) {
      const t = prefixTest();
      const cli = `bcli_${BODY}`;
      await seed(t, {
        accountKey: `bask_${BODY}`,
        runtimeKey: `bsk_${BODY}`,
        projectKey: `bpdk_${BODY}`,
        cliToken: cli,
      });
      await t.run(async (ctx) => {
        const membership = await ctx.db.query("orgMembers").first();
        const account = await ctx.db.query("accounts").first();
        if (lapse === "demoted" && membership) {
          await ctx.db.patch(membership._id, { role: "member" });
        }
        if (lapse === "disabled" && account) {
          await ctx.db.patch(account._id, { status: "disabled" });
        }
      });

      const logout = await t.fetch("/v1/account/auth/token", {
        method: "DELETE",
        headers: { Authorization: `Bearer ${cli}` },
      });
      expect(logout.status, lapse).toBe(204);
      const token = await t.run(async (ctx) =>
        ctx.db.query("cliTokens").first(),
      );
      expect(token?.status, lapse).toBe("revoked");
    }
  });

  test("lent to the agent, it reads but never mints or manages a credential", async () => {
    const t = prefixTest();
    const cli = `bcli_${BODY}`;
    const lent = `bcli_lent${BODY}`;
    await seed(t, {
      accountKey: `bask_${BODY}`,
      runtimeKey: `bsk_${BODY}`,
      projectKey: `bpdk_${BODY}`,
      cliToken: cli,
    });
    await t.run(async (ctx) => {
      const token = await ctx.db.query("cliTokens").first();
      if (!token) return;
      await ctx.db.insert("cliTokens", {
        tokenHash: await sha256Hex(lent),
        authId: token.authId,
        orgId: token.orgId,
        accountId: token.accountId,
        status: "active",
        createdAt: Date.now(),
        lentToAgent: true,
      });
    });

    for (const path of [
      "/v1/agents",
      "/v1/roles",
      "/v1/account",
      "/v1/account/connections",
    ]) {
      expect((await get(t, path, lent)).status, path).toBe(200);
    }
    for (const [method, path] of [
      ["POST", "/v1/roles"],
      ["PATCH", "/v1/roles/brole_missing"],
      ["DELETE", "/v1/roles/brole_missing"],
      ["POST", "/v1/account/assume-role"],
      ["PUT", "/v1/account/connections/chatgpt"],
      ["POST", "/v1/account/connections/chatgpt/start"],
      ["DELETE", "/v1/account/connections/chatgpt"],
      ["POST", "/v1/account/rotate-secret"],
      ["PUT", "/v1/machines/sbx_missing"],
      ["PATCH", "/v1/machines/sbx_missing"],
      ["DELETE", "/v1/machines/sbx_missing"],
      ["PATCH", "/v1/account"],
      ["PUT", "/v1/audit/sink"],
    ] as const) {
      const response = await t.fetch(path, {
        method: method,
        headers: { Authorization: `Bearer ${lent}` },
        body: "{}",
      });
      expect(response.status, `${method} ${path}`).toBe(403);
      expect(await response.text(), `${method} ${path}`).toContain(
        "lent to the agent",
      );
    }
    // The CLI plane does not know a lent login: no stage session, runtime key or signing secret.
    expect((await get(t, ENV_PATH, lent)).status).toBe(401);
    const session = await t.fetch("/v1/account/stage-session", {
      method: "POST",
      headers: { Authorization: `Bearer ${lent}` },
      body: JSON.stringify({ project: "demo-app", stage: "development" }),
    });
    expect(session.status).toBe(401);
    const logout = await t.fetch("/v1/account/auth/token", {
      method: "DELETE",
      headers: { Authorization: `Bearer ${lent}` },
    });
    expect(logout.status).toBe(401);
    expect((await get(t, "/v1/agents", lent)).status).toBe(200);
    const lentRow = await t.run(async (ctx) =>
      ctx.db
        .query("cliTokens")
        .filter((q) => q.eq(q.field("lentToAgent"), true))
        .first(),
    );
    expect(lentRow?.status).toBe("active");
    // The user's own `broods login` keeps every route.
    expect((await assumeRole(t, cli)).status).toBe(404);
    const removed = await t.fetch("/v1/roles/brole_missing", {
      method: "DELETE",
      headers: { Authorization: `Bearer ${cli}` },
    });
    expect(removed.status).toBe(404);
  });
});

describe("a custom-role member's CLI login", () => {
  const MEMBER = `bcli_member${BODY}`;

  test("reaches what the role grants, read live, and nothing without a policy action", async () => {
    const t = prefixTest();
    await seed(t, {
      accountKey: `bask_${BODY}`,
      runtimeKey: `bsk_${BODY}`,
      projectKey: `bpdk_${BODY}`,
      cliToken: `bcli_${BODY}`,
    });
    const policyId = await seedMember(t, ["agents:read", "runs:read"]);

    expect((await get(t, "/v1/agents", MEMBER)).status).toBe(200);
    const write = await t.fetch("/v1/agents", {
      method: "POST",
      headers: { Authorization: `Bearer ${MEMBER}` },
      body: "{}",
    });
    expect(write.status).toBe(403);
    expect(await write.text()).toContain("does not allow agents:write");
    expect((await get(t, "/v1/env", MEMBER)).status).toBe(403);

    for (const [method, path] of [
      ["GET", "/v1/roles"],
      ["PUT", "/v1/machines/sbx_missing"],
      ["POST", "/v1/account/keys"],
      ["POST", "/v1/account/assume-role"],
      ["GET", "/v1/account/connections"],
      ["GET", ENV_PATH],
      ["GET", "/v1/account/projects"],
      ["GET", "/v1/account/stages?project=demo-app"],
      ["GET", "/v1/account/onboarding"],
    ] as const) {
      const response = await t.fetch(path, {
        method: method,
        headers: { Authorization: `Bearer ${MEMBER}` },
        ...(method === "GET" ? {} : { body: "{}" }),
      });
      expect(response.status, `${method} ${path}`).toBe(403);
      expect(await response.text(), `${method} ${path}`).toContain(
        "Only an org owner or admin",
      );
    }
    const rotated = await t.fetch("/v1/account/rotate-secret", {
      method: "POST",
      headers: { Authorization: `Bearer ${MEMBER}` },
    });
    expect(rotated.status).toBe(403);

    // The role is read on each request: dropping its grant closes the route at once.
    await t.run(async (ctx) => {
      await ctx.db.patch(policyId, { status: "deleted" });
    });
    expect((await get(t, "/v1/agents", MEMBER)).status).toBe(403);
  });

  test("a stage session needs runs:read there, is read-only without runs:write, and claims machines only with sandboxes:write", async () => {
    vi.stubEnv("STAGE_TICKET_SECRET", "test-ticket-secret");
    const t = prefixTest();
    await seed(t, {
      accountKey: `bask_${BODY}`,
      runtimeKey: `bsk_${BODY}`,
      projectKey: `bpdk_${BODY}`,
      cliToken: `bcli_${BODY}`,
    });
    const session = async (bearer: string): Promise<Response> =>
      await t.fetch("/v1/account/stage-session", {
        method: "POST",
        headers: { Authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ project: "demo-app", stage: "development" }),
      });
    const ticket = async (
      response: Response,
    ): Promise<StageSessionTicket | null> =>
      await openStageSessionTicket(
        ((await response.json()) as { token: string }).token,
        "test-ticket-secret",
      );

    const owner = await ticket(await session(`bcli_${BODY}`));
    expect(owner?.sandboxWrite).toBe(true);
    expect(owner?.readOnly).toBeUndefined();
    expect(owner?.admin).toBe(true);

    const policyId = await seedMember(t, ["traces:reveal"]);
    const refused = await session(MEMBER);
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain("does not allow runs:read");

    await setActions(t, policyId, ["runs:read"]);
    const reader = await ticket(await session(MEMBER));
    expect(reader?.viewer).toEqual({ kind: "cli", authId: "auth_member" });
    expect(reader?.sandboxWrite).toBeUndefined();
    expect(reader?.readOnly).toBe(true);

    await setActions(t, policyId, ["runs:read", "sandboxes:write"]);
    expect((await ticket(await session(MEMBER)))?.sandboxWrite).toBe(true);
    await setActions(t, policyId, [
      "runs:read",
      "runs:write",
      "sandboxes:write",
    ]);
    const writer = await ticket(await session(MEMBER));
    expect(writer?.readOnly).toBeUndefined();
    expect(writer?.sandboxWrite).toBe(true);
    expect(writer?.admin).toBeUndefined();

    // A deny conditioned on another stage leaves this one alone; on this stage it refuses.
    const stageId = await t.run(
      async (ctx) => (await ctx.db.query("stages").first())!._id,
    );
    await addPolicy(t, onStage(deny(["runs:read"]), "stage_elsewhere"), "org");
    expect((await session(MEMBER)).status).toBe(200);
    await addPolicy(t, onStage(deny(["runs:write"]), stageId), "org");
    expect((await ticket(await session(MEMBER)))?.readOnly).toBe(true);

    // A stage-wide grant ignores allows and denies naming one resource, so any deny refuses.
    await addPolicy(t, deny(["sandboxes:write"], ["sbx_secret"]), "org");
    expect((await ticket(await session(MEMBER)))?.sandboxWrite).toBeUndefined();
    await addPolicy(t, deny(["runs:read"], ["secret-agent"]), "org");
    expect((await session(MEMBER)).status).toBe(403);
  });

  test("a deny scoped to one project refuses lists and creates an org-wide allow would pass", async () => {
    const t = prefixTest();
    await seed(t, {
      accountKey: `bask_${BODY}`,
      runtimeKey: `bsk_${BODY}`,
      projectKey: `bpdk_${BODY}`,
      cliToken: `bcli_${BODY}`,
    });
    await seedMember(t, ["agents:read", "agents:write"]);
    expect((await get(t, "/v1/agents", MEMBER)).status).toBe(200);

    await addPolicy(t, deny(["agents:read", "agents:write"]), "project");
    expect((await get(t, "/v1/agents", MEMBER)).status).toBe(403);
    const create = await t.fetch("/v1/agents", {
      method: "POST",
      headers: { Authorization: `Bearer ${MEMBER}` },
      body: "{}",
    });
    expect(create.status).toBe(403);
    expect(await create.text()).toContain("does not allow agents:write");
  });

  test("a role allowed in one stage cannot point its agent outside that stage", async () => {
    const t = prefixTest();
    await seed(t, {
      accountKey: `bask_${BODY}`,
      runtimeKey: `bsk_${BODY}`,
      projectKey: `bpdk_${BODY}`,
      cliToken: `bcli_${BODY}`,
    });
    await seedMember(t, []);
    await addPolicy(
      t,
      { id: "a", effect: "allow", actions: ["agents:read", "agents:write"] },
      "stage",
    );
    const { agentId, otherSandbox } = await t.run(async (ctx) => {
      const stage = await ctx.db.query("stages").first();
      const account = await ctx.db.query("accounts").first();
      const production = await ctx.db.insert("stages", {
        authId: AUTH_ID,
        projectId: stage!.projectId,
        name: "production",
        kind: "production" as const,
        isDefault: false,
        updatedAt: Date.now(),
      });
      const agentId = await ctx.db.insert("agents", {
        accountId: account!._id,
        name: "helper",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      await ctx.db.insert("agentConfigs", {
        authId: AUTH_ID,
        name: "helper",
        agentId: agentId,
        projectId: stage!.projectId,
        stageId: stage!._id,
        updatedAt: Date.now(),
      });
      const otherSandbox = await ctx.db.insert("sandboxConfigs", {
        accountId: account!._id,
        projectId: stage!.projectId,
        stageId: production,
        name: "prod-box",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });

      return { agentId: agentId, otherSandbox: otherSandbox };
    });

    const patched = await t.fetch(`/v1/agents/${agentId}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${MEMBER}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ config: { sandboxes: [otherSandbox] } }),
    });
    expect(patched.status).toBe(400);
    expect(await patched.text()).toContain(`sandboxes ${otherSandbox}`);
  });

  test("stops resolving once the member is removed", async () => {
    const t = prefixTest();
    await seed(t, {
      accountKey: `bask_${BODY}`,
      runtimeKey: `bsk_${BODY}`,
      projectKey: `bpdk_${BODY}`,
      cliToken: `bcli_${BODY}`,
    });
    await seedMember(t, ["agents:read"]);
    expect((await get(t, "/v1/agents", MEMBER)).status).toBe(200);

    await t.run(async (ctx) => {
      const user = await ctx.db
        .query("users")
        .withIndex("by_authId", (q) => q.eq("authId", "auth_member"))
        .unique();
      const membership = await ctx.db
        .query("orgMembers")
        .withIndex("by_userId", (q) => q.eq("userId", user!._id))
        .unique();
      await ctx.db.delete(membership!._id);
    });
    expect((await get(t, "/v1/agents", MEMBER)).status).toBe(401);
  });

  // A member with a custom role holding one org-wide policy, and their own login.
  async function seedMember(
    t: T,
    actions: string[],
  ): Promise<Id<"agentPolicies">> {
    return await t.run(async (ctx) => {
      const token = await ctx.db.query("cliTokens").first();
      const userId = await ctx.db.insert("users", {
        authId: "auth_member",
        email: "member@example.com",
        name: "Member",
        plan: "free" as const,
      });
      const policyId = await ctx.db.insert("agentPolicies", {
        accountId: token!.accountId,
        name: "support",
        document: {
          version: 1,
          mode: "enforce",
          rules: [{ id: "r", effect: "allow", actions: actions }],
        },
        status: "active",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      const roleId = await ctx.db.insert("orgRoles", {
        orgId: token!.orgId,
        name: "Support",
        policyIds: [policyId],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      await ctx.db.insert("orgMembers", {
        orgId: token!.orgId,
        userId: userId,
        role: "member" as const,
        roleId: roleId,
        createdAt: Date.now(),
      });
      await ctx.db.insert("cliTokens", {
        tokenHash: await sha256Hex(MEMBER),
        authId: "auth_member",
        orgId: token!.orgId,
        accountId: token!.accountId,
        status: "active" as const,
        createdAt: Date.now(),
      });

      return policyId;
    });
  }

  // Adds a policy to the member's role, org-wide or scoped to the seeded project or stage.
  async function addPolicy(
    t: T,
    rule: PolicyRule,
    scope: "org" | "project" | "stage",
  ): Promise<void> {
    await t.run(async (ctx) => {
      const account = await ctx.db.query("accounts").first();
      const stage = await ctx.db.query("stages").first();
      const role = await ctx.db.query("orgRoles").first();
      const policyId = await ctx.db.insert("agentPolicies", {
        accountId: account!._id,
        name: rule.id,
        document: { version: 1, mode: "enforce", rules: [rule] },
        status: "active",
        ...(scope === "org" ? {} : { projectId: stage!.projectId }),
        ...(scope === "stage" ? { stageId: stage!._id } : {}),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      await ctx.db.patch(role!._id, {
        policyIds: [...role!.policyIds, policyId],
      });
    });
  }

  function deny(actions: string[], resourceIds?: string[]): PolicyRule {
    return {
      id: `deny-${actions.join("-")}`,
      effect: "deny",
      actions: actions,
      ...(resourceIds ? { resources: { resourceIds: resourceIds } } : {}),
    };
  }

  function onStage(rule: PolicyRule, stageId: string): PolicyRule {
    return {
      ...rule,
      id: `${rule.id}-${stageId}`,
      conditions: [
        { attribute: "stage.id", operator: "equals", value: stageId },
      ],
    };
  }

  async function setActions(
    t: T,
    policyId: Id<"agentPolicies">,
    actions: string[],
  ): Promise<void> {
    await t.run(async (ctx) => {
      await ctx.db.patch(policyId, {
        document: {
          version: 1,
          mode: "enforce",
          rules: [{ id: "r", effect: "allow", actions: actions }],
        },
      });
    });
  }
});

describe("a lent login on the projects route", () => {
  test("lists and creates projects, never deletes, and stops creating once it read logs", async () => {
    const t = prefixTest();
    await seed(t, {
      accountKey: `bask_${BODY}`,
      runtimeKey: `bsk_${BODY}`,
      projectKey: `bpdk_${BODY}`,
      cliToken: `bcli_${BODY}`,
    });
    const lent = `bcli_lent${BODY}`;
    await t.run(async (ctx) => {
      const token = await ctx.db.query("cliTokens").first();
      if (!token) return;
      await ctx.db.insert("cliTokens", {
        tokenHash: await sha256Hex(lent),
        authId: token.authId,
        orgId: token.orgId,
        accountId: token.accountId,
        status: "active",
        createdAt: Date.now(),
        lentToAgent: true,
        lentConversation: "dock-1",
      });
    });

    expect((await get(t, "/v1/account/projects", lent)).status).toBe(200);
    const nullBody = await t.fetch("/v1/account/projects", {
      method: "POST",
      headers: { Authorization: `Bearer ${lent}` },
      body: "null",
    });
    expect(nullBody.status).toBe(400);
    const created = await createProject(t, lent, "sandbox-test");
    expect(created.status).toBe(201);
    const body = (await created.json()) as {
      created: boolean;
      project: { id: string; name: string; stageCount: number };
      stageId: string;
    };
    expect(body.created).toBe(true);
    expect(body.project.name).toBe("sandbox-test");
    expect(body.project.stageCount).toBe(1);
    const again = await createProject(t, lent, "sandbox-test");
    expect(again.status).toBe(200);
    expect(((await again.json()) as typeof body).project.id).toBe(
      body.project.id,
    );

    const deleted = await t.fetch(
      `/v1/account/projects?projectId=${body.project.id}`,
      { method: "DELETE", headers: { Authorization: `Bearer ${lent}` } },
    );
    expect(deleted.status).toBe(401);

    await t.run(async (ctx) => {
      const token = await ctx.db.query("cliTokens").first();
      if (!token) return;
      await ctx.db.insert("observedConversations", {
        authId: token.authId,
        conversationKey: "dock-1",
        stageId: body.stageId as Id<"stages">,
        observedAt: Date.now(),
      });
    });
    const observed = await createProject(t, lent, "after-logs");
    expect(observed.status).toBe(403);
    expect(await observed.text()).toContain("read_only_after_logs");
  });
});

async function createProject(
  t: T,
  bearer: string,
  name: string,
): Promise<Response> {
  return await t.fetch("/v1/account/projects", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${bearer}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ name: name }),
  });
}

async function assumeRole(t: T, bearer: string): Promise<Response> {
  return await t.fetch("/v1/account/assume-role", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${bearer}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ roleId: "brole_missing" }),
  });
}

async function get(t: T, path: string, bearer: string): Promise<Response> {
  return await t.fetch(path, {
    headers: { Authorization: `Bearer ${bearer}` },
  });
}

async function seed(
  t: T,
  keys: {
    accountKey: string;
    runtimeKey: string;
    projectKey: string;
    cliToken: string;
  },
): Promise<void> {
  await t.run(async (ctx) => {
    const orgId = await ctx.db.insert("orgs", {
      name: "beeblast",
      slug: "beeblast",
      ownerAuthId: AUTH_ID,
      plan: "free" as const,
      createdAt: Date.now(),
    });
    const accountId = await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "beeblast",
      secretHash: await sha256Hex(keys.accountKey),
      status: "active" as const,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const userId = await ctx.db.insert("users", {
      authId: AUTH_ID,
      email: "owner@example.com",
      name: "Owner",
      plan: "free" as const,
      activeOrgId: orgId,
    });
    await ctx.db.insert("orgMembers", {
      orgId: orgId,
      userId: userId,
      role: "owner" as const,
      createdAt: Date.now(),
    });
    const projectId = await ctx.db.insert("projects", {
      authId: AUTH_ID,
      orgId: orgId,
      name: "demo-app",
      slug: "demo-app",
      updatedAt: Date.now(),
    });
    const stageId: Id<"stages"> = await ctx.db.insert("stages", {
      authId: AUTH_ID,
      projectId: projectId,
      name: "development",
      kind: "development" as const,
      isDefault: true,
      updatedAt: Date.now(),
    });
    await ctx.db.insert("agentDeployments", {
      authId: AUTH_ID,
      accountId: accountId,
      projectId: projectId,
      stageId: stageId,
      status: "active" as const,
      endpointId: "ep-1",
      projectSlug: "demo-app",
      stageSlug: "development",
      apiKeyHash: await sha256Hex(keys.runtimeKey),
      keyHint: "hint",
      apiKeyCiphertext: "ct",
      apiKeyIv: "iv",
      apiKeyTag: "tag",
      updatedAt: Date.now(),
    });
    await ctx.db.insert("deployKeys", {
      accountId: accountId,
      projectId: projectId,
      stageId: stageId,
      name: "ci",
      keyHash: await sha256Hex(keys.projectKey),
      keyHint: "hint",
      status: "active" as const,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    await ctx.db.insert("cliTokens", {
      tokenHash: await sha256Hex(keys.cliToken),
      authId: AUTH_ID,
      orgId: orgId,
      accountId: accountId,
      status: "active" as const,
      createdAt: Date.now(),
    });
  });
}
