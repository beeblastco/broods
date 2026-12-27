/// <reference types="vite/client" />
import workosTest from "@convex-dev/workos-authkit/test";
import { convexTest, type TestConvex } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import { api, components, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { accountCipher } from "../model/accountKeys";
import { sha256Hex } from "../model/accountSecrets";
import {
  openUserToken,
  sealUserToken,
  USER_TOKEN_SECRET_PREFIX,
} from "../model/userToken";
import schema from "../schema";

const AUTH_ID = "user_token_secret_owner";
const ACCOUNT_KEY = "bask_token_fixture_key";
const modules = import.meta.glob("../**/*.ts");

type T = TestConvex<typeof schema>;

afterEach((): void => {
  vi.unstubAllEnvs();
});

test("an admin mints the signing secret once and core opens tokens with it", async (): Promise<void> => {
  const { t, caller, accountId, projectId, stageId } = await setup();
  const scope = { projectId: projectId, stageId: stageId };

  await expect(
    caller.mutation(api.agent.deployments.rotateUserTokenSecret, scope),
  ).rejects.toThrow("Generate the stage's runtime key first.");
  const deployment = await caller.mutation(
    api.agent.deployments.ensureForStage,
    scope,
  );
  expect(
    await caller.query(api.agent.deployments.userTokenSecretForStage, scope),
  ).toBeNull();

  const first = await caller.mutation(
    api.agent.deployments.rotateUserTokenSecret,
    scope,
  );
  const second = await caller.mutation(
    api.agent.deployments.rotateUserTokenSecret,
    scope,
  );

  expect(second.secret.startsWith(USER_TOKEN_SECRET_PREFIX)).toBe(true);
  expect(second.secret).not.toBe(first.secret);
  expect(
    await caller.query(api.agent.deployments.userTokenSecretForStage, scope),
  ).toMatchObject({ hint: second.hint });

  const resolved = await t.query(
    internal.runtimeLookups.deploymentByApiKeyHash,
    {
      apiKeyHash: await sha256Hex(deployment.rawApiKey),
    },
  );
  const sealed = resolved?.userTokenSecret;
  expect(sealed).toBeDefined();
  expect(JSON.stringify(sealed)).not.toContain(second.secret);
  const opened = await t.run(async (ctx) =>
    (await accountCipher(ctx, accountId)).decrypt(
      "agentDeployments:userTokenSecretCiphertext",
      sealed!,
    ),
  );
  expect(opened).toEqual({ value: second.secret });

  // Rotation voids every token the earlier secret signed.
  const token = { userId: "alice", expiresAt: Date.now() + 60_000 };
  expect(
    await openUserToken(
      await sealUserToken(token, first.secret),
      second.secret,
    ),
  ).toBeNull();
  expect(
    await openUserToken(
      await sealUserToken(token, second.secret),
      second.secret,
    ),
  ).toEqual(token);
});

test("the CLI route rotates the secret the dashboard does, behind keys:write", async (): Promise<void> => {
  const { t, caller, projectId, stageId } = await setup();
  const scope = { projectId: projectId, stageId: stageId };
  const route =
    "/v1/account/projects/fixture/stages/development/user-token-secret";
  const post = async (token: string): Promise<Response> =>
    await t.fetch(route, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });

  expect((await post(ACCOUNT_KEY)).status).toBe(404);
  await caller.mutation(api.agent.deployments.ensureForStage, scope);
  expect((await post("bask_not_this_account")).status).toBe(401);

  const response = await post(ACCOUNT_KEY);
  expect(response.status).toBe(200);
  const rotated = (await response.json()) as { secret: string; hint: string };
  expect(rotated.secret.startsWith(USER_TOKEN_SECRET_PREFIX)).toBe(true);
  expect(
    await caller.query(api.agent.deployments.userTokenSecretForStage, scope),
  ).toMatchObject({ hint: rotated.hint });

  // The manifest sync reports the hint, so the CLI can tell a stale local copy.
  const deployment = await t.mutation(
    internal.cli.sync.ensureRuntimeKeyBySecretHash,
    {
      secretHash: await sha256Hex(ACCOUNT_KEY),
      project: "fixture",
      stage: "development",
    },
  );
  expect(deployment?.userTokenSecretHint).toBe(rotated.hint);

  // A `broods login` token answers for its member, who must hold keys:write.
  const cliArgs = {
    secretHash: await sha256Hex(ACCOUNT_KEY),
    project: "fixture",
    stage: "development",
    actorKind: "cli" as const,
  };
  await expect(
    t.mutation(internal.cli.sync.rotateUserTokenSecretBySecretHash, {
      ...cliArgs,
      cliAuthId: "user_not_a_member",
    }),
  ).rejects.toThrow("needs keys:write");
  const owned = await t.mutation(
    internal.cli.sync.rotateUserTokenSecretBySecretHash,
    { ...cliArgs, cliAuthId: AUTH_ID },
  );
  expect(owned?.secret).not.toBe(rotated.secret);
});

