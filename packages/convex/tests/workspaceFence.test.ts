/// <reference types="vite/client" />

// Deletes, purges, restores and forks whose requests arrive late, or whose call dies on the way.

import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { FakeFileSystemServer } from "../../../apps/core/tests/helpers/fake-file-system";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { pruneOrphanedDashboardRows } from "../canvas";
import {
  deleteWorkspaceResource,
  pruneWorkspaceResources,
} from "../model/cliSyncResources";
import { fileSystemDisk } from "../model/fileSystem";
import {
  WORKSPACE_TRASH_MS,
  workspaceNamespace,
} from "../model/workspaceRules";
import schema from "../schema";
import {
  bytes,
  call,
  fork,
  seedWorkspace,
  stubFileSystem,
  type Seeded,
  type T,
} from "./workspaces.helper";

const modules = import.meta.glob("../**/*.ts");
const HOUR = 60 * 60 * 1000;
// The fake timers replace the global one.
const realImmediate = setImmediate;

let fileSystem: FakeFileSystemServer;
let t: T;
let seeded: Seeded;
let path: string;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  fileSystem = stubFileSystem();
  t = convexTest(schema, modules);
  seeded = await seedWorkspace(t, fileSystem);
  path = `/v1/workspaces/${seeded.workspaceId}`;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("a delete that reaches the disk after a restore and an upload does nothing", async () => {
  const late = hold("DELETE", `/v1/disks/${seeded.disk}`);
  const deleting = call(t, "DELETE", path);
  await late.reached;

  expect((await call(t, "POST", `${path}/undelete`)).status).toBe(200);
  expect(await upload(path, "late.txt")).toBe(201);
  late.release();
  expect((await deleting).body).toEqual({ deleted: true });
  await passes(3 * HOUR);

  expect(files(seeded.disk)).toEqual(["kept.txt", "late.txt"]);
  expect((await call(t, "GET", path)).status).toBe(200);
});

test.each([
  ["before the pass looked", "GET", "/v1/disks?"],
  ["between its look at the disks and their delete", "DELETE", "/v1/disks/"],
])(
  "a delete's late pass ends no sandbox of a workspace restored %s",
  async (_when, method, url) => {
    const ended = sandboxes();
    fileSystem.before = (): Response => new Response(null, { status: 500 });
    await call(t, "DELETE", path);
    await reserve("old");
    const late = hold(method, url);
    await passes(HOUR / 60);
    await late.reached;
    expect(ended()).toEqual(["old"]);

    expect((await call(t, "POST", `${path}/undelete`)).status).toBe(200);
    await reserve("new");
    late.release();
    await passes(3 * HOUR);

    expect(ended()).toEqual(["old"]);
  },
);

test("a restore that comes while a pass asks for the sandboxes keeps the new one", async () => {
  const ended = sandboxes();
  fileSystem.before = (): Response => new Response(null, { status: 500 });
  await call(t, "DELETE", path);
  fileSystem.before = undefined;
  expect((await call(t, "POST", `${path}/undelete`)).status).toBe(200);
  await reserve("new");
  await passes(3 * HOUR);

  expect(ended()).toEqual([]);
  expect(files(seeded.disk)).toEqual(["kept.txt"]);
});

test("a purge under way cannot be restored, and nothing is written to it", async () => {
  const late = hold("DELETE", `/v1/disks/${seeded.disk}`);
  const purging = call(t, "DELETE", `${path}?purge=1`);
  await late.reached;

  const restored = await call(t, "POST", `${path}/undelete`);
  expect(restored.status).toBe(409);
  expect(JSON.stringify(restored.body)).toContain("purged");
  expect(await upload(path, "late.txt")).toBe(404);
  expect(await trash()).toEqual([]);
  late.release();

  expect((await purging).body).toEqual({ deleted: true });
  expect([fileSystem.disks.size, fileSystem.trash.size]).toEqual([0, 0]);
  expect(await row(seeded.workspaceId)).toBeNull();
  expect((await call(t, "POST", `${path}/undelete`)).status).toBe(404);
});

