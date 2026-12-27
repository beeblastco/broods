/// <reference types="vite/client" />

import { ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  listObjectsPage,
  type FakeFileSystemServer,
} from "../../../apps/core/tests/helpers/fake-file-system";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { accountCipherForWrite } from "../model/accountKeys";
import {
  FileSystemDisk,
  fileSystemDiskId,
  fileSystemServer,
  importLegacyFilesWith,
  type FileSystemS3Keys,
} from "../model/fileSystem";
import type { PolicyDocument } from "../model/policyRules";
import { listS3Folders } from "../model/s3";
import {
  normalizeFilesystemNamespace,
  workspaceNamespace,
} from "../model/workspaceRules";
import schema from "../schema";
import {
  bytes,
  call,
  everyPass,
  fork,
  seedWorkspace,
  stubFileSystem,
  type Seeded,
  type T,
} from "./workspaces.helper";

const modules = import.meta.glob("../**/*.ts");
const FOLDER = `agent/fs-${"a".repeat(40)}`;

let fileSystem: FakeFileSystemServer;
let cutovers = 0;

beforeEach(() => {
  // Or a pass one test scheduled runs in the next, whose workspace has the same id.
  vi.useFakeTimers();
  fileSystem = stubFileSystem();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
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
  expect([...fileSystem.disks.get(disk)!.keys()]).toEqual(["kept.txt"]);
  expect(fileSystem.settings.get(disk)?.limits).toEqual({
    bytes: 10_000_000_000,
  });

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

  expect(fileSystem.settings.get(disk)?.limits).toEqual({
    bytes: 50_000_000_000,
  });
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
  const id = await fileSystemDiskId(`${seeded.disk}/${FOLDER}`);
  const files = new Map([["mine.txt", bytes("old")]]);
  fileSystem.disks.set(id, files);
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
  expect([...fileSystem.disks.get(id)!.keys()]).toEqual(["mine.txt"]);
  expect(fileSystem.disks.get(seeded.disk)!.has("kept.txt")).toBe(true);
  expect([wrong.status, forked.status]).toEqual([400, 400]);

  // An invented folder makes no disk, and an automatic name would be pruned.
  const invented = `folder=agent%2Ffs-${"d".repeat(40)}`;
  const held = fileSystem.disks.size;
  expect((await call(t, "GET", `${base}?${invented}`)).status).toBe(404);
  expect(
    (await call(t, "POST", `${base}?${invented}`, { name: "x" })).status,
  ).toBe(404);
  expect(fileSystem.disks.size).toBe(held);
  const reserved = await call(t, "POST", base, { name: "turn-1" });
  expect(reserved.status).toBe(400);
});