test("an admin turns an agent's user-token requirement on and off", async (): Promise<void> => {
  const { t, caller, accountId, projectId, stageId } = await setup();
  const { configId, agentId } = await t.run(async (ctx) => {
    const now = Date.now();
    // A row from before the requirement shipped: no field at all.
    const agentId = await ctx.db.insert("agents", {
      accountId: accountId,
      name: "legacy",
      createdAt: now,
      updatedAt: now,
    });
    const configId = await ctx.db.insert("agentConfigs", {
      authId: AUTH_ID,
      projectId: projectId,
      stageId: stageId,
      name: "legacy",
      agentId: agentId,
      updatedAt: now,
    });

    return { configId: configId, agentId: agentId };
  });
  const config = { configId: configId };

  expect(
    await caller.query(api.agent.config.userTokenRequirement, config),
  ).toBe(false);
  await caller.mutation(api.agent.config.setRequireUserToken, {
    ...config,
    required: true,
  });
  expect(
    await caller.query(api.agent.config.userTokenRequirement, config),
  ).toBe(true);
  await caller.mutation(api.agent.config.setRequireUserToken, {
    ...config,
    required: false,
  });

  expect(
    (await t.run(async (ctx) => ctx.db.get(agentId)))?.requireUserToken,
  ).toBe(false);
});

async function setup(): Promise<{
  t: T;
  caller: ReturnType<T["withIdentity"]>;
  accountId: Id<"accounts">;
  projectId: Id<"projects">;
  stageId: Id<"stages">;
}> {
  vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
  vi.stubEnv("SERVICE_AUTH_SECRET", "test-service-secret");
  const t = convexTest(schema, modules);
  workosTest.register(t);
  await seedAuthUser(t);
  const caller = t.withIdentity({ subject: AUTH_ID });
  const orgId = await caller.mutation(api.org.orgs.create, {
    name: "Token fixture",
  });
  const account = await t.mutation(internal.account.accounts.create, {
    orgId: orgId,
    username: "token-fixture",
    secretHash: await sha256Hex(ACCOUNT_KEY),
  });
  const { projectId, stageId } = await t.run(async (ctx) => {
    const now = Date.now();
    const projectId = await ctx.db.insert("projects", {
      authId: AUTH_ID,
      orgId: orgId,
      name: "fixture",
      slug: "fixture",
      updatedAt: now,
    });
    const stageId = await ctx.db.insert("stages", {
      authId: AUTH_ID,
      projectId: projectId,
      name: "Development",
      kind: "development" as const,
      isDefault: true,
      updatedAt: now,
    });

    return { projectId: projectId, stageId: stageId };
  });

  return {
    t: t,
    caller: caller,
    accountId: account._id,
    projectId: projectId,
    stageId: stageId,
  };
}

test("an account key's combined lookup names the agent's own stage", async (): Promise<void> => {
  const { t, caller, accountId, projectId, stageId } = await setup();
  const deployment = await caller.mutation(
    api.agent.deployments.ensureForStage,
    { projectId: projectId, stageId: stageId },
  );
  const [deployed, unstaged] = await t.run(async (ctx) => {
    const now = Date.now();
    const agent = (name: string): Promise<Id<"agents">> =>
      ctx.db.insert("agents", {
        accountId: accountId,
        name: name,
        createdAt: now,
        updatedAt: now,
      });
    const ids = [await agent("deployed"), await agent("unstaged")] as const;
    await ctx.db.insert("agentConfigs", {
      authId: AUTH_ID,
      name: "deployed",
      agentId: ids[0],
      projectId: projectId,
      stageId: stageId,
      updatedAt: now,
    });

    return ids;
  });
  const lookup = async (agentId: string) =>
    await t.query(internal.runtimeLookups.directAccountAndAgent, {
      secretHash: await sha256Hex(ACCOUNT_KEY),
      agentId: agentId,
    });

  expect(await lookup(deployed)).toMatchObject({
    agent: { name: "deployed" },
    agentDeployment: {
      endpointId: deployment.endpointId,
      projectSlug: deployment.projectSlug,
      stageSlug: deployment.stageSlug,
    },
  });
  expect(await lookup(unstaged)).toMatchObject({
    agent: { name: "unstaged" },
    agentDeployment: null,
  });
});