test("a purge whose call dies is finished by its passes and never comes back over the old files", async () => {
  vi.stubEnv("LEGACY_WORKSPACE_BUCKET", "platform-files");
  const late = hold("GET", "/v1/disks?");
  void call(t, "DELETE", `${path}?purge=1`);
  await late.reached;
  await passes(HOUR);

  expect(fileSystem.disks.size).toBe(0);
  expect((await call(t, "POST", `${path}/undelete`)).status).toBe(404);
  expect(await upload(path, "late.txt")).toBe(404);
  expect(await row(seeded.workspaceId)).toBeNull();
});

test("a purge that a later one overtook says that files are left", async () => {
  const late = hold("GET", "/v1/disks?");
  const purging = call(t, "DELETE", `${path}?purge=1`);
  await late.reached;
  await t.mutation(internal.workspace.configs.purge, {
    accountId: seeded.accountId,
    workspaceId: seeded.workspaceId,
  });
  late.release();

  expect((await purging).body).toEqual({ deleted: true, filesPending: true });
  expect(fileSystem.disks.size).toBe(1);
  await passes(HOUR);
  expect(fileSystem.disks.size).toBe(0);
});

test("a purge the file server does not answer is done for the user, and its passes go on until it is", async () => {
  fileSystem.before = (): Response => new Response(null, { status: 500 });

  const { status, body } = await call(t, "DELETE", `${path}?purge=1`);

  expect([status, body]).toEqual([200, { deleted: true, filesPending: true }]);
  expect((await call(t, "GET", path)).status).toBe(404);
  // Its name is free.
  await make("docs");
  await passes(20 * HOUR);
  expect(await row(seeded.workspaceId)).toMatchObject({ pending: "purging" });

  fileSystem.before = undefined;
  await passes(3 * HOUR);
  expect(fileSystem.disks.size).toBe(0);
  expect(await row(seeded.workspaceId)).toBeNull();
});

test("a delete the file server does not answer stays in the trash, and its passes trash the disk", async () => {
  fileSystem.before = (): Response => new Response(null, { status: 500 });
  const { status, body } = await call(t, "DELETE", path);
  fileSystem.before = undefined;

  expect([status, body]).toEqual([200, { deleted: true, filesPending: true }]);
  expect(await trash()).toEqual(["docs"]);
  await passes(HOUR);
  expect([...fileSystem.trash.keys()]).toEqual([seeded.disk]);
  expect((await call(t, "POST", `${path}/undelete`)).status).toBe(200);
  expect(files(seeded.disk)).toEqual(["kept.txt"]);
});

test("nobody sees a fork before its branch is there, so no upload meets it", async () => {
  const late = hold("POST", `/v1/disks/${seeded.disk}/branches`);
  const forking = call(t, "POST", fork(seeded), { name: "child" });
  await late.reached;
  const child = (await named("child"))!;
  const at = `/v1/workspaces/${child._id}`;

  expect(await upload(at, "early.txt")).toBe(404);
  expect((await call(t, "GET", at)).status).toBe(404);
  expect((await call(t, "POST", `${at}/undelete`)).status).toBe(404);
  expect(JSON.stringify((await call(t, "GET", "/v1/workspaces")).body))
    .not //
    .toContain("child");
  expect(await trash()).toEqual([]);
  late.release();

  expect((await forking).status).toBe(201);
  expect(await upload(at, "after.txt")).toBe(201);
  await passes(3 * HOUR);
  expect(files(await workspaceNamespace(seeded.accountId, child._id))).toEqual([
    "after.txt",
    "kept.txt",
  ]);
});

test("a fork whose call dies is taken away with its disk, also one the branch makes only later", async () => {
  const late = hold("PUT", "/v1/disks/");
  void call(t, "POST", fork(seeded), { name: "child" });
  await late.reached;
  const child = (await named("child"))!;
  const disk = await workspaceNamespace(seeded.accountId, child._id);
  expect(fileSystem.disks.has(disk)).toBe(true);
  // A fork being made holds its source's data.
  expect((await call(t, "DELETE", `${path}?purge=1`)).status).toBe(409);

  await passes(20 * 60_000);
  expect(fileSystem.disks.has(disk)).toBe(false);
  expect(await named("child")).toBeUndefined();
  late.release();
  await settle();
  await passes(3 * HOUR);
  expect(fileSystem.disks.has(disk)).toBe(false);
  expect(files(seeded.disk)).toEqual(["kept.txt"]);
});

