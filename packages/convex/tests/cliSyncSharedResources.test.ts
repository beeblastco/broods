/// <reference types="vite/client" />

import { createHash } from "node:crypto";
import cronsComponent from "@convex-dev/crons/test";
import { convexTest, type TestConvex } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Id } from "../_generated/dataModel";
import { sha256Hex } from "../model/accountSecrets";
import { sealApplyTicket } from "../model/applyTicket";
import schema from "../schema";

// The skills and hook bundle buckets, in memory: key -> body.
const { bucket, lists, failWrites } = vi.hoisted(() => ({
  bucket: new Map<string, string>(),
  lists: { count: 0 },
  failWrites: { matching: undefined as string | undefined },
}));

vi.mock("../model/s3", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../model/s3")>()),
  deleteS3Object: async (_bucket: string, key: string): Promise<void> => {
    bucket.delete(key);
  },
  deleteS3Prefix: async (_bucket: string, prefix: string): Promise<number> => {
    const keys = [...bucket.keys()].filter((key) => key.startsWith(prefix));
    for (const key of keys) bucket.delete(key);

    return keys.length;
  },
  listS3Prefix: async (
    _bucket: string,
    prefix: string,
  ): Promise<Array<{ key: string; etag: string }>> => {
    lists.count += 1;

    return [...bucket]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, body]) => ({
        key: key,
        etag: createHash("md5").update(body).digest("hex"),
      }));
  },
  writeS3Object: async (
    _bucket: string,
    key: string,
    body: string | Uint8Array,
  ): Promise<number> => {
    if (failWrites.matching && key.includes(failWrites.matching))
      throw new Error("S3 write failed");
    bucket.set(
      key,
      typeof body === "string" ? body : new TextDecoder().decode(body),
    );

    return 0;
  },
}));

const modules = import.meta.glob("../**/*.ts");

const ACCOUNT_KEY = "bask_secret_shared_resources";
const PROJECT = "shared-resources";
const PROJECT_KEY = "bpdk_development_only";
const TICKET_SECRET = "stage-ticket-secret";

type T = TestConvex<typeof schema>;

interface Resource {
  kind: "hook" | "skill";
  name: string;
  config: unknown;
}

const t = (): T => {
  const tt = convexTest(schema, modules);
  cronsComponent.register(tt);

  return tt;
};

beforeEach((): void => {
  vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
  vi.stubEnv("SKILLS_BUCKET_NAME", "skills");
  vi.stubEnv("STAGE_TICKET_SECRET", TICKET_SECRET);
  vi.stubEnv("TOOL_BUNDLES_BUCKET_NAME", "bundles");
});

afterEach((): void => {
  vi.unstubAllEnvs();
  bucket.clear();
  lists.count = 0;
  failWrites.matching = undefined;
});

describe.each(["project key", "apply ticket"])("a deploy with a %s", (kind) => {
  test.each([
    ["hook", hook("notify", "v2")],
    ["skill", skill("docs", "v2")],
  ])(
    "leaves a %s made outside the stage's deploys unchanged",
    async (_kind, resource): Promise<void> => {
      const tt = t();
      const token = await seed(tt, kind);
      await createOnAccount(tt, "v1");
      const before = await contents(tt);
      expect(before).toEqual({ hook: "v1", skill: "v1" });

      const response = await deploy(tt, [resource], token);

      expect(await contents(tt)).toEqual(before);
      expect(response.status).toBe(409);
      expect(await response.text()).toContain(
        `${resource.kind}:${resource.name} already exists in this account`,
      );
      expect(await recorded(tt)).toEqual([]);
    },
  );

  test("creates a hook and a skill, then updates both", async (): Promise<void> => {
    const tt = t();
    const token = await seed(tt, kind);
    const resources = (version: string): Resource[] => [
      hook("notify", version),
      skill("docs", version),
    ];

    expect((await deploy(tt, resources("v1"), token)).status).toBe(200);
    lists.count = 0;
    expect((await deploy(tt, resources("v2"), token)).status).toBe(200);

    expect(await contents(tt)).toEqual({ hook: "v2", skill: "v2" });
    // The write's own comparison; a skill the stage deployed needs no second look.
    expect(lists.count).toBe(1);
  });
});

test("an account key deploy hands a hook and a skill to the stage's project key", async (): Promise<void> => {
  const tt = t();
  const token = await seed(tt, "project key");
  await createOnAccount(tt, "v1");
  const resources = (version: string): Resource[] => [
    hook("notify", version),
    skill("docs", version),
  ];

  expect((await deploy(tt, resources("v2"), ACCOUNT_KEY)).status).toBe(200);
  expect((await deploy(tt, resources("v3"), token)).status).toBe(200);
  expect(await contents(tt)).toEqual({ hook: "v3", skill: "v3" });
});

test("a hook another stage deployed stays that stage's", async (): Promise<void> => {
  const tt = t();
  const token = await seed(tt, "project key");
  expect(
    (await deploy(tt, [hook("notify", "v1")], ACCOUNT_KEY, "production"))
      .status,
  ).toBe(200);

  const response = await deploy(tt, [hook("notify", "v2")], token);

  expect(response.status).toBe(409);
  expect(await response.text()).toContain("managed by another stage");
  expect((await contents(tt)).hook).toBe("v1");
});