test("a delete hides the workspace before its disks go, and later passes take a disk made meanwhile", async () => {
  vi.useFakeTimers();
  try {
    const t = convexTest(schema, modules);
    const seeded = await seed(t);
    const path = `/v1/workspaces/${seeded.workspaceId}`;
    const late = await fileSystemDiskId(`${seeded.disk}/${FOLDER}`);
    const seenDuring: unknown[] = [];
    // The API's lookup, and the one core admits a run with.
    fileSystem.before = async (method, url): Promise<undefined> => {
      if (method === "DELETE" && url.startsWith(`/v1/disks/${seeded.disk}?`))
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
    fileSystem.disks.set(late, new Map());
    await everyPass(t);

    expect(seenDuring).toEqual([404, null]);
    expect(fileSystem.disks.size).toBe(0);
    expect([...fileSystem.trash.keys()].sort()).toEqual(
      [seeded.disk, late].sort(),
    );
  } finally {
    vi.useRealTimers();
  }
});

test("a restored workspace is left alone by the passes of the deletes before it", async () => {
  vi.useFakeTimers();
  try {
    const t = convexTest(schema, modules);
    const seeded = await seed(t);
    const path = `/v1/workspaces/${seeded.workspaceId}`;
    for (const _delete of ["first", "second"]) {
      await call(t, "DELETE", path);
      expect(fileSystem.trash.has(seeded.disk)).toBe(true);
      expect((await call(t, "POST", `${path}/undelete`)).status).toBe(200);
    }
    await everyPass(t);
    expect(fileSystem.disks.has(seeded.disk)).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

test("a pass that dies has another one scheduled, which one that ends calls off", async () => {
  const t = convexTest(schema, modules);
  const seeded = await seed(t);
  const own = {
    accountId: seeded.accountId,
    workspaceId: seeded.workspaceId,
  };
  const next = async (attempt: number): Promise<string[]> =>
    (
      await t.run((ctx) =>
        ctx.db.system.query("_scheduled_functions").collect(),
      )
    )
      .filter(
        (job) =>
          job.name.includes("purgeDeleted") && job.args[0].attempt === attempt,
      )
      .map((job) => job.state.kind);
  const fence = await t.mutation(internal.workspace.configs.trash, own);
  let during: string[] = [];
  fileSystem.before = async (method): Promise<undefined> => {
    if (method === "DELETE") during = await next(2);
  };
  const pass = (attempt: number): Promise<null> =>
    t.action(internal.aws.workspaceFiles.purgeDeleted, {
      ...own,
      fence: fence,
      attempt: attempt,
    });

  await pass(1);
  // One that died here would leave the workspace to that.
  expect(during).toEqual(["pending"]);
  expect(await next(2)).toEqual(["canceled", "pending"]);

  await t.action(internal.aws.workspaceFiles.restore, own);
  await pass(2);
  expect(await next(3)).toEqual(["canceled"]);
});

test("a workspace that lost its number is still deleted, restored and purged", async () => {
  const t = convexTest(schema, modules);
  const seeded = await seed(t);
  const path = `/v1/workspaces/${seeded.workspaceId}`;
  for (const _round of ["first", "second"]) {
    await call(t, "DELETE", path);
    await call(t, "POST", `${path}/undelete`);
  }
  // As going back does, or a database put back from a backup.
  await t.run((ctx) => ctx.db.patch(seeded.workspaceId, { fence: undefined }));
  vi.setSystemTime(Date.now() + 60_000);

  await call(t, "DELETE", path);
  expect.soft([...fileSystem.trash.keys()]).toEqual([seeded.disk]);
  expect.soft((await call(t, "POST", `${path}/undelete`)).status).toBe(200);
  await call(t, "DELETE", `${path}?purge=1`);
  expect.soft([...fileSystem.disks.keys()]).toEqual([]);
  expect(await t.run((ctx) => ctx.db.get(seeded.workspaceId))).toBeNull();
});

test("a purge that a disk refuses keeps the workspace's row and goes on", async () => {
  const t = convexTest(schema, modules);
  const seeded = await seed(t);
  const path = `/v1/workspaces/${seeded.workspaceId}`;
  const settings = fileSystem.settings.get(seeded.disk)!;
  settings.fence = Number.MAX_SAFE_INTEGER;

  const refused = await call(t, "DELETE", `${path}?purge=1`);

  expect.soft(refused.body).toMatchObject({ filesPending: true });
  expect(await t.run((ctx) => ctx.db.get(seeded.workspaceId))).toMatchObject({
    pending: "purging",
  });
  expect(fileSystem.disks.has(seeded.disk)).toBe(true);

  settings.fence = 0;
  await call(t, "DELETE", `${path}?purge=1`);
  expect(fileSystem.disks.size).toBe(0);
  expect(await t.run((ctx) => ctx.db.get(seeded.workspaceId))).toBeNull();
});

test("a purge that the server refuses as an older one gets through by a repeat", async () => {
  const t = convexTest(schema, modules);
  const seeded = await seed(t);
  const path = `/v1/workspaces/${seeded.workspaceId}`;
  fileSystem.settings.get(seeded.disk)!.fence = Date.now() + 30_000;
  expect((await call(t, "DELETE", `${path}?purge=1`)).body).toMatchObject({
    filesPending: true,
  });
  vi.setSystemTime(Date.now() + 60_000);

  const repeat = await call(t, "DELETE", `${path}?purge=1`);

  expect(repeat.body).toEqual({ deleted: true });
  expect(fileSystem.disks.size).toBe(0);
  expect(await t.run((ctx) => ctx.db.get(seeded.workspaceId))).toBeNull();
});

test("two repeats of a purge at once leave the passes of one, and only that one ends it", async () => {
  const t = convexTest(schema, modules);
  const seeded = await seed(t);
  const own = {
    accountId: seeded.accountId,
    workspaceId: seeded.workspaceId,
  };
  const purge = (): Promise<number> =>
    t.mutation(internal.workspace.configs.purge, own);
  const passes = async (): Promise<number[]> =>
    (
      await t.run((ctx) =>
        ctx.db.system.query("_scheduled_functions").collect(),
      )
    )
      .filter(
        (job) =>
          job.name.includes("purgeDeleted") && job.state.kind === "pending",
      )
      .map((job) => job.args[0].fence);
  const first = await purge();
  const [second, last] = (await Promise.all([purge(), purge()])).toSorted(
    (a, b) => a - b,
  );
  expect(await passes()).toEqual([first, second, last]);
  // The last one's own passes find the disk refused, so its row waits.
  fileSystem.before = (method): Response | undefined =>
    method === "DELETE" ? new Response(null, { status: 500 }) : undefined;

  vi.advanceTimersByTime(5 * 60 * 1000);
  await t.finishInProgressScheduledFunctions();

  expect(await passes()).toEqual([last]);
  for (const fence of [first, second])
    await t.mutation(internal.workspace.configs.finishPurge, {
      ...own,
      fence: fence,
    });
  expect(await t.run((ctx) => ctx.db.get(own.workspaceId))).toMatchObject({
    pending: "purging",
    fence: last,
  });

  fileSystem.before = undefined;
  await everyPass(t);
  expect(fileSystem.disks.size).toBe(0);
  expect(await t.run((ctx) => ctx.db.get(own.workspaceId))).toBeNull();
  expect(await passes()).toEqual([]);
});

test("a repeat of a purge whose first pass never started gives it one", async () => {
  const t = convexTest(schema, modules);
  const seeded = await seed(t);
  const own = {
    accountId: seeded.accountId,
    workspaceId: seeded.workspaceId,
  };
  await t.mutation(internal.workspace.configs.purge, own);
  await t.run(async (ctx) => {
    const jobs = await ctx.db.system.query("_scheduled_functions").collect();
    for (const job of jobs) await ctx.scheduler.cancel(job._id);
  });
  await everyPass(t);
  expect(fileSystem.disks.size).toBe(1);

  await t.mutation(internal.workspace.configs.purge, own);

  await everyPass(t);
  expect(fileSystem.disks.size).toBe(0);
  expect(await t.run((ctx) => ctx.db.get(own.workspaceId))).toBeNull();
});

test("a purge that fails half way is done for the user, and a repeat finishes it", async () => {
  const t = convexTest(schema, modules);
  const seeded = await seed(t);
  startCutover();
  const path = `/v1/workspaces/${seeded.workspaceId}`;
  const isolated = await fileSystemDiskId(`${seeded.disk}/${FOLDER}`);
  fileSystem.disks.set(isolated, new Map());
  fileSystem.bucket.set(`${seeded.disk}/old.txt`, new Uint8Array(1));
  fileSystem.before = (method, url): Response | undefined =>
    method === "DELETE" && url.includes(isolated)
      ? new Response(null, { status: 500 })
      : undefined;

  const failed = await call(t, "DELETE", `${path}?purge=1`);

  expect(failed).toEqual({
    status: 200,
    body: { deleted: true, filesPending: true, oldFilesKept: true },
  });
  fileSystem.before = undefined;
  expect((await call(t, "GET", `${path}/files`)).status).toBe(404);
  expect((await call(t, "POST", `${path}/undelete`)).status).toBe(409);
  expect([...fileSystem.disks.keys()]).toEqual([isolated]);

  expect((await call(t, "DELETE", `${path}?purge=1`)).body).toEqual({
    deleted: true,
    oldFilesKept: true,
  });
  expect(fileSystem.disks.size).toBe(0);
  expect((await call(t, "DELETE", `${path}?purge=1`)).status).toBe(404);
});

test("a restore brings back nothing and says how many disks are missing, also after a delete that failed half way", async () => {
  const t = convexTest(schema, modules);
  const seeded = await seed(t);
  const path = `/v1/workspaces/${seeded.workspaceId}`;
  const isolated = await fileSystemDiskId(`${seeded.disk}/${FOLDER}`);
  fileSystem.disks.set(isolated, new Map());
  // The delete trashes one disk and fails on the other.
  fileSystem.before = (method, url): Response | undefined =>
    method === "DELETE" && url.includes(isolated)
      ? new Response(null, { status: 500 })
      : undefined;
  expect((await call(t, "DELETE", path)).body).toMatchObject({
    filesPending: true,
  });
  expect(fileSystem.trash.size).toBe(1);
  fileSystem.before = undefined;
  await t.action(internal.aws.workspaceFiles.deleteDisks, {
    accountId: seeded.accountId,
    workspaceId: seeded.workspaceId,
    fence: (await t.run((ctx) => ctx.db.get(seeded.workspaceId)))?.fence,
  });
  expect(fileSystem.trash.delete(isolated)).toBe(true);

  const partial = await call(t, "POST", `${path}/undelete`);

  expect(partial.status).toBe(409);
  expect(JSON.stringify(partial.body)).toContain(
    "1 of the workspace's 2 disks are gone from the trash",
  );
  expect(fileSystem.trash.has(seeded.disk)).toBe(true);
  expect(fileSystem.disks.size).toBe(0);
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
    fileSystem.requests.length = 0;

    const refused = await purge(seeded.workspaceId);
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toContain("child");
    expect(fileSystem.requests).toEqual([]);
    expect((await purge(childId)).status).toBe(200);

    const held = fileSystem.disks.size;
    fileSystem.before = (method, url): Response | undefined =>
      method === "PUT" && !url.includes(seeded.disk)
        ? new Response(null, { status: 500 })
        : undefined;
    expect((await call(t, "POST", fork(seeded), {})).status).toBe(500);
    await vi.advanceTimersByTimeAsync(1_000);
    await t.finishInProgressScheduledFunctions();
    expect(fileSystem.disks.size).toBe(held);
    expect((await purge(seeded.workspaceId)).status).toBe(200);
  } finally {
    vi.useRealTimers();
  }
});

test("a file's five-minute link is a path on the API, whatever host the config plane has", async () => {
  vi.stubEnv("CONVEX_SITE_URL", "https://site.test");
  const t = convexTest(schema, modules);
  const { workspaceId } = await seed(t);
  const { status, body } = await call(
    t,
    "GET",
    `/v1/workspaces/${workspaceId}/files?path=kept.txt`,
  );
  const [row] = await t.run((ctx) =>
    ctx.db.query("workspaceDownloadTokens").collect(),
  );

  expect(status).toBe(200);
  expect(body).toEqual({
    downloadPath: expect.stringMatching(/^\/v1\/downloads\/[\w-]{16,128}$/),
  });
  expect(row?.expiresAt).toBe(Date.now() + 300_000);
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

test("a link made before a delete stays dead after the restore, a new one works", async () => {
  const t = convexTest(schema, modules);
  const seeded = await seed(t);
  const path = `/v1/workspaces/${seeded.workspaceId}`;
  const link = async (): Promise<string> => {
    const { body } = await call(t, "POST", `${path}/download-links`, {
      path: "kept.txt",
    });

    return (body as { downloadPath: string }).downloadPath;
  };
  const open = async (at: string): Promise<number> =>
    (await t.fetch(at, { method: "HEAD" })).status;
  const old = await link();
  expect(await open(old)).toBe(200);

  await call(t, "DELETE", path);
  expect((await call(t, "POST", `${path}/undelete`)).status).toBe(200);
  vi.setSystemTime(Date.now() + 1_000);

  expect(await open(old)).toBe(404);
  expect(await open(await link())).toBe(200);
});

test("a workspace reads without its status while the file server does not answer", async () => {
  const t = convexTest(schema, modules);
  const seeded = await seed(t);
  fileSystem.before = (): Response => new Response("down", { status: 502 });

  const { status, body } = await call(
    t,
    "GET",
    `/v1/workspaces/${seeded.workspaceId}`,
  );

  expect(status).toBe(200);
  expect(body).toMatchObject({ name: "docs" });
  expect(body).not.toHaveProperty("status");
});

test("a restore fails, and leaves the workspace in the trash, once its disks are gone from the file server's", async () => {
  const t = convexTest(schema, modules);
  const seeded = await seed(t);
  const path = `/v1/workspaces/${seeded.workspaceId}`;
  await call(t, "DELETE", path);
  const held = fileSystem.trash.get(seeded.disk)!;
  fileSystem.trash.clear();

  const gone = await call(t, "POST", `${path}/undelete`);
  expect(gone.status).toBe(409);
  expect(JSON.stringify(gone.body)).toContain("gone from the trash");
  expect((await call(t, "GET", path)).status).toBe(404);

  // Still in the trash, so it restores once its disk is back.
  fileSystem.trash.set(seeded.disk, held);
  expect((await call(t, "POST", `${path}/undelete`)).status).toBe(200);
  expect(fileSystem.disks.has(seeded.disk)).toBe(true);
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
    t.mutation(internal.workspace.configs.beginRestore, deleted),
  ).rejects.toThrow("A workspace named notes exists");
  await t.mutation(internal.workspace.configs.remove, {
    accountId: seeded.accountId,
    workspaceId: taken,
  });
  await t.mutation(internal.workspace.configs.beginRestore, deleted);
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
  expect(fileSystem.disks.has(seeded.disk)).toBe(false);
  expect(fileSystem.trash.size).toBe(0);
});

test("one disk the import cannot make does not stop the others, and is reported", async () => {
  const t = convexTest(schema, modules);
  const seeded = await seed(t);
  const other = await t.mutation(internal.workspace.configs.create, {
    accountId: seeded.accountId,
    name: "other",
    config: {},
  });
  startCutover();
  const trashed = await t.mutation(internal.workspace.configs.create, {
    accountId: seeded.accountId,
    name: "trashed",
    config: {},
  });
  await t.mutation(internal.workspace.configs.trash, {
    accountId: seeded.accountId,
    workspaceId: trashed,
  });
  fileSystem.before = (method, path): Response | undefined =>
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
    fileSystem.disks.has(await workspaceNamespace(seeded.accountId, other)),
  ).toBe(true);
  expect(
    fileSystem.disks.has(await workspaceNamespace(seeded.accountId, trashed)),
  ).toBe(false);
});

test("the import makes no disk for a workspace that went away after it was listed", async () => {
  const t = convexTest(schema, modules);
  const seeded = await seed(t);
  const other = await t.mutation(internal.workspace.configs.create, {
    accountId: seeded.accountId,
    name: "other",
    config: {},
  });
  startCutover();
  const first = fileSystem.before;
  fileSystem.before = async (method, path): Promise<Response | undefined> => {
    if (method === "PUT" && path.startsWith(`/v1/disks/${seeded.disk}?`))
      await t.run((ctx) => ctx.db.delete(other));

    return await first?.(method, path);
  };

  const run = await t.action(internal.workspace.legacyImport.start, {});

  expect(run).toEqual({
    done: 1,
    failed: [{ name: other, reason: "Workspace not found" }],
  });
  expect(
    fileSystem.disks.has(await workspaceNamespace(seeded.accountId, other)),
  ).toBe(false);
});

test("the import gives each private folder's old files to its own disk alone, and lists those nobody owns", async () => {
  vi.stubEnv("BROODS_MANAGED_SERVICE", "true");
  const t = convexTest(schema, modules);
  const cutover = await seedCutover(t);
  const { ids, base, agent, user, chat, record, gone, before } = cutover;
  const counts = async (): Promise<Record<string, number>> => {
    const { disks } = await t.action(
      internal.workspace.legacyImport.status,
      ids,
    );

    return Object.fromEntries(
      disks.map((disk) => [disk.folder ?? "", disk.import?.files ?? 0]),
    );
  };

  const first = await t.action(internal.workspace.legacyImport.start, ids);

  expect(first).toEqual({ done: 6, failed: [] });
  expect(await contents(base)).toEqual(["agent/readme.md", "plan.md"]);
  expect(await contents(`${base}/${agent}`)).toEqual(["notes.md"]);
  expect(await contents(`${base}/${agent}/${user}`)).toEqual(["mine.md"]);
  expect(await contents(`${base}/${user}`)).toEqual(["mine.md"]);
  expect(await contents(`${base}/${chat}`)).toEqual(["chat.md"]);
  expect(await contents(`${base}/${record}`)).toEqual(["chat.md"]);
  // Made as a disk always is: the folder as label and the plan's limits.
  expect(
    fileSystem.settings.get(await fileSystemDiskId(`${base}/${agent}`)),
  ).toMatchObject({
    label: `${agent}/`,
    limits: { bytes: 10_000_000_000 },
  });
  const status = await t.action(internal.workspace.legacyImport.status, ids);
  expect(status.waiting).toEqual([]);
  expect(status.unowned.sort()).toEqual([...gone].sort());
  for (const folder of gone)
    expect(
      fileSystem.disks.has(await fileSystemDiskId(`${base}/${folder}`)),
    ).toBe(false);
  expect(await counts()).toEqual({
    "": 2,
    [agent]: 1,
    [`${agent}/${user}`]: 1,
    [user]: 1,
    [chat]: 1,
    [record]: 1,
  });
  expect(fileSystem.bucket.size).toBe(before);

  const reports = await t.action(internal.workspace.legacyImport.verify, ids);
  expect(reports).toHaveLength(6);
  expect(reports[0]).toMatchObject({
    verified: true,
    left_out: [{ key: "gone.md", reason: "no file reads it" }],
    left_out_count: 1,
  });

  // Verified, the sources go disk by disk; what no disk took stays.
  const deleted = await t.action(
    internal.workspace.legacyImport.deleteSource,
    ids,
  );
  expect(deleted.reduce((sum, disk) => sum + disk.deleted, 0)).toBe(7);
  expect([...fileSystem.bucket.keys()].sort()).toEqual(
    gone.map((folder) => `${base}/${folder}/lost.md`).sort(),
  );
});

test("a shared disk that took private folders in is neither verified nor has its old files deleted", async () => {
  const t = convexTest(schema, modules);
  const { ids, base } = await seedCutover(t);
  await t.action(internal.workspace.legacyImport.start, ids);
  fileSystem.settings.get(base)!.import!.patterns = [];
  const before = [...fileSystem.bucket.keys()];

  for (const action of ["verify", "deleteSource"] as const)
    await expect(
      t.action(internal.workspace.legacyImport[action], ids),
    ).rejects.toThrow("cannot keep private folders apart");
  expect([...fileSystem.bucket.keys()]).toEqual(before);
});

test("the import's status names each old object it cannot copy or left out, and why", async () => {
  const t = convexTest(schema, modules);
  const { ids, base } = await seedCutover(t);
  await t.action(internal.workspace.legacyImport.start, ids);
  const errors = [{ key: "plan.md", reason: "changed since the listing" }];
  const leftOut = [{ key: "gone.md", reason: "no file reads it" }];
  fileSystem.before = (method, path): Response | undefined =>
    method === "GET" && path === `/v1/disks/${base}`
      ? Response.json({
          import: {
            state: "copying",
            files: 2,
            bytes: 8,
            files_done: 1,
            bytes_done: 4,
            error_count: 1,
            errors: errors,
            left_out_count: 1,
            left_out: leftOut,
          },
        })
      : undefined;

  const status = await t.action(internal.workspace.legacyImport.status, ids);

  expect(status.disks.find((disk) => disk.disk === base)?.import).toEqual({
    state: "copying",
    files: 2,
    bytes: 8,
    filesDone: 1,
    bytesDone: 4,
    errorCount: 1,
    errors: errors,
    leftOutCount: 1,
    leftOut: leftOut,
  });
});

test("an import run again finishes what failed and keeps what was written since", async () => {
  const t = convexTest(schema, modules);
  const { ids, base, agent } = await seedCutover(t);
  fileSystem.unlistable = true;
  const failed = await t.action(internal.workspace.legacyImport.start, ids);
  expect(failed.done).toBe(0);
  expect(failed.failed).toHaveLength(6);

  fileSystem.unlistable = false;
  await t.action(internal.workspace.legacyImport.start, ids);
  expect(await contents(`${base}/${agent}`)).toEqual(["notes.md"]);
  const files = fileSystem.disks.get(
    await fileSystemDiskId(`${base}/${agent}`),
  )!;
  files.set("notes.md", bytes("after the cutover"));
  files.set("new.md", bytes("new"));
  const again = await t.action(internal.workspace.legacyImport.start, ids);

  expect(again.failed).toEqual([]);
  expect(new TextDecoder().decode(files.get("notes.md"))).toBe(
    "after the cutover",
  );
  expect([...files.keys()].sort()).toEqual(["new.md", "notes.md"]);
  expect(await contents(base)).toEqual(["agent/readme.md", "plan.md"]);
});

test("an own bucket's private folders are listed for the operator, the unowned apart", async () => {
  const t = convexTest(schema, modules);
  const { ids, agent, gone } = await seedCutover(t);
  const workspaceId = await t.run((ctx) =>
    ctx.db.insert("workspaceConfigs", {
      accountId: ids.accountId,
      name: "own",
      config: { storage: { provider: "s3", bucket: "acme" } },
      createdAt: 0,
      updatedAt: 0,
    }),
  );
  const base = await workspaceNamespace(ids.accountId, workspaceId);
  for (const folder of [agent, gone[0]!])
    fileSystem.bucket.set(`${folder}/notes.md`, bytes("private"));
  await new FileSystemDisk(fileSystemServer(), base).attachPlain({
    bucket: "acme",
    prefix: "",
    credentials: { accessKeyId: "id", secretAccessKey: "secret" },
  });

  const status = await t.action(internal.workspace.legacyImport.status, {
    accountId: ids.accountId,
    workspaceId: workspaceId,
  });

  expect(status).toEqual({
    disks: [{ disk: base, folder: null, import: null }],
    waiting: [agent],
    unowned: [gone[0]],
    unnamed: 0,
  });
});

test("a relist reaches an own bucket that was never listed, which nothing else opens", async () => {
  const t = convexTest(schema, modules);
  const { accountId } = await seed(t);
  const storage = {
    provider: "s3" as const,
    bucket: "open",
    auth: { type: "anonymous" as const },
  };
  const workspaceId = await t.mutation(internal.workspace.configs.create, {
    accountId: accountId,
    name: "own",
    config: { storage: storage },
  });
  const ref = { accountId: accountId, workspaceId: workspaceId };
  const path = `/v1/disks/${await workspaceNamespace(accountId, workspaceId)}`;
  await t.action(internal.aws.workspaceFiles.attach, {
    ...ref,
    storage: storage,
  });
  let relists = 0;
  let listed = false;
  fileSystem.before = (method, route): Response | undefined => {
    if (method === "POST" && route === `${path}/relist`) {
      relists += 1;
      listed = relists > 2;

      return listed
        ? undefined
        : Response.json({ error: "bucket: no route" }, { status: 502 });
    }

    return route === path && !listed
      ? Response.json({
          listed: false,
          plain: { exclude_patterns: ["*/fs-[0-9a-f]{40}/"] },
        })
      : undefined;
  };
  const relist = async (): Promise<unknown> =>
    await t.action(internal.aws.workspaceFiles.relist, {
      ...ref,
      storage: storage,
    });
  const list = async (): Promise<unknown> =>
    await t.action(internal.aws.workspaceFiles.list, {
      ...ref,
      storage: storage,
    });

  await expect(list()).rejects.toThrow("not listed yet");
  // Still away: the caller reads why.
  await expect(relist()).rejects.toThrow("bucket: no route");
  expect(await relist()).not.toBeNull();
  await list();
});

test.each([
  ["checkpoints", { name: "v1" }, 201],
  ["download-links", { path: "plan.md" }, 200],
])(
  "the first %s call on an old workspace with no disk imports its files, though that runtime has no keys",
  async (leaf, body, status) => {
    const keys = async (): Promise<FileSystemS3Keys> => ({
      accessKeyId: "key",
      secretAccessKey: "secret",
    });
    const forget = (): void =>
      importLegacyFilesWith(async (): Promise<never> => {
        throw new Error("this runtime has no keys");
      });
    const file = "../aws/workspaceFiles.ts";
    // Only the Node runtime, where `attach` runs, has the old bucket's keys.
    const split = {
      ...modules,
      [file]: async (): Promise<unknown> => {
        const loaded = (await modules[file]!()) as {
          attach: { _handler: (...args: unknown[]) => Promise<unknown> };
        };

        return {
          ...loaded,
          attach: Object.assign(Object.create(loaded.attach), {
            _handler: async (...args: unknown[]): Promise<unknown> => {
              importLegacyFilesWith(keys);
              try {
                return await loaded.attach._handler(...args);
              } finally {
                forget();
              }
            },
          }),
        };
      },
    };
    const t = convexTest(schema, split);
    const { ids, base } = await seedCutover(t);
    forget();

    const answer = await call(
      t,
      "POST",
      `/v1/workspaces/${ids.workspaceId}/${leaf}`,
      body,
    );

    // As the module leaves it, for the tests after this one.
    importLegacyFilesWith(keys, listS3Folders);
    expect(answer.status).toBe(status);
    expect(await contents(base)).toEqual(["agent/readme.md", "plan.md"]);
  },
  20_000,
);

test("before the operator's import a list shows the old shared files, and a private one says what it waits for", async () => {
  const t = convexTest(schema, modules);
  const { ids, agent } = await seedCutover(t);
  const base = `/v1/workspaces/${ids.workspaceId}`;

  const listed = await call(t, "GET", `${base}/files`);
  const answers = [
    await call(t, "DELETE", `${base}/files`, { path: `${agent}/notes.md` }),
    await call(t, "GET", `${base}/checkpoints?folder=${agent}`),
    await call(t, "POST", `${base}/download-links`, {
      path: `${agent}/notes.md`,
    }),
  ];

  expect(
    (listed.body as { files: { path: string }[] }).files.map((it) => it.path),
  ).toEqual(["agent", "agent/readme.md", "plan.md"]);
  for (const answer of answers)
    expect(answer).toMatchObject({
      status: 404,
      body: {
        error: {
          message: expect.stringContaining(
            "with the files it had before the file system",
          ),
        },
      },
    });
});

test("with the old bucket's setting missing or wrong a first use is refused, until no old file is left", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const t = convexTest(schema, modules);
  const { ids, base } = await seedCutover(t);
  vi.stubEnv("FILESYSTEM_BUCKET_NAME", "platform-files");
  vi.stubEnv("AWS_ACCESS_KEY_ID", "key");
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "secret");
  const uses = async (): Promise<number[]> => {
    const path = `/v1/workspaces/${ids.workspaceId}`;
    const answers = [
      await call(t, "GET", `${path}/files`),
      await call(t, "POST", `${path}/checkpoints`, { name: "v1" }),
    ];

    return answers.map((answer) => answer.status);
  };

  for (const setting of ["", "other-files"]) {
    vi.stubEnv("LEGACY_WORKSPACE_BUCKET", setting);
    expect(await uses()).toEqual([503, 503]);
    await expect(
      t.action(internal.workspace.legacyImport.start, ids),
    ).rejects.toThrow("LEGACY_WORKSPACE_BUCKET");
  }
  expect(fileSystem.disks.has(await fileSystemDiskId(base))).toBe(false);

  vi.stubEnv("LEGACY_WORKSPACE_BUCKET", "");
  fileSystem.bucket.clear();
  expect(await uses()).toEqual([200, 201]);
});

test("a run over every workspace reaches the private folders too", async () => {
  vi.useFakeTimers();
  try {
    const t = convexTest(schema, modules);
    const { base, agent } = await seedCutover(t);
    await t.action(internal.workspace.legacyImport.start, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(await contents(`${base}/${agent}`)).toEqual(["notes.md"]);
  } finally {
    vi.useRealTimers();
  }
});

async function contents(namespace: string): Promise<string[]> {
  const files = fileSystem.disks.get(await fileSystemDiskId(namespace));

  return [...(files?.keys() ?? [])].sort();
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

/** A managed workspace with no disk yet, over an old bucket with a folder of every kind. */
async function seedCutover(t: T): Promise<{
  ids: { accountId: Id<"accounts">; workspaceId: Id<"workspaceConfigs"> };
  base: string;
  agent: string;
  user: string;
  chat: string;
  record: string;
  /** Folders with no owner: a deleted agent's, a retired alias's and two older layouts'. */
  gone: string[];
  before: number;
}> {
  const { accountId } = await seed(t);
  startCutover();
  // convex-test gives every test the same ids, and a process asks a finished disk only once.
  cutovers++;
  for (let filler = 0; filler < cutovers; filler++)
    await t.run((ctx) =>
      ctx.db.insert("orgs", {
        name: "filler",
        slug: `filler-${filler}`,
        ownerAuthId: "auth_owner",
        plan: "free",
        createdAt: 0,
      }),
    );
  const workspaceId = await t.mutation(internal.workspace.configs.create, {
    accountId: accountId,
    name: "cutover",
    config: { isolation: "conversation" },
  });
  const config = {
    channels: {
      slack: { id: "slack", partition: { by: "conversation", alias: "chats" } },
      telegram: { id: "telegram" },
    },
  };
  const sealed = await t.run(async (ctx) =>
    (await accountCipherForWrite(ctx, accountId)).encrypt(
      "agents:encryptedConfig",
      config,
    ),
  );
  const agentId = await t.mutation(internal.agent.agents.create, {
    accountId: accountId,
    name: "helper",
    encryptedConfig: sealed.ciphertext,
    encryptionIv: sealed.iv,
    encryptionTag: sealed.tag,
  });
  await t.mutation(internal.channel.records.create, {
    accountId: accountId,
    platform: "slack",
    externalId: "C1",
    name: "support",
    config: {
      agentBindings: [],
      partition: { by: "conversation", alias: "support" },
    },
  });
  const hash = (digit: string): string => `fs-${digit.repeat(40)}`;
  const base = await workspaceNamespace(accountId, workspaceId);
  const agent = `agent/${await normalizeFilesystemNamespace(agentId)}`;
  const user = `users/${hash("b")}`;
  const chat = `chats/${hash("c")}`;
  const record = `support/${hash("d")}`;
  const gone = [
    `agent/${hash("e")}`,
    `retired/${hash("f")}`,
    `channels/${hash("1")}`,
    `channels/${hash("1")}/conversations/${hash("2")}`,
  ];
  for (const [path, text] of [
    ["plan.md", "shared"],
    ["agent/readme.md", "shared"],
    [`${agent}/notes.md`, "the agent's"],
    [`${agent}/${user}/mine.md`, "a user's with that agent"],
    [`${user}/mine.md`, "a user's"],
    [`${chat}/chat.md`, "a conversation's"],
    [`${record}/chat.md`, "a conversation's"],
    ...gone.map((folder) => [`${folder}/lost.md`, "whose?"]),
  ] as [string, string][])
    fileSystem.bucket.set(`${base}/${path}`, bytes(text));

  return {
    ids: { accountId: accountId, workspaceId: workspaceId },
    base: base,
    agent: agent,
    user: user,
    chat: chat,
    record: record,
    gone: gone,
    before: fileSystem.bucket.size,
  };
}

/** Turns the import on over the fake's old bucket, which the AWS client then lists. */
function startCutover(): void {
  vi.stubEnv("LEGACY_WORKSPACE_BUCKET", "platform-files");
  vi.stubEnv("LEGACY_WORKSPACE_BUCKET_ACCESS_KEY_ID", "key");
  vi.stubEnv("LEGACY_WORKSPACE_BUCKET_SECRET_ACCESS_KEY", "secret");
  vi.spyOn(S3Client.prototype, "send").mockImplementation(
    async (command: object) =>
      command instanceof ListObjectsV2Command
        ? listObjectsPage(fileSystem.bucket.keys(), command.input)
        : {},
  );
}

function seed(t: T): Promise<Seeded> {
  return seedWorkspace(t, fileSystem);
}