test("a folder a close purges while its workspace goes to the trash is not missed by a restore", async () => {
  const folder = await fileSystemDisk(
    `${seeded.disk}/issue/fs-${"c".repeat(40)}`,
  );
  await folder.create();
  const mark = (await folder.mark())!;
  const late = hold("DELETE", `/v1/disks/${seeded.disk}?`);
  const deleting = call(t, "DELETE", path);
  await late.reached;
  await folder.destroy({ purge: true, since: mark });
  late.release();
  await deleting;
  await passes(HOUR);

  expect((await call(t, "POST", `${path}/undelete`)).status).toBe(200);
  expect(files(seeded.disk)).toEqual(["kept.txt"]);
});

test("a folder whose purge stopped halfway does not keep its workspace from being restored", async () => {
  const folder = await fileSystemDisk(
    `${seeded.disk}/issue/fs-${"c".repeat(40)}`,
  );
  await folder.create();
  fileSystem.stopsPurge = true;
  await fileSystem.handle(
    new Request(`http://file-system.test/v1/disks/${folder.id}?purge=1`, {
      method: "DELETE",
    }),
  );
  await call(t, "DELETE", path);
  await passes(HOUR);

  expect((await call(t, "POST", `${path}/undelete`)).status).toBe(200);
  expect([...fileSystem.disks.keys()]).toEqual([seeded.disk]);
  expect([...fileSystem.trash.keys()]).toEqual([folder.id]);

  fileSystem.stopsPurge = false;
  expect((await call(t, "DELETE", `${path}?purge=1`)).status).toBe(200);
  expect([fileSystem.disks.size, fileSystem.trash.size]).toEqual([0, 0]);
});

test("a restore whose call dies leaves the workspace in the trash, whole", async () => {
  await call(t, "DELETE", path);
  const late = hold("POST", `/v1/disks/${seeded.disk}/undelete`);
  void call(t, "POST", `${path}/undelete`);
  await late.reached;

  expect((await call(t, "GET", path)).status).toBe(404);
  expect(await upload(path, "early.txt")).toBe(404);
  await passes(30 * 60_000);
  expect(await trash()).toEqual(["docs"]);
  late.release();
  await settle();

  expect((await call(t, "POST", `${path}/undelete`)).status).toBe(200);
  await passes(3 * HOUR);
  expect(files(seeded.disk)).toEqual(["kept.txt"]);
});

test("the end of the 7 days waits for a restore that began in time, and for the next one when that dies", async () => {
  await call(t, "DELETE", path);
  await passes(3 * HOUR);
  await vi.advanceTimersByTimeAsync(WORKSPACE_TRASH_MS - 3 * HOUR - 30_000);
  const slow = hold("POST", `/v1/disks/${seeded.disk}/undelete`);
  const restoring = call(t, "POST", `${path}/undelete`);
  await slow.reached;
  await passes(60_000);
  slow.release();

  expect((await restoring).status).toBe(200);
  expect((await call(t, "GET", path)).status).toBe(200);
  expect(files(seeded.disk)).toEqual(["kept.txt"]);

  await call(t, "DELETE", path);
  await passes(3 * HOUR);
  await vi.advanceTimersByTimeAsync(WORKSPACE_TRASH_MS - 3 * HOUR - 30_000);
  const dead = hold("POST", `/v1/disks/${seeded.disk}/undelete`);
  void call(t, "POST", `${path}/undelete`);
  await dead.reached;
  await passes(30 * 60_000);

  expect((await call(t, "POST", `${path}/undelete`)).status).toBe(200);
  expect(files(seeded.disk)).toEqual(["kept.txt"]);
});

