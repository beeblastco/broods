/// <reference types="vite/client" />

import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  fakeByeolServer,
  type FakeByeolServer,
} from "../../../apps/core/tests/helpers/fake-byeol";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { sha256Hex } from "../model/accountSecrets";
import { byeolDiskId } from "../model/byeol";
import type { PolicyDocument } from "../model/policyRules";
import { workspaceNamespace } from "../model/workspaceRules";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");
const SECRET = "bask_workspace-disks";
const FOLDER = `agent/fs-${"a".repeat(40)}`;

type T = ReturnType<typeof convexTest>;

interface Seeded {
  accountId: Id<"accounts">;
  projectId: Id<"projects">;
  stageId: Id<"stages">;
  otherStageId: Id<"stages">;
  workspaceId: Id<"workspaceConfigs">;
  disk: string;
}

let byeol: FakeByeolServer;

beforeEach(() => {
  byeol = fakeByeolServer();
  vi.stubEnv("BYEOL_URL", "http://byeol.test");
  vi.stubEnv("BYEOL_ADMIN_SECRET", "admin-secret-0123456789abcdef0123456789");
  vi.stubEnv("ACCOUNT_CONFIG_ENCRYPTION_SECRET", "test-config-secret");
  vi.stubEnv("SERVICE_AUTH_SECRET", "test-service-secret");
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
    byeol.handle(new Request(url, init)),
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("a fork stays in its source's project and stage, holds the checkpoint's files and the plan's limits", async () => {
  vi.stubEnv("BROODS_MANAGED_SERVICE", "true");
  const t = convexTest(schema, modules);
  const seeded = await seed(t);
  const { status, body } = await call(t, "POST", fork(seeded), {
    name: "docs-try",
  });
  const forkId = (body as { workspace: { workspaceId: string } }).workspace
    .workspaceId;
  const row = await t.run((ctx) =>
    ctx.db.get(forkId as Id<"workspaceConfigs">),
  );

  expect(status).toBe(201);
  // `api`, or the next canvas save would delete a workspace no node shows.
  expect(row).toMatchObject({
    projectId: seeded.projectId,
    stageId: seeded.stageId,
    managedBy: "api",
  });
  const disk = await workspaceNamespace(seeded.accountId, forkId);
  expect([...byeol.disks.get(disk)!.keys()]).toEqual(["kept.txt"]);
  expect(byeol.settings.get(disk)?.limits).toEqual({ bytes: 10_000_000_000 });

  // The CLI finds a stage's workspace by its name.
  const taken = await call(t, "POST", fork(seeded), { name: "docs-try" });
  expect(taken.status).toBe(409);
});

test("self-hosted, the operator's setting caps a disk and no plan does", async () => {
  vi.stubEnv("WORKSPACE_MAX_BYTES", "50000000000");
  const t = convexTest(schema, modules);
  const seeded = await seed(t);
  const { body } = await call(t, "POST", fork(seeded), { name: "docs-own" });
  const forkId = (body as { workspace: { workspaceId: string } }).workspace
    .workspaceId;
  const disk = await workspaceNamespace(seeded.accountId, forkId);

  expect(byeol.settings.get(disk)?.limits).toEqual({ bytes: 50_000_000_000 });
});

test("forking needs the right to create a workspace in the source's stage", async () => {
  const t = convexTest(schema, modules);
  const seeded = await seed(t);
  const write = {
    effect: "allow" as const,
    actions: ["workspaces:read", "workspaces:write"],
  };
  const forkAs = async (
    rules: Record<string, unknown>[],
    stageId?: Id<"stages">,
  ): Promise<number> => {
    const bearer = await roleSession(
      t,
      seeded,
      {
        version: 1,
        rules: rules.map((rule, index) => ({ id: `r${index}`, ...rule })),
      } as PolicyDocument,
      stageId,
    );
    const name = crypto.randomUUID();

    return (await call(t, "POST", fork(seeded), { name: name }, bearer)).status;
  };

  expect(await forkAs([write])).toBe(201);
  expect(await forkAs([write], seeded.stageId)).toBe(201);
  expect(await forkAs([write], seeded.otherStageId)).toBe(403);
  // May write this one workspace, so it may not make another: as on POST /v1/workspaces.
  expect(
    await forkAs([
      { ...write, resources: { resourceIds: [seeded.workspaceId] } },
    ]),
  ).toBe(403);
  // The fork holds the source's files, so a source it may not read is not copied out.
  expect(
    await forkAs([
      write,
      {
        effect: "deny",
        actions: ["workspaces:read"],
        resources: { resourceIds: [seeded.workspaceId] },
      },
    ]),
  ).toBe(403);
});

test("a download link needs read and write, an upload link only write", async () => {
  const t = convexTest(schema, modules);
  const seeded = await seed(t);
  const linkAs = async (
    link: string,
    actions: PolicyDocument["rules"][number]["actions"],
  ): Promise<number> => {
    const bearer = await roleSession(
      t,
      seeded,
      {
        version: 1,
        rules: [{ id: "r", effect: "allow", actions: actions }],
      },
      undefined,
    );
    const path = `/v1/workspaces/${seeded.workspaceId}/${link}`;

    return (await call(t, "POST", path, { path: "kept.txt" }, bearer)).status;
  };

  expect(await linkAs("download-links", ["workspaces:write"])).toBe(403);
  expect(await linkAs("download-links", ["workspaces:read"])).toBe(403);
  expect(
    await linkAs("download-links", ["workspaces:read", "workspaces:write"]),
  ).toBe(200);
  expect(await linkAs("upload-links", ["workspaces:write"])).toBe(200);
});

test("an isolated folder's checkpoints are listed, compared and restored with folder", async () => {
  const t = convexTest(schema, modules);
  const seeded = await seed(t);
  const id = await byeolDiskId(`${seeded.disk}/${FOLDER}`);
  const files = new Map([["mine.txt", bytes("old")]]);
  byeol.disks.set(id, files);
  const base = `/v1/workspaces/${seeded.workspaceId}/checkpoints`;
  const at = `folder=${encodeURIComponent(FOLDER)}`;

  expect(
    (await call(t, "POST", `${base}?${at}`, { name: "mine-1" })).status,
  ).toBe(201);
  files.set("moved.txt", files.get("mine.txt")!);
  files.delete("mine.txt");
  const changes = await call(t, "GET", `${base}/mine-1/changes?${at}`);
  const shared = await call(t, "GET", base);
  const restored = await call(t, "POST", `${base}/mine-1/restore?${at}`);
  const wrong = await call(t, "GET", `${base}?folder=agent`);
  const forked = await call(t, "POST", `${base}/mine-1/fork?${at}`, {});

  expect(changes.body).toEqual({
    changes: [
      { path: "moved.txt", change: "renamed", from: "mine.txt", kind: "file" },
    ],
    truncated: false,
  });
  expect(
    (shared.body as { checkpoints: { name: string }[] }).checkpoints.map(
      (entry) => entry.name,
    ),
  ).toEqual(["v1"]);
  expect(restored.status).toBe(200);
  expect([...byeol.disks.get(id)!.keys()]).toEqual(["mine.txt"]);
  expect(byeol.disks.get(seeded.disk)!.has("kept.txt")).toBe(true);
  expect([wrong.status, forked.status]).toEqual([400, 400]);

  // An invented folder makes no disk, and an automatic name would be pruned.
  const invented = `folder=agent%2Ffs-${"d".repeat(40)}`;
  const held = byeol.disks.size;
  expect((await call(t, "GET", `${base}?${invented}`)).status).toBe(404);
  expect(
    (await call(t, "POST", `${base}?${invented}`, { name: "x" })).status,
  ).toBe(404);
  expect(byeol.disks.size).toBe(held);
  const reserved = await call(t, "POST", base, { name: "turn-1" });
  expect(reserved.status).toBe(400);
});

test("a delete hides the workspace before its disks go, and later passes take a disk made meanwhile", async () => {
  vi.useFakeTimers();
  try {
    const t = convexTest(schema, modules);
    const seeded = await seed(t);
    const path = `/v1/workspaces/${seeded.workspaceId}`;
    const late = await byeolDiskId(`${seeded.disk}/${FOLDER}`);
    const seenDuring: unknown[] = [];
    // The API's lookup, and the one core admits a run with.
    byeol.before = async (method, url): Promise<undefined> => {
      if (method === "DELETE" && url === `/v1/disks/${seeded.disk}`)
        seenDuring.push(
          (await call(t, "GET", path)).status,
          await t.query(internal.runtimeLookups.workspaceConfigById, {
            accountId: seeded.accountId,
            workspaceId: seeded.workspaceId,
          }),
        );
    };

    expect((await call(t, "DELETE", path)).status).toBe(200);
    // An operation admitted before the delete makes its isolated disk only now.
    byeol.disks.set(late, new Map());
    await t.finishAllScheduledFunctions(() =>
      vi.advanceTimersByTime(2 * 60 * 60 * 1000),
    );

    expect(seenDuring).toEqual([404, null]);
    expect(byeol.disks.size).toBe(0);
    expect([...byeol.trash.keys()].sort()).toEqual([seeded.disk, late].sort());
  } finally {
    vi.useRealTimers();
  }
});

test("a delete whose disks do not go puts the workspace back, and a restored one is left alone", async () => {
  vi.useFakeTimers();
  try {
    const t = convexTest(schema, modules);
    const seeded = await seed(t);
    const path = `/v1/workspaces/${seeded.workspaceId}`;
    for (const query of ["", "?purge=1"]) {
      byeol.before = (method): Response | undefined =>
        method === "DELETE" ? new Response(null, { status: 500 }) : undefined;
      expect((await call(t, "DELETE", path + query)).status).toBe(500);
      byeol.before = undefined;
      expect((await call(t, "GET", path)).status).toBe(200);
    }

    vi.advanceTimersByTime(1);
    await call(t, "DELETE", path);
    expect((await call(t, "POST", `${path}/undelete`)).status).toBe(200);
    vi.advanceTimersByTime(1);
    await call(t, "DELETE", path);
    // The failed purge's passes must not purge what this plain delete put in the trash.
    vi.advanceTimersByTime(60_000);
    await t.finishInProgressScheduledFunctions();
    expect(byeol.trash.has(seeded.disk)).toBe(true);
    expect((await call(t, "POST", `${path}/undelete`)).status).toBe(200);
    vi.advanceTimersByTime(120_000);
    await t.finishInProgressScheduledFunctions();
    expect(byeol.disks.has(seeded.disk)).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

test("a restore brings back nothing and says how many disks are missing, also after a retried delete", async () => {
  const t = convexTest(schema, modules);
  const seeded = await seed(t);
  const path = `/v1/workspaces/${seeded.workspaceId}`;
  const isolated = await byeolDiskId(`${seeded.disk}/${FOLDER}`);
  byeol.disks.set(isolated, new Map());
  // The first try trashes one disk, fails on the other and cannot bring the first back.
  byeol.before = (method, url): Response | undefined =>
    (method === "DELETE" && url.includes(isolated)) || url.endsWith("/undelete")
      ? new Response(null, { status: 500 })
      : undefined;
  expect((await call(t, "DELETE", path)).status).toBe(500);
  expect(byeol.trash.size).toBe(1);
  byeol.before = undefined;
  expect((await call(t, "DELETE", path)).status).toBe(200);
  byeol.trash.delete(isolated);

  const partial = await call(t, "POST", `${path}/undelete`);

  expect(partial.status).toBe(409);
  expect(JSON.stringify(partial.body)).toContain(
    "1 of the workspace's 2 disks are gone from the trash",
  );
  expect(byeol.trash.has(seeded.disk)).toBe(true);
  expect(byeol.disks.size).toBe(0);
});

test("a workspace with forks is not purged and names them, a failed fork leaves no disk", async () => {
  vi.useFakeTimers();
  try {
    const t = convexTest(schema, modules);
    const seeded = await seed(t);
    const purge = (id: string) =>
      call(t, "DELETE", `/v1/workspaces/${id}?purge=1`);
    const forked = await call(t, "POST", fork(seeded), { name: "child" });
    const childId = (forked.body as { workspace: { workspaceId: string } })
      .workspace.workspaceId;
    byeol.requests.length = 0;

    const refused = await purge(seeded.workspaceId);
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toContain("child");
    expect(byeol.requests).toEqual([]);
    expect((await purge(childId)).status).toBe(200);

    const held = byeol.disks.size;
    byeol.before = (method, url): Response | undefined =>
      method === "PUT" && !url.includes(seeded.disk)
        ? new Response(null, { status: 500 })
        : undefined;
    expect((await call(t, "POST", fork(seeded), {})).status).toBe(500);
    vi.advanceTimersByTime(0);
    await t.finishInProgressScheduledFunctions();
    expect(byeol.disks.size).toBe(held);
    expect((await purge(seeded.workspaceId)).status).toBe(200);
  } finally {
    vi.useRealTimers();
  }
});

test("a disabled account's download links stop answering", async () => {
  const t = convexTest(schema, modules);
  const seeded = await seed(t);
  const link = await call(
    t,
    "POST",
    `/v1/workspaces/${seeded.workspaceId}/download-links`,
    { path: "kept.txt" },
  );
  const { downloadPath } = link.body as { downloadPath: string };
  expect((await t.fetch(downloadPath, { method: "HEAD" })).status).toBe(200);

  await t.run((ctx) =>
    ctx.db.patch(seeded.accountId, { status: "disabled" as const }),
  );

  expect((await t.fetch(downloadPath, { method: "HEAD" })).status).toBe(404);
});

test("a workspace reads without its status while Byeol does not answer", async () => {
  const t = convexTest(schema, modules);
  const seeded = await seed(t);
  byeol.before = (): Response => new Response("down", { status: 502 });

  const { status, body } = await call(
    t,
    "GET",
    `/v1/workspaces/${seeded.workspaceId}`,
  );

  expect(status).toBe(200);
  expect(body).toMatchObject({ name: "docs" });
  expect(body).not.toHaveProperty("status");
});

test("a restore fails, and leaves the workspace in the trash, once its disks are gone from Byeol's", async () => {
  const t = convexTest(schema, modules);
  const seeded = await seed(t);
  const path = `/v1/workspaces/${seeded.workspaceId}`;
  await call(t, "DELETE", path);
  const held = byeol.trash.get(seeded.disk)!;
  byeol.trash.clear();

  const gone = await call(t, "POST", `${path}/undelete`);
  expect(gone.status).toBe(409);
  expect(JSON.stringify(gone.body)).toContain("gone from the trash");
  expect((await call(t, "GET", path)).status).toBe(404);

  // Still in the trash, so it restores once its disk is back.
  byeol.trash.set(seeded.disk, held);
  expect((await call(t, "POST", `${path}/undelete`)).status).toBe(200);
  expect(byeol.disks.has(seeded.disk)).toBe(true);
});

test("a restore outside a stage looks for its name in its own account alone", async () => {
  const t = convexTest(schema, modules);
  const seeded = await seed(t);
  const make = async (accountId: Id<"accounts">) =>
    await t.mutation(internal.workspace.configs.create, {
      accountId: accountId,
      name: "notes",
      config: {},
    });
  const others = await t.run(async (ctx) => {
    const { _id, _creationTime, ...account } = (await ctx.db.get(
      seeded.accountId,
    ))!;

    return await ctx.db.insert("accounts", { ...account, username: "other" });
  });
  await make(others);
  const deleted = {
    accountId: seeded.accountId,
    workspaceId: await make(seeded.accountId),
  };
  await t.mutation(internal.workspace.configs.trash, deleted);
  const taken = await make(seeded.accountId);

  await expect(
    t.mutation(internal.workspace.configs.untrash, deleted),
  ).rejects.toThrow("A workspace named notes exists");
  await t.mutation(internal.workspace.configs.remove, {
    accountId: seeded.accountId,
    workspaceId: taken,
  });
  await t.mutation(internal.workspace.configs.untrash, deleted);
});

test("a purge during the cutover says the files' old objects stay", async () => {
  const t = convexTest(schema, modules);
  const seeded = await seed(t);
  vi.stubEnv("LEGACY_WORKSPACE_BUCKET", "platform-files");

  const { body } = await call(
    t,
    "DELETE",
    `/v1/workspaces/${seeded.workspaceId}?purge=1`,
  );

  expect(body).toEqual({ deleted: true, oldFilesKept: true });
  expect(byeol.disks.has(seeded.disk)).toBe(false);
  expect(byeol.trash.size).toBe(0);
});

test("one disk the import cannot make does not stop the others, and is reported", async () => {
  const t = convexTest(schema, modules);
  const seeded = await seed(t);
  const other = await t.mutation(internal.workspace.configs.create, {
    accountId: seeded.accountId,
    name: "other",
    config: {},
  });
  vi.stubEnv("LEGACY_WORKSPACE_BUCKET", "platform-files");
  vi.stubEnv("LEGACY_WORKSPACE_BUCKET_ACCESS_KEY_ID", "key");
  vi.stubEnv("LEGACY_WORKSPACE_BUCKET_SECRET_ACCESS_KEY", "secret");
  const trashed = await t.mutation(internal.workspace.configs.create, {
    accountId: seeded.accountId,
    name: "trashed",
    config: {},
  });
  await t.mutation(internal.workspace.configs.trash, {
    accountId: seeded.accountId,
    workspaceId: trashed,
  });
  byeol.before = (method, path): Response | undefined =>
    method === "PUT" && path.startsWith(`/v1/disks/${seeded.disk}?`)
      ? Response.json({ error: "cannot list" }, { status: 500 })
      : undefined;

  const run = await t.action(internal.workspace.legacyImport.start, {});

  expect(run.done).toBe(1);
  expect(run.failed).toEqual([
    {
      name: seeded.workspaceId,
      reason: expect.stringContaining("cannot list"),
    },
  ]);
  expect(
    byeol.disks.has(await workspaceNamespace(seeded.accountId, other)),
  ).toBe(true);
  expect(
    byeol.disks.has(await workspaceNamespace(seeded.accountId, trashed)),
  ).toBe(false);
});

function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

async function call(
  t: T,
  method: string,
  path: string,
  body?: unknown,
  bearer: string = SECRET,
): Promise<{ status: number; body: unknown }> {
  const response = await t.fetch(path, {
    method: method,
    headers: {
      Authorization: `Bearer ${bearer}`,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  return { status: response.status, body: await response.json() };
}

function fork(seeded: Seeded): string {
  return `/v1/workspaces/${seeded.workspaceId}/checkpoints/v1/fork`;
}

async function roleSession(
  t: T,
  seeded: Seeded,
  policy: PolicyDocument,
  stageId: Id<"stages"> | undefined,
): Promise<string> {
  const { roleId } = await t.mutation(internal.account.roles.createInternal, {
    accountId: seeded.accountId,
    name: crypto.randomUUID(),
    policy: policy,
    ...(stageId ? { projectId: seeded.projectId, stageId: stageId } : {}),
  });
  const { body } = await call(t, "POST", "/v1/account/assume-role", {
    roleId: roleId,
  });

  return (body as { token: string }).token;
}

// One workspace in a stage, with checkpoint `v1` of the one file it holds.
async function seed(t: T): Promise<Seeded> {
  const ids = await t.run(async (ctx) => {
    const now = Date.now();
    const orgId = await ctx.db.insert("orgs", {
      name: "disks",
      slug: "disks",
      ownerAuthId: "auth_owner",
      plan: "free",
      createdAt: now,
    });
    const accountId = await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "disks",
      secretHash: await sha256Hex(SECRET),
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    const projectId = await ctx.db.insert("projects", {
      authId: "auth_owner",
      orgId: orgId,
      name: "app",
      slug: "app",
      updatedAt: now,
    });
    const stage = (name: string, kind: "development" | "production") =>
      ctx.db.insert("stages", {
        authId: "auth_owner",
        projectId: projectId,
        name: name,
        kind: kind,
        isDefault: kind === "development",
        updatedAt: now,
      });

    return {
      accountId: accountId,
      projectId: projectId,
      stageId: await stage("Development", "development"),
      otherStageId: await stage("Production", "production"),
    };
  });
  const workspaceId = await t.mutation(internal.workspace.configs.create, {
    accountId: ids.accountId,
    name: "docs",
    config: {},
    projectId: ids.projectId,
    stageId: ids.stageId,
  });
  const disk = await workspaceNamespace(ids.accountId, workspaceId);
  const kept = new Map([["kept.txt", bytes("kept")]]);
  byeol.disks.set(disk, kept);
  byeol.settings.set(disk, {
    snapshots: new Map([["v1", new Map(kept)]]),
    revokedSubs: [],
  });

  return { ...ids, workspaceId: workspaceId, disk: disk };
}
