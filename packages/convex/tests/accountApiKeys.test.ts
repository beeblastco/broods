/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { sha256Hex } from "../model/accountSecrets";
import type { ApiErrorBody } from "../model/apiError";
import type { ApiPolicyAction } from "../model/policyRules";
import { API_POLICY_ACTIONS as API_ACTIONS } from "../model/policyDocument";
import schema from "../schema";
import { deleteStageContents } from "../stage";

const modules = import.meta.glob("../**/*.ts");

const ACCOUNT_SECRET = "bask_test-owner-secret";
const AUTH_ID = "auth_owner";

type Seeded = {
  orgId: Id<"orgs">;
  accountId: Id<"accounts">;
  projectId: Id<"projects">;
  stageId: Id<"stages">;
};

type T = ReturnType<typeof keyTest>;

vi.mock(
  "../auth",
  (): { authKit: { getAuthUser: () => Promise<{ id: string }> } } => ({
    authKit: {
      getAuthUser: async (): Promise<{ id: string }> => ({ id: AUTH_ID }),
    },
  }),
);

beforeEach(() => {
  vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
  vi.stubEnv("SERVICE_AUTH_SECRET", "test-service-secret");
  // http.ts mounts the WorkOS webhook only under WorkOS, which the mock lacks.
  vi.stubEnv("BROODS_AUTH_PROVIDER", "self-host");
});

describe("scoped account keys on config-plane routes", () => {
  test("a key holds exactly what its grid allows", async () => {
    const t = keyTest();
    const seeded = await seed(t);
    const { token } = await createKey(t, seeded, ["agents:read"]);
    expect(token).toMatch(/^bask_[A-Za-z0-9_-]{43}$/);

    expect((await get(t, token, "/v1/agents")).status).toBe(200);
    expect((await get(t, token, "/v1/crons")).status).toBe(403);
    const write = await t.fetch("/v1/agents/agent-1", {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "renamed" }),
    });
    expect(write.status).toBe(403);

    // Like a role session: no role management, no account-key rotation, no minting sessions.
    expect((await get(t, token, "/v1/roles")).status).toBe(403);
    const rotate = await t.fetch("/v1/account/rotate-secret", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(rotate.status).toBe(403);
    const assume = await t.fetch("/v1/account/assume-role", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ roleId: "brole_any" }),
    });
    expect(assume.status).toBe(401);
  });

  test("a stage-pinned key is refused an account-wide collection", async () => {
    const t = keyTest();
    const seeded = await seed(t);
    const { token } = await createKey(t, seeded, ["agents:read"], {
      projectId: seeded.projectId,
      stageId: seeded.stageId,
    });

    const response = await get(t, token, "/v1/agents");
    expect(response.status).toBe(403);
    const body = (await response.json()) as ApiErrorBody;
    expect(body.error.message).toContain("pinned");
  });

  test("an expired or revoked key, or one on a disabled account, stops authenticating", async () => {
    const t = keyTest();
    const seeded = await seed(t);
    const expiring = await createKey(t, seeded, ["agents:read"]);
    await t.run(async (ctx) => {
      await ctx.db.patch(expiring._id, { expiresAt: Date.now() - 1000 });
    });
    expect((await get(t, expiring.token, "/v1/agents")).status).toBe(401);

    const revoked = await createKey(t, seeded, ["agents:read"]);
    await t.mutation(api.accountApiKeys.remove, {
      orgId: seeded.orgId,
      keyId: revoked._id,
    });
    expect((await get(t, revoked.token, "/v1/agents")).status).toBe(401);

    const live = await createKey(t, seeded, ["agents:read"]);
    await t.run(async (ctx) => {
      await ctx.db.patch(seeded.accountId, { status: "disabled" });
    });
    expect((await get(t, live.token, "/v1/agents")).status).toBe(401);
  });

  test("a request stamps lastUsedAt and an edit narrows the key at once", async () => {
    vi.useFakeTimers();
    const t = keyTest();
    const seeded = await seed(t);
    const { _id, token } = await createKey(t, seeded, [
      "agents:read",
      "crons:read",
    ]);
    expect((await get(t, token, "/v1/crons")).status).toBe(200);
    // The stamp is scheduled off the request.
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    vi.useRealTimers();
    const used = await t.run(async (ctx) => await ctx.db.get(_id));
    expect(used?.lastUsedAt).toBeGreaterThan(0);

    await t.mutation(api.accountApiKeys.update, {
      orgId: seeded.orgId,
      keyId: _id,
      actions: ["agents:read"],
    });
    expect((await get(t, token, "/v1/crons")).status).toBe(403);
  });
});

