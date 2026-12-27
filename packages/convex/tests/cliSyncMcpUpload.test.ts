/// <reference types="vite/client" />

import cronsComponent from "@convex-dev/crons/test";
import { convexTest, type TestConvex } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Doc } from "../_generated/dataModel";
import { sha256Hex } from "../model/accountSecrets";
import schema from "../schema";

const { written, heldReads } = vi.hoisted(() => ({
  written: [] as string[],
  heldReads: { left: Infinity },
}));

vi.mock("../model/s3", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../model/s3")>()),
  writeS3Object: async (_bucket: string, key: string): Promise<number> =>
    written.push(key),
}));

// Past `heldReads.left` reads a row holds nothing, as after another sync of the stage replaced it.
vi.mock("../model/bundles", async (importOriginal) => {
  const original = await importOriginal<typeof import("../model/bundles")>();

  return {
    ...original,
    heldMcpBundle: (
      row: Doc<"mcp">,
    ): ReturnType<typeof original.heldMcpBundle> =>
      heldReads.left-- > 0 ? original.heldMcpBundle(row) : null,
  };
});

const modules = import.meta.glob("../**/*.ts");
// By path, untyped here: the CLI's sources do not typecheck under this package's config.
const CLI_SYNC_MODULE = new URL("../../broods/src/sync.ts", import.meta.url)
  .href;

const PROJECT = "mcp-upload";
const SECRET = "bask_secret_mcp_upload";
const BUNDLE_BYTES = 200_000;

type T = TestConvex<typeof schema>;
type Manifest = {
  version: 1;
  project: string;
  stage: string;
  resources: Array<{ kind: "mcp"; name: string; config: McpConfig }>;
};
type McpConfig = { bundle?: string; sha256: string; allowedTools: string[] };
type Remote = { manifest: Manifest; revision: number; manifestHash: string };
// The slice of `BroodsSyncClient` that `broods dev` and `broods deploy` drive.
interface SyncClient {
  handChanges(project: string, stage: string): Promise<unknown>;
  getManifest(project: string, stage: string): Promise<Remote | null>;
  putManifest(
    manifest: Manifest,
    prune: boolean,
    rotateRuntimeKey?: boolean,
    revision?: number,
  ): Promise<unknown>;
}

const t = (): T => {
  const tt = convexTest(schema, modules);
  cronsComponent.register(tt);

  return tt;
};

beforeEach((): void => {
  vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
  vi.stubEnv("TOOL_BUNDLES_BUCKET_NAME", "bundles");
});
afterEach((): void => {
  vi.unstubAllEnvs();
  written.length = 0;
  heldReads.left = Infinity;
});

test("an unchanged bundle is not sent again, and the stage reads back the same", async (): Promise<void> => {
  const tt = t();
  await seedAccount(tt);
  const wire = { puts: [] as number[], reads: 0 };
  const client = await cliClient(tt, wire);
  const manifest = await mcpManifest("v1");
  const deploy = async (sent: Manifest): Promise<void> => {
    await client.handChanges(PROJECT, "development");
    await client.putManifest(sent, true);
  };

  await deploy(manifest);
  const [first, row] = [await read(tt), await servers(tt)];
  await deploy(manifest);

  expect(wire.puts).toHaveLength(2);
  expect(wire.puts[0]).toBeGreaterThan(BUNDLE_BYTES);
  expect(wire.puts[1]).toBeLessThan(1_000);
  expect(written).toHaveLength(1);
  expect(await servers(tt)).toEqual(row);
  const second = await read(tt);
  expect(second.manifest).toEqual(first.manifest);
  expect(second.manifestHash).toBe(first.manifestHash);

  const changed = await mcpManifest("v2");
  await deploy(changed);
  expect(wire.reads).toBe(3);
  expect(wire.puts).toHaveLength(3);
  expect(wire.puts[2]).toBeGreaterThan(BUNDLE_BYTES);
  expect((await servers(tt))[0]?.sha256).toBe(
    changed.resources[0]?.config.sha256,
  );
});