test("a restore that died gives the workspace 7 more days in the trash, and no longer", async () => {
  await call(t, "DELETE", path);
  const dead = hold("POST", `/v1/disks/${seeded.disk}/undelete`);
  void call(t, "POST", `${path}/undelete`);
  await dead.reached;
  await passes(4 * HOUR);

  await vi.advanceTimersByTimeAsync(WORKSPACE_TRASH_MS - 4 * HOUR);
  expect(await trash()).toEqual(["docs"]);
  await vi.advanceTimersByTimeAsync(HOUR);
  await settle();
  expect(await row(seeded.workspaceId)).toBeNull();
});

test("a pass that lists the disks only after a restore leaves the ones made since", async () => {
  await call(t, "DELETE", path);
  const late = hold("GET", "/v1/disks?");
  await passes(60_000);
  await late.reached;
  expect((await call(t, "POST", `${path}/undelete`)).status).toBe(200);
  const made = await fileSystemDisk(
    `${seeded.disk}/users/fs-${"b".repeat(40)}`,
  );
  await made.create();
  late.release();
  await passes(3 * HOUR);

  expect([...fileSystem.disks.keys()].sort()).toEqual([seeded.disk, made.id]);
});

test.each<
  [string, "cli" | "dashboard", (ctx: MutationCtx) => Promise<unknown>]
>([
  [
    "taken off the canvas",
    "dashboard",
    async (ctx) => {
      const account = await ctx.db.get(seeded.accountId);
      await pruneOrphanedDashboardRows(ctx, account, seeded.stageId, []);
    },
  ],
  [
    "left out of a deploy that prunes",
    "cli",
    (ctx) => pruneWorkspaceResources(ctx, seeded.stageId, []),
  ],
  [
    "deleted by name",
    "cli",
    (ctx) => deleteWorkspaceResource(ctx, seeded.stageId, "docs"),
  ],
])(
  "a workspace %s goes to the trash: its tokens end, its disk follows, and it comes back whole",
  async (_name, managedBy, remove) => {
    await mint(Date.now());
    await t.run((ctx) =>
      ctx.db.patch(seeded.workspaceId, { managedBy: managedBy }),
    );
    await t.run(async (ctx) => {
      await remove(ctx as MutationCtx);
    });

    expect(await trash()).toEqual(["docs"]);
    expect(await tokens()).toEqual(["revoked"]);
    await passes(60_000);
    await t.finishInProgressScheduledFunctions();
    expect([...fileSystem.trash.keys()]).toEqual([seeded.disk]);

    expect((await call(t, "POST", `${path}/undelete`)).status).toBe(200);
    expect(files(seeded.disk)).toEqual(["kept.txt"]);
    // Or the next canvas save would take it away again.
    expect((await row(seeded.workspaceId))?.managedBy).not.toBe("dashboard");
  },
);

test.each([
  ["on time", 0],
  ["by a clock that is ahead", 5_000],
])(
  "a mount token stamped %s that the list calls revoked is dead before a restore answers",
  async (_name, ahead) => {
    const stamp = Date.now() + ahead;
    await mint(stamp);
    const late = hold("GET", "/v1/disks?");
    void call(t, "DELETE", path);
    await late.reached;

    expect((await call(t, "POST", `${path}/undelete`)).status).toBe(200);

    expect(await tokens()).toEqual(["revoked"]);
    expect(fileSystem.settings.get(seeded.disk)?.tokensFrom).toBeGreaterThan(
      stamp,
    );
  },
);

test("no mount token is listed for a workspace that was deleted meanwhile", async () => {
  await call(t, "DELETE", path);

  await expect(mint(Date.now())).rejects.toThrow("Workspace not found");
  expect(await tokens()).toEqual([]);
});

function files(disk: string): string[] {
  return [...(fileSystem.disks.get(disk)?.keys() ?? [])].sort();
}

