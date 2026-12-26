/// <reference types="vite/client" />

import { convexTest, type TestConvex } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { fakeFileSystemServer } from "../../../apps/core/tests/helpers/fake-file-system";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { sha256Hex } from "../model/accountSecrets";
import { workspaceNamespace } from "../model/workspaceRules";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

const CORE_URL = "https://core.test";
const PROJECT = "prune";
const SECRET = "bask_secret_prune";
const STAGE = "development";
const STAGE_PATH = `/v1/account/projects/${PROJECT}/stages/${STAGE}`;

type T = TestConvex<typeof schema>;

const t = (): T => convexTest(schema, modules);

interface Seeded {
  instanceId: Id<"sandboxInstances">;
  manualId: Id<"sandboxConfigs">;
  sandboxId: Id<"sandboxConfigs">;
}

describe("cli prune and delete terminate reserved instances first", () => {
  beforeEach(() => {
    vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
    vi.stubEnv("BROODS_ACCOUNT_MANAGE_URL", CORE_URL);
    vi.stubEnv("SERVICE_AUTH_SECRET", "service-secret");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  test("a delete terminates while the config exists, then drops it", async () => {
    const tt = t();
    const seeded = await seedStage(tt);
    const terminated: { url: string; configExists: boolean }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string): Promise<Response> => {
        const configExists = await tt.run(
          async (ctx): Promise<boolean> =>
            (await ctx.db.get(seeded.sandboxId)) !== null,
        );
        terminated.push({ url: url, configExists: configExists });
        // Core drops the mirror row once the terminate succeeds.
        await tt.run(async (ctx): Promise<void> => {
          await ctx.db.delete(seeded.instanceId);
        });

        return new Response("{}", { status: 200 });
      }),
    );

    const response = await deleteSandbox(tt);

    expect(response.status).toBe(200);
    expect(terminated).toEqual([
      {
        url: `${CORE_URL}/v1/sandboxes/${seeded.sandboxId}/terminate`,
        configExists: true,
      },
    ]);
    expect(await remainingNames(tt)).toEqual(["manual", "ws"]);
  });

  test("a failed terminate keeps the config and answers 409", async () => {
    const tt = t();
    await seedStage(tt);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (): Promise<Response> => new Response("", { status: 502 })),
    );

    const response = await deleteSandbox(tt);
    const body: { error: { code: string } } = await response.json();

    expect(response.status).toBe(409);
    expect(body.error.code).toBe("sandbox_instance_reserved");
    expect(await remainingNames(tt)).toEqual(["box", "manual", "ws"]);
  });

  test("a sandbox kept for unsaved writes keeps its config and its workspace, but not from a purge", async () => {
    const tt = t();
    const seeded = await seedStage(tt);
    const fileSystem = fakeFileSystemServer();
    vi.stubEnv("FILE_SYSTEM_URL", "http://file-system.test");
    vi.stubEnv("FILE_SYSTEM_ADMIN_SECRET", "admin-secret");
    vi.stubGlobal(
      "fetch",
      async (url: string, init?: RequestInit): Promise<Response> =>
        url.startsWith(CORE_URL)
          ? Response.json(
              { error: { code: "workspace_unsaved", message: "not saved" } },
              { status: 409 },
            )
          : await fileSystem.handle(new Request(url, init)),
    );
    const workspaceId = await tt.run(
      async (ctx) => (await ctx.db.query("workspaceConfigs").first())!._id,
    );
    const remove = async (path: string): Promise<[number, string?]> => {
      const response = await tt.fetch(path, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${SECRET}` },
      });
      const body: { error?: { message: string } } = await response.json();

      return [response.status, body.error?.message];
    };

    expect(await remove(`/v1/sandboxes/${seeded.sandboxId}`)).toEqual([
      409,
      "not saved",
    ]);
    expect(await remove(`/v1/workspaces/${workspaceId}`)).toEqual([
      409,
      "not saved",
    ]);
    expect(await remainingNames(tt)).toEqual(["box", "manual", "ws"]);

    expect(await remove(`/v1/workspaces/${workspaceId}?purge=1`)).toEqual([
      200,
      undefined,
    ]);
  });

  test("a retired disk workspace and the worker sandbox with its only files stay until a purge", async () => {
    const tt = t();
    const seeded = await seedStage(tt);
    const fileSystem = fakeFileSystemServer();
    vi.stubEnv("FILE_SYSTEM_URL", "http://file-system.test");
    vi.stubEnv(
      "FILE_SYSTEM_ADMIN_SECRET",
      "admin-secret-0123456789abcdef0123456789",
    );
    const ended: string[] = [];
    vi.stubGlobal(
      "fetch",
      async (url: string, init?: RequestInit): Promise<Response> => {
        if (!url.startsWith(CORE_URL))
          return await fileSystem.handle(new Request(url, init));
        ended.push(url);

        return Response.json({ status: "terminated" });
      },
    );
    const workspaceId = await tt.run(async (ctx) => {
      const workspace = (await ctx.db.query("workspaceConfigs").first())!;
      await ctx.db.patch(workspace._id, {
        config: { storage: { provider: "disk" } },
      });
      for (const instance of await ctx.db.query("sandboxInstances").collect())
        await ctx.db.patch(instance._id, { provider: "worker" });

      return workspace._id;
    });
    const request = async (
      method: string,
      path: string,
      body?: unknown,
    ): Promise<[number, string]> => {
      const response = await tt.fetch(path, {
        method: method,
        headers: {
          Authorization: `Bearer ${SECRET}`,
          "Content-Type": "application/json",
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });

      return [response.status, await response.text()];
    };

    for (const path of [
      `/v1/sandboxes/${seeded.manualId}`,
      `/v1/workspaces/${workspaceId}`,
      `${STAGE_PATH}/resources/workspace/ws`,
    ]) {
      const [status, text] = await request("DELETE", path);
      expect(status).toBe(409);
      expect(text).toContain("only files");
      expect(text).toContain("purge");
    }
    const manifest = { version: 1, project: PROJECT, stage: STAGE };
    const [deployed] = await request("PUT", `${STAGE_PATH}/manifest`, {
      manifest: { ...manifest, resources: [] },
      prune: true,
    });
    expect(deployed).toBe(200);
    // The deploy ends the sandbox its code dropped, and no other.
    expect(ended).toEqual([
      `${CORE_URL}/v1/sandboxes/${seeded.sandboxId}/terminate`,
    ]);
    expect(await remainingNames(tt)).toEqual(["box", "manual", "ws"]);
    const trashed = await tt.run(async (ctx) =>
      ctx.db.query("workspaceConfigs").first(),
    );
    expect(trashed?.deletedAt).toBeUndefined();

    const [purged] = await request(
      "DELETE",
      `/v1/workspaces/${workspaceId}?purge=1`,
    );
    expect(purged).toBe(200);
    expect(ended).toHaveLength(2);
    expect(await remainingNames(tt)).toEqual(["box", "manual"]);
  });

  test("a prune keeps a still-reserved sandbox and reports it", async () => {
    const tt = t();
    await seedStage(tt);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (): Promise<Response> => new Response("", { status: 502 })),
    );

    const response = await tt.fetch(`${STAGE_PATH}/manifest`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${SECRET}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        manifest: {
          version: 1,
          project: PROJECT,
          stage: STAGE,
          resources: [],
        },
        prune: true,
      }),
    });
    const body: { warnings: { reservedResources: string[] } } =
      await response.json();

    expect(response.status).toBe(200);
    expect(body.warnings.reservedResources).toEqual(['sandbox "box"']);
    expect(await remainingNames(tt)).toEqual(["box", "manual"]);
  });

  test("a workspace delete tries to terminate, then trashes it anyway", async () => {
    const tt = t();
    const seeded = await seedStage(tt);
    const fetchMock = vi.fn(
      async (): Promise<Response> => new Response("", { status: 502 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const response = await tt.fetch(`${STAGE_PATH}/resources/workspace/ws`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${SECRET}` },
    });

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledWith(
      `${CORE_URL}/v1/sandboxes/${seeded.manualId}/terminate`,
      expect.anything(),
    );
    expect(await remainingNames(tt)).toEqual(["box", "manual"]);
  });
});

