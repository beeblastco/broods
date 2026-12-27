/// <reference types="vite/client" />

import cronsComponent from "@convex-dev/crons/test";
import { convexTest, type TestConvex } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { accountCipher } from "../model/accountKeys";
import { sha256Hex } from "../model/accountSecrets";
import { ENVELOPE_COLUMNS } from "../model/envelope";
import { remapHookRefs } from "../model/hookRefs";
import schema from "../schema";
import { deleteStageContents, duplicateStageContents } from "../stage";
import { seedOwnerAccount } from "./ownerAccount.fixture";

// The hook bundle bucket, in memory: key -> body.
const { bucket } = vi.hoisted(() => ({ bucket: new Map<string, string>() }));

vi.mock("../model/s3", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../model/s3")>()),
  s3ObjectExists: async (_bucket: string, key: string): Promise<boolean> =>
    bucket.has(key),
  writeS3Object: async (
    _bucket: string,
    key: string,
    body: string | Uint8Array,
  ): Promise<number> => {
    bucket.set(
      key,
      typeof body === "string" ? body : new TextDecoder().decode(body),
    );

    return 0;
  },
}));

const modules = import.meta.glob("../**/*.ts");

const ACCOUNT_KEY = "bask_secret_stage_hooks";
const AUTH_ID = "auth_owner";
// The agents API takes only ids shaped like Convex's own, which convex-test's are not.
const NATIVE_ID = "k".repeat(32);
const PROJECT = "stage-hooks";

type T = TestConvex<typeof schema>;

const t = (): T => {
  const tt = convexTest(schema, modules);
  cronsComponent.register(tt);

  return tt;
};

beforeEach((): void => {
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
  vi.stubEnv("TOOL_BUNDLES_BUCKET_NAME", "bundles");
});

afterEach((): void => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  bucket.clear();
});

describe("the same agent on two stages", () => {
  test("deploys with each stage's own project key", async (): Promise<void> => {
    const tt = t();
    const keys = await twoStages(tt);

    expect((await deploy(tt, keys.dev, "development", "v1")).status).toBe(200);
    expect((await deploy(tt, keys.prod, "production", "v1")).status).toBe(200);

    const [dev, prod] = await Promise.all([
      agentHook(tt, "development"),
      agentHook(tt, "production"),
    ]);
    expect(dev.name).toBe("support-hooks");
    expect(prod.name).toBe("support-hooks");
    expect(prod._id).not.toBe(dev._id);
  });

  test("keeps the other stage's hook when one changes", async (): Promise<void> => {
    const tt = t();
    const keys = await twoStages(tt);
    await deploy(tt, keys.dev, "development", "v1");
    await deploy(tt, keys.prod, "production", "v1");
    const before = await agentHook(tt, "production");

    expect((await deploy(tt, keys.dev, "development", "v2")).status).toBe(200);

    expect(await hookVersion(tt, "development")).toBe("v2");
    expect(await agentHook(tt, "production")).toEqual(before);
    expect(await hookVersion(tt, "production")).toBe("v1");
  });

  test("a project key's prune removes only its own stage's hook", async (): Promise<void> => {
    const tt = t();
    const keys = await twoStages(tt);
    await deploy(tt, keys.dev, "development", "v1");
    await deploy(tt, keys.prod, "production", "v1");

    expect((await putManifest(tt, keys.dev, "development", [])).status).toBe(
      200,
    );

    expect(await activeHooks(tt)).toEqual(["Production support-hooks"]);
  });

  test("deleting a stage removes only its own hooks and keeps the shared file", async (): Promise<void> => {
    const tt = t();
    const keys = await twoStages(tt);
    await deploy(tt, keys.dev, "development", "v1");
    await deploy(tt, keys.prod, "production", "v1");
    await accountWideHook(tt, "old", "v0");

    const development = await stageNamed(tt, "development");
    await tt.run(async (ctx) => await deleteStageContents(ctx, development));

    expect(await activeHooks(tt)).toEqual([
      "Production support-hooks",
      "account old",
    ]);
    expect(await hookVersion(tt, "production")).toBe("v1");
  });

  test("a deploy cannot point its agent at another stage's hook", async (): Promise<void> => {
    const tt = t();
    const keys = await twoStages(tt);
    await deploy(tt, keys.prod, "production", "v1");
    const production = await agentHook(tt, "production");

    const response = await putManifest(tt, keys.dev, "development", [
      agent("support", production._id),
    ]);

    expect(response.status).toBe(400);
    expect(await response.text()).toContain("belongs to another stage");
    expect(await activeHooks(tt)).toEqual(["Production support-hooks"]);
  });

  test("a deploy before the copy leaves the account-wide hook as it was", async (): Promise<void> => {
    const tt = t();
    const keys = await twoStages(tt);
    const oldId = await accountWideHook(tt, "support-hooks", "v0");

    expect((await deploy(tt, keys.dev, "development", "v1")).status).toBe(200);

    expect(await hookVersion(tt, "development")).toBe("v1");
    expect(await versionOf(tt, oldId)).toBe("v0");
  });
});