/** Keeps the first such request from its answer until `release`, for good without one. */
function hold(
  method: string,
  url: string,
): { reached: Promise<void>; release: () => void } {
  let reach!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => (reach = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  let held = false;
  fileSystem.before = async (asked, at): Promise<undefined> => {
    if (held || asked !== method || !at.startsWith(url)) return;
    held = true;
    reach();
    await released;
  };

  return { reached: reached, release: release };
}

async function make(name: string): Promise<Id<"workspaceConfigs">> {
  return await t.mutation(internal.workspace.configs.create, {
    accountId: seeded.accountId,
    projectId: seeded.projectId,
    stageId: seeded.stageId,
    name: name,
    config: {},
  });
}

async function mint(stamp: number): Promise<void> {
  await t.mutation(internal.workspace.mountTokens.create, {
    accountId: seeded.accountId,
    workspaceId: seeded.workspaceId,
    name: "laptop",
    sub: "mt-1",
    readOnly: false,
    expiresAt: stamp + HOUR,
    now: stamp,
    actor: { kind: "apiAccountSecret" },
  });
}

async function named(
  name: string,
): Promise<Doc<"workspaceConfigs"> | undefined> {
  return (
    await t.run((ctx) => ctx.db.query("workspaceConfigs").collect())
  ).find((workspace) => workspace.name === name);
}

/** Lets this much time pass, with every scheduled call that falls due. */
async function passes(milliseconds: number): Promise<void> {
  for (let passed = 0; passed < milliseconds; passed += 60_000) {
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
  }
}

/** Reserves a sandbox of the workspace; core's rows are gone once it ended them. */
async function reserve(externalId: string): Promise<void> {
  const { accountId, projectId, stageId, disk } = seeded;
  await t.run(async (ctx) => {
    const now = Date.now();
    const sandboxConfigId = await ctx.db.insert("sandboxConfigs", {
      accountId: accountId,
      projectId: projectId,
      stageId: stageId,
      name: externalId,
      managedBy: "api",
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert("sandboxInstances", {
      accountId: accountId,
      provider: "lambda",
      reservationKey: `${disk}@${sandboxConfigId}`,
      sandboxConfigId: sandboxConfigId,
      externalId: externalId,
      name: externalId,
      status: "running",
      specs: { vcpu: 1, memoryMb: 1024, storageGb: 1 },
      createdAt: now,
      lastUsedAt: now,
    });
  });
}

async function row(
  id: Id<"workspaceConfigs">,
): Promise<Doc<"workspaceConfigs"> | null> {
  return await t.run((ctx) => ctx.db.get(id));
}

/** Puts core behind its URL; answers the machines it was told to end. */
function sandboxes(): () => string[] {
  const core = "https://core.test";
  const ended: string[] = [];
  vi.stubEnv("BROODS_ACCOUNT_MANAGE_URL", core);
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (!url.startsWith(core))
      return await fileSystem.handle(new Request(url, init));
    const { reservationKey } = JSON.parse(init?.body as string) as {
      reservationKey: string;
    };
    await t.run(async (ctx) => {
      for (const one of await ctx.db.query("sandboxInstances").collect())
        if (one.reservationKey === reservationKey) {
          ended.push(one.externalId);
          await ctx.db.delete(one._id);
        }
    });

    return Response.json({ status: "terminated" });
  });

  return (): string[] => ended;
}

/** Until every scheduled call ended, and long enough for others to end or meet a held request. */
async function settle(): Promise<void> {
  const turn = async (): Promise<void> => {
    await vi.advanceTimersByTimeAsync(1);
    await new Promise((resolve): void => {
      realImmediate(resolve);
    });
  };
  for (let turns = 0; turns < 40; turns++) await turn();
  let isDone = false;
  void t.finishInProgressScheduledFunctions().then(() => (isDone = true));
  while (!isDone) await turn();
}

async function tokens(): Promise<string[]> {
  const listed = await t.query(internal.workspace.mountTokens.list, {
    accountId: seeded.accountId,
    workspaceId: seeded.workspaceId,
    now: Date.now(),
  });

  return listed.map((token) => token.status);
}

async function trash(): Promise<string[]> {
  const { body } = await call(t, "GET", "/v1/workspaces?deleted=1");

  return (body as { workspaces: { name: string }[] }).workspaces.map(
    (workspace) => workspace.name,
  );
}

async function upload(at: string, name: string): Promise<number> {
  return (
    await call(t, "POST", `${at}/files`, {
      path: name,
      contentBase64: btoa(String.fromCharCode(...bytes(name))),
    })
  ).status;
}