async function seedAuthUser(t: T): Promise<void> {
  const now = new Date().toISOString();
  await t.mutation(components.workOSAuthKit.lib.onWebhookEvent, {
    event: {
      id: "evt_user_token_signup",
      event: "user.created",
      createdAt: now,
      data: {
        id: AUTH_ID,
        email: "token-owner@example.invalid",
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
      email: "token-owner@example.invalid",
      name: "Token owner",
      plan: "free",
    });
  });
}

test("named keys are independent of each other and default rotation", async (): Promise<void> => {
  const { t, caller, accountId, projectId, stageId } = await setup();
  const scope = { projectId: projectId, stageId: stageId };
  const keys = api.agent.deployments;
  const primary = await caller.mutation(keys.ensureForStage, scope);
  const one = await caller.mutation(keys.createNamedKey, {
    ...scope,
    name: "Email",
  });
  const two = await caller.mutation(keys.createNamedKey, {
    ...scope,
    name: "Worker",
  });
  await expect(
    caller.mutation(keys.createNamedKey, { ...scope, name: " Email " }),
  ).rejects.toThrow("already in use");
  const principal = async (raw: string): Promise<string | undefined> =>
    (
      await t.query(internal.runtimeLookups.deploymentByApiKeyHash, {
        apiKeyHash: await sha256Hex(raw),
      })
    )?.endpointId;
  const agentId = await t.run((ctx) =>
    ctx.db.insert("agents", {
      accountId: accountId,
      name: "example",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }),
  );
  const direct = async (raw: string): Promise<string | undefined> =>
    (
      await t.query(internal.runtimeLookups.directDeploymentAndAgent, {
        apiKeyHash: await sha256Hex(raw),
        agentId: agentId,
      })
    )?.deployment.endpointId;
  expect(await direct(primary.rawApiKey)).toBe(primary.endpointId);
  expect(await direct(one.rawApiKey)).toBe(primary.endpointId);
  expect(await principal(one.rawApiKey)).toBe(primary.endpointId);
  expect(await principal(two.rawApiKey)).toBe(primary.endpointId);
  await t.mutation(internal.agent.deployments.touchLastUsed, {
    apiKeyHash: await sha256Hex(two.rawApiKey),
    usedAt: 123,
  });
  const listed = await caller.query(keys.listNamedKeys, scope);
  expect(listed).toHaveLength(2);
  expect(listed[1]).toMatchObject({ name: "Worker", lastUsedAt: 123 });
  expect(JSON.stringify(listed)).not.toContain("apiKeyHash");
  expect(
    JSON.stringify(await t.run(async (ctx) => await ctx.db.get(one.id))),
  ).not.toContain(one.rawApiKey);
  await expect(
    t.mutation(keys.revokeNamedKey, { ...scope, id: one.id }),
  ).rejects.toThrow();
  const other = await t.run(
    async (ctx) =>
      await ctx.db.insert("stages", {
        authId: AUTH_ID,
        projectId: projectId,
        name: "Other",
        kind: "development",
        isDefault: false,
        updatedAt: Date.now(),
      }),
  );
  await caller.mutation(keys.ensureForStage, { ...scope, stageId: other });
  await expect(
    caller.mutation(keys.createNamedKey, { ...scope, name: "worker" }),
  ).rejects.toThrow("already in use");
  await expect(
    caller.mutation(keys.revokeNamedKey, {
      projectId: projectId,
      stageId: other,
      id: one.id,
    }),
  ).rejects.toThrow("not found");
  await caller.mutation(keys.revokeNamedKey, { ...scope, id: one.id });
  expect(await principal(one.rawApiKey)).toBeUndefined();
  expect(await direct(one.rawApiKey)).toBeUndefined();
  expect(await direct(two.rawApiKey)).toBe(primary.endpointId);
  expect(await principal(two.rawApiKey)).toBe(primary.endpointId);
  expect(await principal(primary.rawApiKey)).toBe(primary.endpointId);
  await caller.mutation(keys.rotate, scope);
  expect(await principal(primary.rawApiKey)).toBeUndefined();
  expect(await principal(two.rawApiKey)).toBe(primary.endpointId);
});
