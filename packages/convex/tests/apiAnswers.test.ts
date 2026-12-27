/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { fakeFileSystemServer } from "../../../apps/core/tests/helpers/fake-file-system";
import type { Id } from "../_generated/dataModel";
import { sha256Hex } from "../model/accountSecrets";
import schema from "../schema";
import {
  RETIRED_MOUNT_OPTIONS,
  saveRetiredMountOptions,
  storedConfig,
} from "./retiredMountOptions.fixture";

const modules = import.meta.glob("../**/*.ts");

const ACCOUNT_SECRET = "bask_test-owner-secret";

const answersTest = () => convexTest(schema, modules);

type T = ReturnType<typeof answersTest>;

interface Answer {
  status: number;
  allow: string | null;
  body: Record<string, unknown>;
}

beforeEach(() => {
  vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
  // An empty file server: every workspace path is missing.
  const fileSystem = fakeFileSystemServer();
  vi.stubEnv("FILE_SYSTEM_URL", "http://file-system.test");
  vi.stubEnv(
    "FILE_SYSTEM_ADMIN_SECRET",
    "admin-secret-0123456789abcdef0123456789",
  );
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
    fileSystem.handle(new Request(url, init)),
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("PATCH with a null description", () => {
  test.each([
    ["/v1/agents", "agentId"],
    ["/v1/sandboxes", "sandboxId"],
    ["/v1/workspaces", "workspaceId"],
  ])("clears it on %s and leaves it alone when absent", async (path, idKey) => {
    const t = answersTest();
    await seedAccount(t);
    const created = await send(t, "POST", path, {
      name: "notes",
      description: "Old text",
    });
    const item = `${path}/${String(created.body[idKey])}`;

    const renamed = await send(t, "PATCH", item, { name: "renamed" });
    expect(renamed.body).toMatchObject({
      name: "renamed",
      description: "Old text",
    });

    const cleared = await send(t, "PATCH", item, { description: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body).not.toHaveProperty("description");
    expect((await send(t, "GET", item)).body).not.toHaveProperty("description");
  });
});

test("a sandbox saved with the retired mount options can be sent back as it was read", async () => {
  const t = answersTest();
  await seedAccount(t);
  const created = await send(t, "POST", "/v1/sandboxes", {
    name: "box",
    config: { provider: "daytona" },
  });
  const sandboxId = created.body.sandboxId as Id<"sandboxConfigs">;
  const path = `/v1/sandboxes/${sandboxId}`;
  const saved = await saveRetiredMountOptions(t, sandboxId);

  const read = (await send(t, "GET", path)).body.config as object;
  expect(read).toMatchObject({ options: { region: "eu" } });
  expect(await storedConfig(t, sandboxId)).toEqual(saved);
  const listed = await send(t, "GET", "/v1/sandboxes");
  expect(listed.body.sandboxes).toMatchObject([{ config: read }]);

  const edited = await send(t, "PATCH", path, {
    config: { ...read, timeout: 60 },
  });
  expect(edited.status).toBe(200);
  expect(edited.body.config).toEqual({ ...read, timeout: 60 });
  const named = await send(t, "PATCH", path, {
    config: { options: RETIRED_MOUNT_OPTIONS },
  });
  expect(named.status).toBe(400);
});

test("a missing workspace file answers 404 on read and rename", async () => {
  const t = answersTest();
  await seedAccount(t);
  const created = await send(t, "POST", "/v1/workspaces", { name: "notes" });
  const files = `/v1/workspaces/${String(created.body.workspaceId)}/files`;

  const read = await send(t, "GET", `${files}?path=gone.txt`);
  expect(read.status).toBe(404);
  expect(read.body).toMatchObject({ error: { code: "not_found" } });

  const renamed = await send(t, "PATCH", files, {
    path: "gone.txt",
    newPath: "kept.txt",
  });
  expect(renamed.status).toBe(404);
  expect((await send(t, "GET", `${files}?path=../x`)).status).toBe(400);
});

test.each([
  ["PUT", "/v1/account/github", "GET"],
  ["GET", "/v1/account/github/link", "POST, DELETE"],
  ["GET", "/v1/account/stage-session", "POST"],
  ["DELETE", "/v1/agents", "GET, POST"],
  ["POST", "/v1/audit", "GET"],
  ["POST", "/v1/audit/sink", "GET, PUT, DELETE"],
  ["PUT", "/v1/roles/role_1", "GET, PATCH, DELETE"],
  ["PUT", "/v1/crons/cron_1/runs", "GET, POST"],
  ["PATCH", "/v1/account/projects/p/stages/s/manifest", "GET, PUT"],
])("%s %s answers 405 with Allow: %s", async (method, path, allow) => {
  const t = answersTest();
  await seedAccount(t);

  const answer = await send(t, method, path);

  expect(answer.status).toBe(405);
  expect(answer.allow).toBe(allow);
  expect(answer.body).toMatchObject({ error: { code: "method_not_allowed" } });
});

test("a path nothing serves is still a 404", async () => {
  const t = answersTest();
  await seedAccount(t);

  expect((await t.fetch("/v1/nothing", { method: "PUT" })).status).toBe(404);
  expect((await send(t, "PUT", "/v1/agents/a/nothing")).status).toBe(404);
});

async function send(
  t: T,
  method: string,
  path: string,
  body?: Record<string, unknown>,
): Promise<Answer> {
  const response = await t.fetch(path, {
    method: method,
    headers: { Authorization: `Bearer ${ACCOUNT_SECRET}` },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();

  return {
    status: response.status,
    allow: response.headers.get("Allow"),
    body: text.startsWith("{") ? JSON.parse(text) : {},
  };
}

async function seedAccount(t: T): Promise<void> {
  await t.run(async (ctx): Promise<void> => {
    const orgId = await ctx.db.insert("orgs", {
      name: "beeblast",
      slug: "beeblast",
      ownerAuthId: "auth_owner",
      plan: "free",
      createdAt: Date.now(),
    });
    await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "beeblast",
      secretHash: await sha256Hex(ACCOUNT_SECRET),
      status: "active",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
  });
}