test("other settings of a held server still change", async (): Promise<void> => {
  const tt = t();
  await seedAccount(tt);
  const manifest = await mcpManifest("v1");
  expect((await put(tt, manifest)).status).toBe(200);
  const [before] = await servers(tt);

  const response = await put(tt, held(manifest, ["write"]));
  expect(response.status).toBe(200);
  expect(await response.json()).not.toHaveProperty("heldMcpBundles");

  const [after] = await servers(tt);
  expect(after).toEqual({
    ...before,
    allowedTools: ["write"],
    updatedAt: after?.updatedAt,
  });
});

test("only the stage's own complete row counts as held, and a refusal changes nothing", async (): Promise<void> => {
  const tt = t();
  await seedAccount(tt);
  const manifest = await mcpManifest("v1");
  const refused = async (sent: Manifest): Promise<void> => {
    const before = await state(tt);
    const response = await put(tt, sent);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: { code: "mcp_upload_required" },
      mcp: ["search"],
    });
    expect(await state(tt)).toEqual(before);
  };

  await refused(held(manifest));
  expect((await put(tt, manifest)).status).toBe(200);
  await refused({ ...held(manifest), stage: "production" });
  await refused(held(await mcpManifest("v2")));
  for (const missing of ["workersCompatible", "bundleStorageKey"]) {
    await tt.run(async (ctx): Promise<void> => {
      const row = (await ctx.db.query("mcp").first())!;
      await ctx.db.patch(row._id, { [missing]: undefined });
    });
    await refused(held(manifest));
    expect((await put(tt, manifest)).status).toBe(200);
  }
});

test("one name sent both held and with a new bundle is refused, and changes nothing", async (): Promise<void> => {
  const tt = t();
  await seedAccount(tt);
  const manifest = await mcpManifest("v1");
  expect((await put(tt, manifest)).status).toBe(200);
  const before = await state(tt);
  const next = await mcpManifest("v2");

  const response = await put(tt, {
    ...manifest,
    resources: [...held(manifest).resources, ...next.resources],
  });

  expect(response.status).toBe(400);
  expect(await response.text()).toContain("mcp:search is declared twice");
  expect(await state(tt)).toEqual(before);
});

test("a row replaced after the first check is refused under the claim", async (): Promise<void> => {
  const tt = t();
  await seedAccount(tt);
  const manifest = await mcpManifest("v1");
  expect((await put(tt, manifest)).status).toBe(200);
  const before = await servers(tt);
  const { revision } = await read(tt);
  heldReads.left = 1;

  const response = await put(tt, held(manifest));

  expect(response.status).toBe(409);
  expect(await servers(tt)).toEqual(before);
  const sync = await tt.run(
    async (ctx) => await ctx.db.query("stageSyncs").first(),
  );
  expect(sync?.activeUntil).toBeUndefined();
  expect(sync?.revision).toBe(revision + 1);
});

test("a connection dropped mid-upload or before the retry leaves the stage as it was", async (): Promise<void> => {
  const tt = t();
  await seedAccount(tt);
  const wire = { puts: [] as number[], dropAtPut: 0 };
  const client = await cliClient(tt, wire);
  const [v1, v2] = [await mcpManifest("v1"), await mcpManifest("v2")];
  const devSync = async (
    whileOpen?: () => Promise<unknown>,
  ): Promise<unknown> => {
    const remote = await client.getManifest(PROJECT, "development");
    await whileOpen?.();

    return await client.putManifest(v1, true, false, remote?.revision ?? 0);
  };

  wire.dropAtPut = 1;
  await expect(devSync()).rejects.toThrow("Cannot reach");
  expect(await servers(tt)).toEqual([]);

  wire.dropAtPut = 0;
  await devSync();
  // The row loses its flag after the read, so the server refuses and the retry is cut.
  const dropFlag = async (): Promise<void> =>
    await tt.run(async (ctx): Promise<void> => {
      const row = (await ctx.db.query("mcp").first())!;
      await ctx.db.patch(row._id, { workersCompatible: undefined });
    });
  wire.dropAtPut = wire.puts.length + 2;
  let before: unknown;
  await expect(
    devSync(async (): Promise<void> => {
      await dropFlag();
      before = await state(tt);
    }),
  ).rejects.toThrow("Cannot reach");
  expect(await state(tt)).toEqual(before);

  wire.dropAtPut = 0;
  await devSync();
  expect((await servers(tt))[0]).toMatchObject({
    sha256: v1.resources[0]?.config.sha256,
    workersCompatible: expect.any(Boolean),
  });
  await client.putManifest(v2, true);
  expect((await servers(tt))[0]?.sha256).toBe(v2.resources[0]?.config.sha256);
});