describe("copying a stage", () => {
  test.each(["stage's own", "account-wide"])(
    "gives the copy its own row of a %s hook",
    async (kind): Promise<void> => {
      const tt = t();
      const keys = await twoStages(tt);
      await deploy(tt, keys.dev, "development", "v1");
      if (kind === "account-wide") await undoCopy(tt, "development");
      await tt.run(async (ctx): Promise<void> => {
        const stages = await ctx.db.query("stages").collect();
        const from = stages.find((stage) => stage.kind === "development")!;
        const to = stages.find((stage) => stage.kind === "production")!;
        await duplicateStageContents(
          ctx,
          AUTH_ID,
          from.projectId,
          from._id,
          to._id,
          Date.now(),
        );
      });

      const [source, copy] = await Promise.all([
        agentHook(tt, "development"),
        agentHook(tt, "production"),
      ]);
      expect(copy._id).not.toBe(source._id);
      expect(copy.stageId).toBe((await stageNamed(tt, "production"))._id);
      expect(copy.sha256).toBe(source.sha256);

      await deploy(tt, keys.prod, "production", "v2");
      expect(await versionOf(tt, source._id)).toBe("v1");
      expect(await versionOf(tt, copy._id)).toBe("v2");
    },
  );
});

describe("the one-time copy of account-wide hooks", () => {
  test("counts without writing, copies once, and changes nothing the second time", async (): Promise<void> => {
    const tt = t();
    const keys = await twoStages(tt);
    await deploy(tt, keys.dev, "development", "v1");
    await deploy(tt, keys.prod, "production", "v1");
    const oldId = await undoCopy(tt, "development", "production");
    await accountWideHook(tt, "never-used", "v9");
    const hashes = await manifestHashes(tt);
    const before = await snapshot(tt);

    expect(await copyHooks(tt, false)).toEqual({
      applied: false,
      hooks: 2,
      stages: 2,
      copies: 2,
      unused: 1,
      agentsWithoutStage: 0,
    });
    expect(await snapshot(tt)).toEqual(before);

    expect(await copyHooks(tt, true)).toEqual({
      applied: true,
      hooks: 2,
      stages: 2,
      copies: 2,
      unused: 1,
      agentsWithoutStage: 0,
    });
    const after = await snapshot(tt);
    expect(await activeHooks(tt)).toEqual([
      "Development support-hooks",
      "Production support-hooks",
      "account never-used",
      "account support-hooks",
    ]);
    expect(await versionOf(tt, oldId)).toBe("v1");
    for (const stage of ["development", "production"]) {
      const row = await agentHook(tt, stage);
      expect(row.stageId).toBe((await stageNamed(tt, stage))._id);
      expect(await hookVersion(tt, stage)).toBe("v1");
    }
    expect(await manifestHashes(tt)).toEqual(hashes);

    expect(await copyHooks(tt, true)).toEqual({
      applied: true,
      hooks: 2,
      stages: 0,
      copies: 0,
      unused: 2,
      agentsWithoutStage: 0,
    });
    expect(await snapshot(tt)).toEqual(after);
  });

  test("a stage left out by a stopped run is copied by the next one", async (): Promise<void> => {
    const tt = t();
    const keys = await twoStages(tt);
    await deploy(tt, keys.dev, "development", "v1");
    await deploy(tt, keys.prod, "production", "v1");
    await undoCopy(tt, "development", "production");
    await tt.mutation(internal.account.hookCopies.copyStage, {
      stageId: (await stageNamed(tt, "development"))._id,
    });
    const done = await agentHook(tt, "development");

    expect(await copyHooks(tt, true)).toMatchObject({ stages: 1, copies: 1 });

    expect(await agentHook(tt, "development")).toEqual(done);
    expect((await agentHook(tt, "production")).stageId).toBeDefined();
  });

  test("two account-wide hooks with one name stay two hooks", async (): Promise<void> => {
    const tt = t();
    const keys = await twoStages(tt);
    const first = await accountWideHook(tt, "guard", "v1");
    const second = await accountWideHook(tt, "guard", "v2");
    const deployed = await putManifest(tt, keys.dev, "development", [
      agent("one", first),
      agent("two", second),
    ]);
    expect(deployed.status).toBe(200);

    expect(await copyHooks(tt, true)).toMatchObject({ copies: 2, unused: 0 });

    expect(await hookVersion(tt, "development", "one")).toBe("v1");
    expect(await hookVersion(tt, "development", "two")).toBe("v2");
    expect((await agentHook(tt, "development", "two")).name).toBe("guard-2");
  });

  test("keeps an API agent's stored secrets and its unresolved names", async (): Promise<void> => {
    const tt = t();
    await twoStages(tt);
    const hookId = await accountWideHook(tt, "guard", "v1");
    const put = await api(tt, "PUT", "/v1/env/MODEL_KEY", {
      value: "sk-stored",
    });
    expect(put.status).toBeLessThan(300);
    const created = await api(tt, "POST", "/v1/agents", {
      name: "from-api",
      config: {
        model: { provider: "openai", modelId: "gpt-5" },
        provider: { openai: { apiKey: "${MODEL_KEY}" } },
        hooks: { code: [{ hookId: NATIVE_ID }] },
      },
    });
    expect(created.status).toBe(201);
    await tt.run(
      async (ctx) => await pointAgentsAt(ctx, new Set([NATIVE_ID]), hookId),
    );

    expect(await copyHooks(tt, true)).toMatchObject({ copies: 1 });

    const row = await agentHook(tt, "development", "from-api");
    expect(row.stageId).toBeDefined();
    expect(row.sha256).toBe(await sha256Hex(bundle("v1")));
    const { agentId } = (await created.json()) as { agentId: string };
    const read = await (await api(tt, "GET", `/v1/agents/${agentId}`)).text();
    expect(read).toContain(row._id);
    expect(read).toContain("${MODEL_KEY}");
    expect(await runtimeConfig(tt, "development", "from-api")).toMatchObject({
      provider: { openai: { apiKey: "sk-stored" } },
    });
  });

  test("reports an agent on no stage and does not call its hook unused", async (): Promise<void> => {
    const tt = t();
    const keys = await twoStages(tt);
    const hookId = await accountWideHook(tt, "guard", "v1");
    await putManifest(tt, keys.dev, "development", [agent("lost", hookId)]);
    await tt.run(async (ctx): Promise<void> => {
      for (const row of await ctx.db.query("agentConfigs").collect())
        await ctx.db.delete(row._id);
    });

    expect(await copyHooks(tt, true)).toEqual({
      applied: true,
      hooks: 1,
      stages: 0,
      copies: 0,
      unused: 0,
      agentsWithoutStage: 1,
    });
  });
});