describe("editing scoped account keys inline", () => {
  test("an edit changes only the fields it names", async () => {
    const t = keyTest();
    const seeded = await seed(t);
    const { _id } = await createKey(t, seeded, ["agents:read"], {
      projectId: seeded.projectId,
      stageId: seeded.stageId,
      expiresAt: Date.now() + 60_000,
    });

    await t.mutation(api.accountApiKeys.update, {
      orgId: seeded.orgId,
      keyId: _id,
      scope: {},
      expiresAt: null,
    });
    const edited = await t.run(async (ctx) => await ctx.db.get(_id));
    expect(edited).toMatchObject({ name: "Grafana" });
    expect(edited?.stageId).toBeUndefined();
    expect(edited?.expiresAt).toBeUndefined();
    expect(edited?.policy.rules[0].actions).toEqual(["agents:read"]);

    await expect(
      t.mutation(api.accountApiKeys.update, {
        orgId: seeded.orgId,
        keyId: _id,
        expiresAt: Date.now() - 1,
      }),
    ).rejects.toThrow("Expiry must be in the future");
  });

  test("deleting a stage deletes the keys pinned to it", async () => {
    const t = keyTest();
    const seeded = await seed(t);
    await createKey(t, seeded, ["agents:read"], {
      projectId: seeded.projectId,
      stageId: seeded.stageId,
    });
    const orgWide = await createKey(t, seeded, ["agents:read"]);

    await t.run(async (ctx) => {
      const stage = await ctx.db.get(seeded.stageId);
      if (stage) await deleteStageContents(ctx, stage);
    });
    const left = await t.run(
      async (ctx) => await ctx.db.query("accountApiKeys").collect(),
    );
    expect(left.map((key) => key._id)).toEqual([orgWide._id]);
  });
});

describe("making scoped account keys", () => {
  test("the org list shows the account key, then each key's grid and audit row", async () => {
    const t = keyTest();
    const seeded = await seed(t);
    const { _id } = await createKey(t, seeded, [
      "agents:read",
      "agents:write",
      "env:read",
    ]);

    const listed = await t.query(api.apiKeys.listForOrg, {});
    expect(listed?.keys.map((key) => key.name)).toEqual([
      "Account key",
      "Grafana",
    ]);
    expect(listed?.keys[0].actions).toBeUndefined();
    expect(listed?.keys[1]).toMatchObject({
      _id: _id,
      actions: ["agents:read", "agents:write", "env:read"],
    });
    expect(listed?.stages).toEqual([
      {
        projectId: seeded.projectId,
        projectName: "demo-app",
        stageId: seeded.stageId,
        stageName: "Development",
      },
    ]);
    const audit = await t.run(
      async (ctx) => await ctx.db.query("auditEvents").collect(),
    );
    expect(audit.map((row) => [row.action, row.resource.kind])).toEqual([
      ["account-key-created", "accountApiKey"],
    ]);
  });

  test("create refuses an empty grid, a past expiry and another org's stage", async () => {
    const t = keyTest();
    const seeded = await seed(t);
    await expect(createKey(t, seeded, [])).rejects.toThrow(
      "Pick at least one permission",
    );
    await expect(
      createKey(t, seeded, ["agents:read"], { expiresAt: Date.now() - 1 }),
    ).rejects.toThrow("Expiry must be in the future");

    const foreign = await t.run(async (ctx) => {
      const projectId = await ctx.db.insert("projects", {
        authId: "auth_other",
        orgId: await ctx.db.insert("orgs", {
          name: "other",
          slug: "other",
          ownerAuthId: "auth_other",
          plan: "free",
          createdAt: Date.now(),
        }),
        name: "other-app",
        slug: "other-app",
        updatedAt: Date.now(),
      });
      const stageId = await ctx.db.insert("stages", {
        authId: "auth_other",
        projectId: projectId,
        name: "Development",
        kind: "development",
        isDefault: true,
        updatedAt: Date.now(),
      });

      return { projectId: projectId, stageId: stageId };
    });
    await expect(
      createKey(t, seeded, ["agents:read"], foreign),
    ).rejects.toThrow("must reference this account");
  });
});