// A real `BroodsSyncClient` on the test backend. PUT number `dropAtPut` never arrives.
async function cliClient(
  tt: T,
  wire: { puts: number[]; reads?: number; dropAtPut?: number },
): Promise<SyncClient> {
  const { BroodsSyncClient } = (await import(
    /* @vite-ignore */ CLI_SYNC_MODULE
  )) as {
    BroodsSyncClient: new (options: {
      baseUrl: string;
      token: string;
      fetch: (input: string, init?: RequestInit) => Promise<Response>;
    }) => SyncClient;
  };

  return new BroodsSyncClient({
    baseUrl: "https://convex.test",
    token: SECRET,
    fetch: async (input, init): Promise<Response> => {
      if (init?.method === "PUT") {
        wire.puts.push((init.body as string).length);
        if (wire.puts.length === wire.dropAtPut) {
          throw new Error("socket hang up");
        }
      } else {
        wire.reads = (wire.reads ?? 0) + 1;
      }

      return await tt.fetch(new URL(input).pathname, init);
    },
  });
}

// The manifest as the CLI sends it once the stage holds the bundle.
function held(manifest: Manifest, allowedTools = ["find"]): Manifest {
  return {
    ...manifest,
    resources: manifest.resources.map((resource) => ({
      ...resource,
      config: { sha256: resource.config.sha256, allowedTools: allowedTools },
    })),
  };
}

async function mcpManifest(version: string): Promise<Manifest> {
  const bundle = `export default "${version}";//${"x".repeat(BUNDLE_BYTES)}`;

  return {
    version: 1,
    project: PROJECT,
    stage: "development",
    resources: [
      {
        kind: "mcp",
        name: "search",
        config: {
          bundle: bundle,
          sha256: await sha256Hex(bundle),
          allowedTools: ["find"],
        },
      },
    ],
  };
}

async function put(tt: T, manifest: Manifest): Promise<Response> {
  return await tt.fetch(
    `/v1/account/projects/${PROJECT}/stages/${manifest.stage}/manifest`,
    {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${SECRET}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ manifest: manifest, prune: true }),
    },
  );
}

async function read(tt: T): Promise<Remote> {
  const response = await tt.fetch(
    `/v1/account/projects/${PROJECT}/stages/development/manifest`,
    { headers: { Authorization: `Bearer ${SECRET}` } },
  );

  return (await response.json()) as Remote;
}

async function seedAccount(tt: T): Promise<void> {
  const secretHash = await sha256Hex(SECRET);
  await tt.run(async (ctx): Promise<void> => {
    const now = Date.now();
    const orgId = await ctx.db.insert("orgs", {
      name: "mcp-org",
      slug: "mcp-org",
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
      username: "mcp-dev",
      secretHash: secretHash,
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
  });
}

async function servers(tt: T): Promise<Array<Doc<"mcp">>> {
  return await tt.run(async (ctx) => await ctx.db.query("mcp").collect());
}

// Everything a sync of an MCP server writes.
async function state(tt: T): Promise<unknown> {
  return await tt.run(async (ctx) => [
    await ctx.db.query("mcp").collect(),
    await ctx.db.query("projects").collect(),
    await ctx.db.query("stages").collect(),
    await ctx.db.query("stageSyncs").collect(),
    await ctx.db.query("stageDeploys").collect(),
    await ctx.db.system.query("_storage").collect(),
    written.length,
  ]);
}