describe("/v1/hooks", () => {
  test("a create names its project and stage", async (): Promise<void> => {
    const tt = t();
    await twoStages(tt);
    const body = {
      name: "guard",
      events: ["agent.finished"],
      bundle: bundle("v1"),
    };

    expect((await api(tt, "POST", "/v1/hooks", body)).status).toBe(400);
    expect(
      (await api(tt, "POST", scoped("development").replace(PROJECT, "x"), body))
        .status,
    ).toBe(404);
    expect(bucket.size).toBe(0);
    const created = await api(tt, "POST", scoped("development"), body);
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({
      name: "guard",
      stageId: (await stageNamed(tt, "development"))._id,
    });
    expect((await api(tt, "POST", scoped("development"), body)).status).toBe(
      409,
    );
    expect((await api(tt, "POST", scoped("production"), body)).status).toBe(
      201,
    );
  });

  test("a list is one stage's, or the whole account's without a stage", async (): Promise<void> => {
    const tt = t();
    const keys = await twoStages(tt);
    await deploy(tt, keys.dev, "development", "v1");
    await accountWideHook(tt, "old", "v0");
    const names = async (path: string): Promise<string[]> => {
      const response = await api(tt, "GET", path);
      const { hooks } = (await response.json()) as {
        hooks: Array<{ name: string }>;
      };

      return hooks.map((hook) => hook.name).sort();
    };

    expect(await names(scoped("development"))).toEqual(["support-hooks"]);
    expect(await names(scoped("production"))).toEqual([]);
    expect(await names("/v1/hooks")).toEqual(["old", "support-hooks"]);
    expect((await api(tt, "GET", `/v1/hooks?project=${PROJECT}`)).status).toBe(
      400,
    );
  });
});

