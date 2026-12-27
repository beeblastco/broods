/// <reference types="vite/client" />

// Random orders of a workspace's deletes, purges, restores, forks, uploads and mount tokens on the
// real handlers. Any request to the file server may arrive late, twice, never, or lose its answer.
// A failure names its seed: `FENCE_SEED=<seed> FENCE_RUNS=1` runs it again.

import { convexTest } from "convex-test";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import type { FakeFileSystemServer } from "../../../apps/core/tests/helpers/fake-file-system";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { fileSystemDisk, workspaceDiskBase } from "../model/fileSystem";
import { workspaceNamespace } from "../model/workspaceRules";
import schema from "../schema";
import {
  call,
  fork,
  seedWorkspace,
  stubFileSystem,
  type Seeded,
  type T,
} from "./workspaces.helper";

const modules = import.meta.glob("../**/*.ts");
const MINUTE = 60_000;
const RUNS = Number(process.env.FENCE_RUNS ?? 12);
const SEED = Number(process.env.FENCE_SEED ?? 1);
const STEPS = 24;

interface World {
  t: T;
  seeded: Seeded;
  fileSystem: FakeFileSystemServer;
  random: () => number;
  /** Requests on their way, and ones that arrive once more. */
  late: (() => void)[];
  /** File names by the disk whose caller was told that they are stored. */
  stored: Map<string, Set<string>>;
  /** Workspaces seen purged: none may ever be live again. */
  ended: Set<Id<"workspaceConfigs">>;
  calls: Promise<unknown>[];
  log: string[];
}

// Loads every module the calls use: fake time does not wait for one.
beforeAll(async () => {
  const { t, seeded } = await start(0, () => 0.5);
  const path = `/v1/workspaces/${seeded.workspaceId}`;
  await call(t, "POST", fork(seeded), {});
  await call(t, "POST", `${path}/files`, { path: "a", contentBase64: "" });
  await call(t, "DELETE", path);
  await call(t, "POST", `${path}/undelete`);
  await t.action(internal.aws.workspaceFiles.purgeDeleted, {
    accountId: seeded.accountId,
    workspaceId: seeded.workspaceId,
  });
}, 120_000);

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test.each(Array.from({ length: RUNS }, (_, run) => SEED + run))(
  "seed %i: no stored file is lost, no purge undone, no revoked token opens a disk",
  async (seed) => {
    vi.useFakeTimers();
    const world = await start(seed);
    try {
      for (let step = 0; step < STEPS; step++) {
        act(world);
        await turns(12);
        await check(world);
      }
      await finish(world);
    } catch (error) {
      throw new Error(`seed ${seed}\n${world.log.join("\n")}`, {
        cause: error,
      });
    }
  },
  120_000,
);

/** One random call or event, not waited for. */
function act(world: World): void {
  const { t, seeded, random, late, log } = world;
  const path = `/v1/workspaces/${seeded.workspaceId}`;
  const begin = (name: string, work: () => Promise<unknown>): void => {
    const at = log.push(name) - 1;
    world.calls.push(
      work().then(
        (answer) => (log[at] += ` -> ${JSON.stringify(answer)}`),
        (error: unknown) => (log[at] += ` -> ${String(error)}`),
      ),
    );
  };
  const ask = (method: string, at: string, body?: unknown): void =>
    begin(`${method} ${at.replace(path, "")}`, async () => {
      return (await call(t, method, at, body)).status;
    });
  const dice = random();
  if (dice < 0.16) ask("DELETE", path);
  else if (dice < 0.19) ask("DELETE", `${path}?purge=1`);
  else if (dice < 0.37) ask("POST", `${path}/undelete`);
  else if (dice < 0.47) begin("upload", () => upload(world));
  else if (dice < 0.52) begin("private file", () => privateFile(world));
  else if (dice < 0.58)
    ask("POST", fork(seeded), { name: `child-${log.length}` });
  else if (dice < 0.64) begin("mint", () => mint(world));
  else if (dice < 0.85 && late.length > 0) {
    log.push("a late request arrives");
    late.splice(Math.floor(random() * late.length), 1)[0]!();
  } else {
    const minutes = 1 + Math.floor(random() * 20);
    log.push(`${minutes} minutes pass`);
    vi.advanceTimersByTime(minutes * MINUTE);
  }
}

/** What must hold at any moment, whatever is under way. */
async function check(world: World): Promise<void> {
  const { t, fileSystem, stored, ended } = world;
  const disks = new Map<string, string>();
  for (const row of await workspaces(t))
    disks.set(row._id, await workspaceNamespace(row.accountId, row._id));
  // Read at once, and nothing is waited for after: a call under way moves on with each wait.
  const { rows, tokens } = await t.run(async (ctx) => ({
    rows: await ctx.db.query("workspaceConfigs").collect(),
    tokens: await ctx.db.query("workspaceMountTokens").collect(),
  }));
  for (const row of rows) {
    const disk = disks.get(row._id);
    if (row.deletedAt !== undefined || !disk) continue;
    expect(ended).not.toContain(row._id);
    expect([...fileSystem.disks.keys()]).toContain(disk);
    for (const [id, names] of stored)
      if (id === disk || id.startsWith(`${disk}-`))
        expect([...(fileSystem.disks.get(id)?.keys() ?? [])]).toEqual(
          expect.arrayContaining([...names]),
        );
    expect(fileSystem.disks.get(disk)?.has("kept.txt")).toBe(true);
    for (const token of tokens)
      if (token.workspaceId === row._id && token.revokedAt !== undefined)
        expect(fileSystem.settings.get(disk)?.tokensFrom ?? 0).toBeGreaterThan(
          token.createdAt,
        );
  }
  for (const row of rows) if (row.pending === "purging") ended.add(row._id);
}