describe("minting a stage key over the config plane", () => {
  test("the account key mints a runs-only key pinned to the stage, with an audit row", async () => {
    const t = keyTest();
    const seeded = await seed(t);
    const response = await mintStageKey(t, ACCOUNT_SECRET, {
      project: "demo-app",
      stage: "development",
      expiresInSeconds: 3600,
    });
    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      keyId: Id<"accountApiKeys">;
      token: string;
      name: string;
      stage: string;
      expiresAt: string;
    };
    expect(body.token).toMatch(/^bask_/);
    expect(body.stage).toBe("Development");
    expect(body.name).toBe("demo-app/Development runs");
    expect(Date.parse(body.expiresAt)).toBeGreaterThan(Date.now());

    const stored = await t.run(async (ctx) => await ctx.db.get(body.keyId));
    expect(stored).toMatchObject({
      projectId: seeded.projectId,
      stageId: seeded.stageId,
      keyHash: await sha256Hex(body.token),
      policy: { rules: [{ actions: ["runs:read", "runs:write"] }] },
    });
    expect(stored?.createdBy).toBeUndefined();
    const audit = await t.run(
      async (ctx) => await ctx.db.query("auditEvents").collect(),
    );
    expect(audit.map((row) => [row.action, row.actor.kind])).toContainEqual([
      "account-key-created",
      "apiAccountSecret",
    ]);

    // Runs only: the config plane holds nothing for it.
    expect((await get(t, body.token, "/v1/agents")).status).toBe(403);
    const minted = await mintStageKey(t, body.token, {
      project: "demo-app",
      stage: "development",
      expiresInSeconds: 60,
    });
    expect(minted.status).toBe(403);
  });

  test("a CLI login mints as its user; a lent login may not", async () => {
    const t = keyTest();
    const seeded = await seed(t);
    const cli = await seedCliLogin(t, seeded, "bcli_owner");
    const lent = await seedCliLogin(t, seeded, "bcli_lent", true);
    const input = {
      project: "demo-app",
      stage: "development",
      expiresInSeconds: 60,
      name: "claude desktop",
    };

    const response = await mintStageKey(t, cli, input);
    expect(response.status).toBe(201);
    const { keyId } = (await response.json()) as {
      keyId: Id<"accountApiKeys">;
    };
    const stored = await t.run(async (ctx) => await ctx.db.get(keyId));
    expect(stored?.name).toBe("claude desktop");
    expect(stored?.createdBy).toBeDefined();
    expect((await mintStageKey(t, lent, input)).status).toBe(403);
  });

  test("an unknown stage, a missing expiry or one past a year is refused", async () => {
    const t = keyTest();
    await seed(t);
    const unknown = await mintStageKey(t, ACCOUNT_SECRET, {
      project: "demo-app",
      stage: "production",
      expiresInSeconds: 60,
    });
    expect(unknown.status).toBe(404);
    const forever = await mintStageKey(t, ACCOUNT_SECRET, {
      project: "demo-app",
      stage: "development",
    });
    expect(forever.status).toBe(400);
    const tooLong = await mintStageKey(t, ACCOUNT_SECRET, {
      project: "demo-app",
      stage: "development",
      expiresInSeconds: 366 * 24 * 60 * 60,
    });
    expect(tooLong.status).toBe(400);
    const keys = await t.run(
      async (ctx) => await ctx.db.query("accountApiKeys").collect(),
    );
    expect(keys).toHaveLength(0);
  });
});