/** Inserts a hook as every release before this one stored it: on the account, on no stage. */
async function accountWideHook(
  tt: T,
  name: string,
  version: string,
): Promise<Id<"accountHooks">> {
  const sha256 = await sha256Hex(bundle(version));
  bucket.set(`old/${sha256}.mjs`, bundle(version));

  return await tt.run(async (ctx) => {
    const account = (await ctx.db.query("accounts").first())!;

    return await ctx.db.insert("accountHooks", {
      accountId: account._id,
      name: name,
      events: ["agent.finished"],
      bundleStorageKey: `old/${sha256}.mjs`,
      sha256: sha256,
      status: "active",
      createdAt: 1,
      updatedAt: 1,
    });
  });
}

async function activeHooks(tt: T): Promise<string[]> {
  return await tt.run(async (ctx) => {
    const names: string[] = [];
    for (const row of await ctx.db.query("accountHooks").collect()) {
      if (row.status !== "active") continue;
      const stage = row.stageId ? await ctx.db.get(row.stageId) : null;
      names.push(`${stage?.name ?? "account"} ${row.name}`);
    }

    return names.sort();
  });
}

function agent(name: string, hookId = `${name}-hooks`): Resource {
  return {
    kind: "agent",
    name: name,
    config: {
      model: { provider: "custom", modelId: "Qwen3.6-27B" },
      agent: { system: "Answer." },
      hooks: { code: [{ hookId: hookId }] },
    },
  };
}

/** The hook a run of this agent loads: by the id in the agent's runtime config. */
async function agentHook(
  tt: T,
  stage: string,
  name = "support",
): Promise<Doc<"accountHooks">> {
  const config = await runtimeConfig(tt, stage, name);
  const { code } = config.hooks as { code: Array<{ hookId: string }> };
  const { accountId } = await projectScope(tt);
  const row = await tt.query(internal.runtimeLookups.accountHookById, {
    accountId: accountId,
    hookId: code[0]!.hookId,
  });
  if (!row) throw new Error(`${name} on ${stage} runs no hook`);

  return row;
}