/** Everything still under way ends; a workspace in the trash is then restored whole. */
async function finish(world: World): Promise<void> {
  const { t, fileSystem, late, log } = world;
  world.random = (): number => 0.5;
  log.push("all ends");
  for (let hour = 0; hour < 8; hour++) {
    for (const arrive of late.splice(0)) arrive();
    for (let step = 0; step < 6; step++) {
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      await turns(6);
    }
  }
  await Promise.all(world.calls);
  await t.finishInProgressScheduledFunctions();
  await check(world);
  const rows = await workspaces(t);
  expect(rows.filter((row) => row.pending)).toEqual([]);
  for (const row of rows.filter((it) => it.deletedAt !== undefined)) {
    const { status } = await call(
      t,
      "POST",
      `/v1/workspaces/${row._id}/undelete`,
    );
    expect(status).toBe(200);
  }
  await check(world);
  const kept = new Set(
    await Promise.all(
      rows.map((row) => workspaceNamespace(row.accountId, row._id)),
    ),
  );
  for (const disk of [...fileSystem.disks.keys(), ...fileSystem.trash.keys()])
    expect(kept).toContain(workspaceDiskBase(disk));
}

async function mint({ t, seeded, random }: World): Promise<void> {
  // Core's clock may be ahead of Convex's, never past what the disk was told.
  const stamp = Date.now() + Math.floor(random() * 3) * 1_000;
  await t.mutation(internal.workspace.mountTokens.create, {
    accountId: seeded.accountId,
    workspaceId: seeded.workspaceId,
    name: "laptop",
    sub: `mt-${stamp}`,
    readOnly: false,
    expiresAt: stamp + 24 * 60 * MINUTE,
    now: stamp,
    actor: { kind: "apiAccountSecret" },
  });
}

/** Mulberry32: the same orders for the same seed. */
function numbers(seed: number): () => number {
  let state = seed;

  return (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;

    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

/** A run writes to a private folder, whose disk is made then, as core does once it is let in. */
async function privateFile(world: World): Promise<string> {
  const { t, seeded, random, log } = world;
  const { accountId, workspaceId } = seeded;
  const admitted = await t.query(internal.runtimeLookups.workspaceConfigById, {
    accountId: accountId,
    workspaceId: workspaceId,
  });
  if (!admitted) return "refused";
  const name = `private-${log.length}.txt`;
  const user = `users/fs-${String(Math.floor(random() * 3)).repeat(40)}`;
  const disk = await fileSystemDisk(
    `${await workspaceNamespace(accountId, workspaceId)}/${user}`,
  );
  await disk.create();
  await disk.write(name, name);
  store(world, disk.id, name);

  return `${name} in ${disk.id}`;
}

async function start(seed: number, random = numbers(seed)): Promise<World> {
  const t = convexTest(schema, modules);
  const fileSystem = stubFileSystem();
  const seeded = await seedWorkspace(t, fileSystem);
  const world: World = {
    t: t,
    seeded: seeded,
    fileSystem: fileSystem,
    random: random,
    late: [],
    stored: new Map(),
    ended: new Set(),
    calls: [],
    log: [],
  };
  const { late, log } = world;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const name = `  ${init?.method ?? "GET"} ${new URL(url).pathname}${new URL(url).search}`;
    const arrive = (): Promise<Response> =>
      fileSystem.handle(new Request(url, init));
    const fate = world.random();
    if (fate < 0.25) {
      log.push(`${name}: late`);
      await new Promise<void>((resolve) => late.push(resolve));
    } else if (fate < 0.3) {
      log.push(`${name}: never arrives`);
      throw new TypeError("connection refused");
    }
    const answer = await arrive();
    if (fate >= 0.9) {
      log.push(`${name}: ${answer.status}, and arrives again later`);
      late.push(() => void arrive());
    } else if (fate >= 0.85) {
      log.push(`${name}: ${answer.status}, which nobody hears`);
      throw new TypeError("connection reset");
    } else log.push(`${name}: ${answer.status}`);

    return answer;
  });

  return world;
}

async function turns(count: number): Promise<void> {
  for (let turn = 0; turn < count; turn++) await vi.advanceTimersByTimeAsync(1);
}

/** To the workspace or to a fork of it, one still being made too. */
async function upload(world: World): Promise<string> {
  const { t, seeded, random, log } = world;
  const rows = await workspaces(t);
  const { _id: id } = rows[Math.floor(random() * rows.length)] ?? {};
  if (!id) return "no workspace";
  const name = `file-${log.length}.txt`;
  const { status } = await call(t, "POST", `/v1/workspaces/${id}/files`, {
    path: name,
    contentBase64: btoa(name),
  });
  if (status === 201)
    store(world, await workspaceNamespace(seeded.accountId, id), name);

  return `${name} in ${id}: ${status}`;
}

function store({ stored }: World, disk: string, name: string): void {
  stored.set(disk, (stored.get(disk) ?? new Set()).add(name));
}

async function workspaces(t: T): Promise<Doc<"workspaceConfigs">[]> {
  return await t.run((ctx) => ctx.db.query("workspaceConfigs").collect());
}