describe("managing account keys over the config plane", () => {
  test("the account key mints a scoped key, lists it with hint and lastUsedAt, then revokes it", async () => {
    vi.useFakeTimers();
    const t = keyTest();
    await seed(t);
    const response = await mintStageKey(t, ACCOUNT_SECRET, {
      name: "reader",
      actions: ["agents:read"],
      expiresInSeconds: 3600,
    });
    expect(response.status).toBe(201);
    const minted = (await response.json()) as {
      keyId: string;
      token: string;
      keyHint: string;
      actions: string[];
    };
    expect(minted.actions).toEqual(["agents:read"]);
    expect((await get(t, minted.token, "/v1/agents")).status).toBe(200);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    vi.useRealTimers();

    const listed = (await (
      await get(t, ACCOUNT_SECRET, "/v1/account/keys")
    ).json()) as {
      keys: { keyId: string; keyHint: string; lastUsedAt: string | null }[];
    };
    const row = listed.keys.find((key) => key.keyId === minted.keyId);
    expect(row?.keyHint).toBe(minted.keyHint);
    expect(row?.lastUsedAt).not.toBeNull();

    const revoke = await t.fetch(`/v1/account/keys/${minted.keyId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${ACCOUNT_SECRET}` },
    });
    expect(revoke.status).toBe(200);
    expect((await get(t, minted.token, "/v1/agents")).status).toBe(401);
    const again = await t.fetch(`/v1/account/keys/${minted.keyId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${ACCOUNT_SECRET}` },
    });
    expect(again.status).toBe(404);
  });

  test("a scoped key cannot list, mint or revoke keys, so it never mints a wider one", async () => {
    const t = keyTest();
    const seeded = await seed(t);
    const { _id, token } = await createKey(t, seeded, [...API_ACTIONS]);

    expect((await get(t, token, "/v1/account/keys")).status).toBe(403);
    const wider = await mintStageKey(t, token, {
      actions: ["agents:read"],
      expiresInSeconds: 60,
    });
    expect(wider.status).toBe(403);
    const revoke = await t.fetch(`/v1/account/keys/${_id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(revoke.status).toBe(403);
  });

  test("half a scope, an unknown action or no actions without a stage is refused", async () => {
    const t = keyTest();
    await seed(t);
    const halfScope = await mintStageKey(t, ACCOUNT_SECRET, {
      project: "demo-app",
      actions: ["agents:read"],
      expiresInSeconds: 60,
    });
    expect(halfScope.status).toBe(400);
    const unknown = await mintStageKey(t, ACCOUNT_SECRET, {
      actions: ["keys:write"],
      expiresInSeconds: 60,
    });
    expect(unknown.status).toBe(400);
    const bare = await mintStageKey(t, ACCOUNT_SECRET, {
      expiresInSeconds: 60,
    });
    expect(bare.status).toBe(400);
  });
});

async function createKey(
  t: T,
  seeded: Seeded,
  actions: ApiPolicyAction[],
  extra: {
    projectId?: Id<"projects">;
    stageId?: Id<"stages">;
    expiresAt?: number;
  } = {},
): Promise<{ _id: Id<"accountApiKeys">; token: string }> {
  return await t.mutation(api.accountApiKeys.create, {
    orgId: seeded.orgId,
    name: "Grafana",
    actions: actions,
    ...extra,
  });
}

async function get(t: T, token: string, path: string): Promise<Response> {
  return await t.fetch(path, {
    headers: { Authorization: `Bearer ${token}` },
  });
}

async function mintStageKey(
  t: T,
  token: string,
  body: Record<string, string | number | string[]>,
): Promise<Response> {
  return await t.fetch("/v1/account/keys", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

async function seedCliLogin(
  t: T,
  seeded: Seeded,
  token: string,
  lentToAgent?: true,
): Promise<string> {
  const tokenHash = await sha256Hex(token);
  await t.run(async (ctx) => {
    await ctx.db.insert("cliTokens", {
      tokenHash: tokenHash,
      authId: AUTH_ID,
      orgId: seeded.orgId,
      accountId: seeded.accountId,
      status: "active",
      expiresAt: Date.now() + 60_000,
      createdAt: Date.now(),
      ...(lentToAgent ? { lentToAgent: lentToAgent } : {}),
    });
  });

  return token;
}

function keyTest(): ReturnType<typeof convexTest> {
  return convexTest(schema, modules);
}

async function seed(t: T): Promise<Seeded> {
  return await t.run(async (ctx) => {
    const now = Date.now();
    const orgId = await ctx.db.insert("orgs", {
      name: "beeblast",
      slug: "beeblast",
      ownerAuthId: AUTH_ID,
      plan: "free",
      createdAt: now,
    });
    const userId = await ctx.db.insert("users", {
      authId: AUTH_ID,
      email: "owner@example.com",
      name: "Owner",
      plan: "free",
      activeOrgId: orgId,
    });
    await ctx.db.insert("orgMembers", {
      orgId: orgId,
      userId: userId,
      role: "owner",
      createdAt: now,
    });
    const accountId = await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "beeblast",
      secretHash: await sha256Hex(ACCOUNT_SECRET),
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    const projectId = await ctx.db.insert("projects", {
      authId: AUTH_ID,
      orgId: orgId,
      name: "demo-app",
      slug: "demo-app",
      updatedAt: now,
    });
    const stageId = await ctx.db.insert("stages", {
      authId: AUTH_ID,
      projectId: projectId,
      name: "Development",
      kind: "development",
      isDefault: true,
      updatedAt: now,
    });

    return {
      orgId: orgId,
      accountId: accountId,
      projectId: projectId,
      stageId: stageId,
    };
  });
}