async function api(
  tt: T,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  return await tt.fetch(path, {
    method: method,
    headers: {
      Authorization: `Bearer ${ACCOUNT_KEY}`,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function bundle(version: string): string {
  return `export default {}; // ${version}`;
}

async function copyHooks(tt: T, apply: boolean): Promise<unknown> {
  return await tt.action(internal.account.hookCopies.run, { apply: apply });
}

interface Resource {
  kind: "agent" | "hook";
  name: string;
  config: Record<string, unknown>;
}

async function deploy(
  tt: T,
  token: string,
  stage: string,
  version: string,
): Promise<Response> {
  return await putManifest(tt, token, stage, [
    agent("support"),
    {
      kind: "hook",
      name: "support-hooks",
      config: { events: ["agent.finished"], bundle: bundle(version) },
    },
  ]);
}

async function hookVersion(
  tt: T,
  stage: string,
  name = "support",
): Promise<string | undefined> {
  return await versionOf(tt, (await agentHook(tt, stage, name))._id);
}

async function manifestHashes(tt: T): Promise<unknown[]> {
  return await Promise.all(
    ["development", "production"].map(async (stage) => {
      const response = await api(tt, "GET", manifestPath(stage));

      return ((await response.json()) as { manifestHash: string }).manifestHash;
    }),
  );
}

function manifestPath(stage: string): string {
  return `/v1/account/projects/${PROJECT}/stages/${stage}/manifest`;
}

/** Rewrites every agent that lists one of `from`, in its config row and its sealed copies. */
async function pointAgentsAt(
  ctx: MutationCtx,
  from: ReadonlySet<string>,
  hookId: Id<"accountHooks">,
): Promise<void> {
  const ids = Object.fromEntries([...from].map((id) => [id, hookId]));
  for (const config of await ctx.db.query("agentConfigs").collect())
    if (config.extraConfig)
      await ctx.db.patch(config._id, {
        extraConfig: remapHookRefs(config.extraConfig, ids),
      });
  for (const row of await ctx.db.query("agents").collect()) {
    const cipher = await accountCipher(ctx, row.accountId);
    for (const column of ENVELOPE_COLUMNS) {
      if (column.table !== "agents" || !row[column.ciphertext]) continue;
      const opened = (await cipher.decrypt(column.scope, {
        ciphertext: row[column.ciphertext]!,
        iv: row[column.iv]!,
        tag: row[column.tag]!,
      }))!;
      const sealed = await cipher.encrypt(
        column.scope,
        remapHookRefs(opened, ids),
      );
      await ctx.db.patch(row._id, {
        [column.ciphertext]: sealed.ciphertext,
        [column.iv]: sealed.iv,
        [column.tag]: sealed.tag,
      });
    }
  }
}

async function projectScope(
  tt: T,
): Promise<{ accountId: Id<"accounts">; projectId: Id<"projects"> }> {
  return await tt.run(async (ctx) => ({
    accountId: (await ctx.db.query("accounts").first())!._id,
    projectId: (await ctx.db.query("projects").first())!._id,
  }));
}

async function putManifest(
  tt: T,
  token: string,
  stage: string,
  resources: Resource[],
): Promise<Response> {
  return await tt.fetch(manifestPath(stage), {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      manifest: {
        version: 1,
        project: PROJECT,
        stage: stage,
        resources: resources,
      },
      prune: true,
    }),
  });
}

async function runtimeConfig(
  tt: T,
  stage: string,
  name: string,
): Promise<Record<string, unknown>> {
  const { _id: stageId } = await stageNamed(tt, stage);

  return await tt.run(async (ctx) => {
    const config = (await ctx.db.query("agentConfigs").collect()).find(
      (row) => row.stageId === stageId && row.name === name,
    );
    const row = await ctx.db.get(config!.agentId as Id<"agents">);
    const cipher = await accountCipher(ctx, row!.accountId);

    return (await cipher.decrypt("agents:encryptedConfig", {
      ciphertext: row!.encryptedConfig!,
      iv: row!.encryptionIv!,
      tag: row!.encryptionTag!,
    }))!;
  });
}

function scoped(stage: string): string {
  return `/v1/hooks?project=${PROJECT}&stage=${stage}`;
}

async function snapshot(tt: T): Promise<unknown> {
  return await tt.run(async (ctx) => ({
    agents: await ctx.db.query("agents").collect(),
    configs: await ctx.db.query("agentConfigs").collect(),
    hooks: await ctx.db.query("accountHooks").collect(),
    records: await ctx.db.query("cliExternalResources").collect(),
  }));
}

async function stageNamed(tt: T, name: string): Promise<Doc<"stages">> {
  return await tt.run(async (ctx) =>
    (await ctx.db.query("stages").collect()).find(
      (stage) => stage.kind === name,
    )!,
  );
}

/** An account with both stages, and a project key pinned to each. */
async function twoStages(tt: T): Promise<{ dev: string; prod: string }> {
  const accountId = await seedOwnerAccount(
    tt,
    await sha256Hex(ACCOUNT_KEY),
    AUTH_ID,
  );
  const keys = { dev: "bpdk_development", prod: "bpdk_production" };
  const hashes = {
    dev: await sha256Hex(keys.dev),
    prod: await sha256Hex(keys.prod),
  };
  await tt.run(async (ctx): Promise<void> => {
    const now = Date.now();
    const org = (await ctx.db.query("orgs").first())!;
    const projectId = await ctx.db.insert("projects", {
      authId: AUTH_ID,
      orgId: org._id,
      name: PROJECT,
      slug: PROJECT,
      updatedAt: now,
    });
    for (const kind of ["development", "production"] as const) {
      const stageId = await ctx.db.insert("stages", {
        authId: AUTH_ID,
        projectId: projectId,
        name: kind === "development" ? "Development" : "Production",
        kind: kind,
        isDefault: kind === "development",
        updatedAt: now,
      });
      await ctx.db.insert("deployKeys", {
        accountId: accountId,
        projectId: projectId,
        stageId: stageId,
        name: "ci",
        keyHash: kind === "development" ? hashes.dev : hashes.prod,
        keyHint: "hint",
        status: "active",
        createdAt: now,
        updatedAt: now,
      });
    }
  });

  return keys;
}

/** Puts stages back to one account-wide `support-hooks`, as before hooks had a stage. */
async function undoCopy(
  tt: T,
  ...stages: string[]
): Promise<Id<"accountHooks">> {
  const rows = await Promise.all(stages.map((stage) => agentHook(tt, stage)));
  const ids = new Set<string>(rows.map((row) => row._id));

  return await tt.run(async (ctx) => {
    const { _id, _creationTime, ...fields } = rows[0]!;
    const oldId = await ctx.db.insert("accountHooks", {
      ...fields,
      projectId: undefined,
      stageId: undefined,
    });
    await pointAgentsAt(ctx, ids, oldId);
    for (const record of await ctx.db.query("cliExternalResources").collect())
      if (ids.has(record.externalId))
        await ctx.db.patch(record._id, { externalId: oldId });
    for (const row of rows) await ctx.db.delete(row._id);

    return oldId;
  });
}

async function versionOf(
  tt: T,
  hookId: Id<"accountHooks">,
): Promise<string | undefined> {
  const row = await tt.run(async (ctx) => await ctx.db.get(hookId));

  return bucket.get(row?.bundleStorageKey ?? "")?.split("// ")[1];
}