test("a hook made again on the account is not the one the stage deployed", async (): Promise<void> => {
  const tt = t();
  const token = await seed(tt, "project key");
  expect((await deploy(tt, [hook("notify", "v1")], token)).status).toBe(200);
  await deleteHooks(tt);
  expect((await deploy(tt, [hook("notify", "v2")], token)).status).toBe(200);
  await deleteHooks(tt);
  await createOnAccount(tt, "v3");

  expect((await deploy(tt, [hook("notify", "v4")], token)).status).toBe(409);
  expect((await contents(tt)).hook).toBe("v3");
});

test("a deploy that failed after its first writes can be sent again", async (): Promise<void> => {
  const tt = t();
  const token = await seed(tt, "project key");
  const resources = [
    skill("docs", "v1"),
    hook("notify", "v1"),
    hook("second", "v2"),
  ];
  failWrites.matching = await sha256Hex(bundle("v2"));

  expect((await deploy(tt, resources, token)).status).toBe(500);
  expect(await contents(tt)).toEqual({ hook: "v1", skill: "v1" });
  failWrites.matching = undefined;
  expect((await deploy(tt, resources, token)).status).toBe(200);
  expect(await recorded(tt)).toEqual([
    "hook:notify",
    "hook:second",
    "skill:docs",
  ]);
});

function bundle(version: string): string {
  return `export default {}; // ${version}`;
}

/** Version of the active `notify` hook and of the stored `docs` skill. */
async function contents(
  tt: T,
): Promise<{ hook: string | undefined; skill: string | undefined }> {
  const row = await tt.run(async (ctx) =>
    (await ctx.db.query("accountHooks").collect()).find(
      (hookRow) => hookRow.name === "notify" && hookRow.status === "active",
    ),
  );
  const stored = [...bucket].find(([key]) => key.endsWith("/docs/SKILL.md"));

  return {
    hook: bucket.get(row?.bundleStorageKey ?? "")?.split("// ")[1],
    skill: /Docs (v\d)/.exec(stored?.[1] ?? "")?.[1],
  };
}

// The account API, which records no stage for what it creates.
async function createOnAccount(tt: T, version: string): Promise<void> {
  const created = await Promise.all([
    post(tt, "/v1/hooks", {
      name: "notify",
      events: ["agent.finished"],
      bundle: bundle(version),
    }),
    post(tt, "/v1/skills", {
      source: "json",
      name: "docs",
      description: `Docs ${version}.`,
      content: "Read them.",
    }),
  ]);
  expect(created.map((response) => response.status)).toEqual([201, 201]);
}

async function deleteHooks(tt: T): Promise<void> {
  await tt.run(async (ctx): Promise<void> => {
    for (const row of await ctx.db.query("accountHooks").collect())
      await ctx.db.patch(row._id, { status: "deleted" });
  });
}

async function deploy(
  tt: T,
  resources: Resource[],
  token: string,
  stage = "development",
): Promise<Response> {
  return await tt.fetch(
    `/v1/account/projects/${PROJECT}/stages/${stage}/manifest`,
    {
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
      }),
    },
  );
}

function hook(name: string, version: string): Resource {
  return {
    kind: "hook",
    name: name,
    config: { events: ["agent.finished"], bundle: bundle(version) },
  };
}

async function post(tt: T, path: string, body: unknown): Promise<Response> {
  return await tt.fetch(path, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${ACCOUNT_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

async function recorded(tt: T): Promise<string[]> {
  return await tt.run(async (ctx) =>
    (await ctx.db.query("cliExternalResources").collect())
      .map((row) => `${row.kind}:${row.name}`)
      .sort(),
  );
}

/** An account with one development stage; returns a credential that deploys only that stage. */
async function seed(tt: T, credential: string): Promise<string> {
  const [secretHash, keyHash] = await Promise.all([
    sha256Hex(ACCOUNT_KEY),
    sha256Hex(PROJECT_KEY),
  ]);
  const ids = await tt.run(
    async (
      ctx,
    ): Promise<{
      accountId: Id<"accounts">;
      projectId: Id<"projects">;
      stageId: Id<"stages">;
    }> => {
      const now = Date.now();
      const orgId = await ctx.db.insert("orgs", {
        name: "shared-org",
        slug: "shared-org",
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
      const accountId = await ctx.db.insert("accounts", {
        orgId: orgId,
        username: "shared-dev",
        secretHash: secretHash,
        status: "active",
        createdAt: now,
        updatedAt: now,
      });
      const projectId = await ctx.db.insert("projects", {
        authId: "auth_owner",
        orgId: orgId,
        name: PROJECT,
        slug: PROJECT,
        updatedAt: now,
      });
      const stageId = await ctx.db.insert("stages", {
        authId: "auth_owner",
        projectId: projectId,
        name: "Development",
        kind: "development",
        isDefault: true,
        updatedAt: now,
      });
      await ctx.db.insert("deployKeys", {
        accountId: accountId,
        projectId: projectId,
        stageId: stageId,
        name: "ci",
        keyHash: keyHash,
        keyHint: "hint",
        status: "active",
        createdAt: now,
        updatedAt: now,
      });

      return { accountId: accountId, projectId: projectId, stageId: stageId };
    },
  );

  return credential === "project key"
    ? PROJECT_KEY
    : await sealApplyTicket({ ...ids, authId: "auth_owner" }, TICKET_SECRET);
}

function skill(name: string, version: string): Resource {
  const body = `---\nname: ${name}\ndescription: Docs ${version}.\n---\n`;

  return {
    kind: "skill",
    name: name,
    config: {
      source: "files",
      path: `skills/${name}`,
      files: [
        {
          path: "SKILL.md",
          contentBase64: Buffer.from(body).toString("base64"),
          contentType: "text/markdown",
        },
      ],
    },
  };
}