async function deleteSandbox(tt: T): Promise<Response> {
  return await tt.fetch(`${STAGE_PATH}/resources/sandbox/box`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${SECRET}` },
  });
}

// A workspace in the trash is not one that remains.
async function remainingNames(tt: T): Promise<string[]> {
  return await tt.run(async (ctx): Promise<string[]> => {
    const sandboxes = await ctx.db.query("sandboxConfigs").collect();
    const workspaces = await ctx.db.query("workspaceConfigs").collect();
    const live = workspaces.filter((row) => row.deletedAt === undefined);

    return [...sandboxes, ...live].map((row): string => row.name).sort();
  });
}

// Seeds CLI sandbox "box" and CLI workspace "ws", both reserved ("ws" via config "manual").
async function seedStage(tt: T): Promise<Seeded> {
  const secretHash = await sha256Hex(SECRET);
  await tt.run(async (ctx): Promise<void> => {
    const now = Date.now();
    const orgId = await ctx.db.insert("orgs", {
      name: "beeblast",
      slug: "beeblast",
      ownerAuthId: "auth_owner",
      plan: "free",
      createdAt: now,
    });
    const userId = await ctx.db.insert("users", {
      authId: "auth_owner",
      email: "owner@example.com",
      name: "Owner",
      plan: "free",
    });
    await ctx.db.insert("orgMembers", {
      orgId: orgId,
      userId: userId,
      role: "owner",
      createdAt: now,
    });
    await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "beeblast-dev",
      secretHash: secretHash,
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
  });
  await tt.mutation(internal.cli.sync.syncManifestBySecretHash, {
    secretHash: secretHash,
    manifest: { version: 1, project: PROJECT, stage: STAGE, resources: [] },
  });

  return await tt.run(async (ctx): Promise<Seeded> => {
    const account = await ctx.db.query("accounts").unique();
    const project = await ctx.db.query("projects").unique();
    const stage = await ctx.db.query("stages").unique();
    if (!account || !project || !stage) throw new Error("stage not synced");
    const now = Date.now();
    const scope = {
      accountId: account._id,
      projectId: project._id,
      stageId: stage._id,
      createdAt: now,
      updatedAt: now,
    };
    const sandboxId = await ctx.db.insert("sandboxConfigs", {
      ...scope,
      name: "box",
      managedBy: "cli",
    });
    const manualId = await ctx.db.insert("sandboxConfigs", {
      ...scope,
      name: "manual",
      managedBy: "dashboard",
    });
    const workspaceId = await ctx.db.insert("workspaceConfigs", {
      ...scope,
      name: "ws",
      config: {},
      managedBy: "cli",
    });
    const instanceId = await ctx.db.insert("sandboxInstances", {
      accountId: account._id,
      projectId: project._id,
      stageId: stage._id,
      provider: "sandbox",
      reservationKey: "box-reservation",
      sandboxConfigId: sandboxId,
      externalId: "sbx_box",
      name: "box",
      status: "running",
      specs: { vcpu: 1, memoryMb: 1024, storageGb: 1 },
      createdAt: now,
      lastUsedAt: now,
    });
    // A workspace reservation is keyed by its namespace, or a folder of it, and its config.
    const namespace = await workspaceNamespace(account._id, workspaceId);
    await ctx.db.insert("sandboxInstances", {
      accountId: account._id,
      projectId: project._id,
      stageId: stage._id,
      provider: "sandbox",
      reservationKey: `${namespace}@${manualId}`,
      sandboxConfigId: manualId,
      externalId: "sbx_ws",
      name: "ws",
      status: "running",
      specs: { vcpu: 1, memoryMb: 1024, storageGb: 1 },
      createdAt: now,
      lastUsedAt: now,
    });

    return { instanceId: instanceId, manualId: manualId, sandboxId: sandboxId };
  });
}
