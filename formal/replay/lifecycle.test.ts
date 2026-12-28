import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { convexTest } from "../../packages/convex/node_modules/convex-test/dist/index.js";
import { ConvexHttpClient } from "../../packages/convex/node_modules/convex/dist/esm/browser/index.js";
import type { FunctionReference } from "../../packages/convex/node_modules/convex/dist/esm-types/server/index.js";
import { handleMountTokensRequest } from "../../apps/core/src/workspace-mount-tokens.ts";
import { internal } from "../../packages/convex/_generated/api.js";
import type { Doc, Id } from "../../packages/convex/_generated/dataModel.ts";
import { sha256Hex } from "../../packages/convex/model/accountSecrets.ts";
import { fileSystemDisk } from "../../packages/convex/model/fileSystem.ts";
import {
  normalizeFilesystemNamespace,
  workspaceNamespace,
} from "../../packages/convex/model/workspaceRules.ts";
import schema from "../../packages/convex/schema.ts";
import {
  ascending,
  CORE,
  FILE_SYSTEM,
  LifecycleWorld,
  modelTime,
  realTime,
  type Call,
  type Message,
} from "./lifecycle-world.ts";

interface Snapshot {
  phase: string;
  fence: number | null;
  calls: number[];
  fast: boolean | null;
  machine: number | null;
  disks: (Record<string, unknown> | null)[];
  tokens: { sub: number; stamp: number; revoked: boolean }[];
  net: Message[];
}

interface Step extends Snapshot {
  op: string;
  id: number;
  now: number;
  disk: number;
  file: number;
  sub: number;
  fast: boolean;
  machine: number;
  message: number;
  effects: Record<string, unknown>[];
}

interface Vector {
  name: string;
  checkpoint: number[] | null;
  world: Snapshot;
  steps: Step[];
}

interface Replay {
  t: ReturnType<typeof convexTest>;
  world: LifecycleWorld;
  accountId: Id<"accounts">;
  workspaceId: Id<"workspaceConfigs">;
  /** Passes and attempts by the model's ids; one stays until the model says it is over. */
  calls: Map<number, Call>;
  revokes: { call: Call; sub: number }[];
  uploads: Upload[];
}

interface Upload {
  call: Call;
  disk: number;
  file: number;
  /** Its caller was told so. */
  isStored?: boolean;
  /** The workspace was live then, or when the request arrived once more. */
  isConfirmed?: boolean;
}

const COUNT = process.env.SPEC_LIFECYCLE_COUNT ?? "150";
const SEED = process.env.SPEC_LIFECYCLE_SEED ?? "1";
const LENGTH = "40";
const SECRET = "bask_lifecycle";
const env = {
  ACCOUNT_CONFIG_ENCRYPTION_SECRET: "0".repeat(64),
  BROODS_ACCOUNT_MANAGE_URL: CORE,
  BROODS_AUTH_PROVIDER: "self-host",
  CONVEX_DEPLOY_KEY: "test",
  CONVEX_URL: "http://convex.test",
  FILE_SYSTEM_ADMIN_SECRET: "test",
  FILE_SYSTEM_PUBLIC_MOUNT_ADDRESS: "tls://mount.test",
  FILE_SYSTEM_TOKEN_SECRET: "test",
  FILE_SYSTEM_URL: FILE_SYSTEM,
  SERVICE_AUTH_SECRET: "test",
};
const modules: Record<string, () => Promise<unknown>> = {};
for (const path of new Bun.Glob("**/*.ts").scanSync({
  cwd: `${import.meta.dir}/../../packages/convex`,
}))
  if (!path.startsWith("tests/"))
    modules[`../${path}`] = (): Promise<unknown> =>
      import(`${import.meta.dir}/../../packages/convex/${path}`);

const lean = spawnSync(
  `${import.meta.dir}/../.lake/build/bin/spec-replay`,
  ["sandbox", "lifecycle", COUNT, LENGTH, SEED],
  { cwd: `${import.meta.dir}/..`, encoding: "utf8", maxBuffer: 1 << 28 },
);
if (lean.status !== 0) throw new Error(lean.stderr + lean.stdout);
const vectors = lean.stdout
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as Vector);

const before = {
  env: { ...process.env },
  fetch: globalThis.fetch,
  setTimeout: globalThis.setTimeout,
};
/** Convex's time, and core's while its code runs: that may be ahead. */
let clock = 0;
let coreClock: number | undefined;
// The server ends a deleted disk's tokens by its own clock too, which the model leaves out.
let isServerTime = false;
let current: Replay;
const spies = [
  spyOn(Date, "now").mockImplementation(() =>
    isServerTime ? 0 : realTime(coreClock ?? clock),
  ),
  spyOn(console, "warn").mockImplementation((): void => {}),
  spyOn(console, "error").mockImplementation((): void => {}),
  // Core asks Convex over HTTP.
  spyOn(ConvexHttpClient.prototype, "query").mockImplementation(((
    ref: FunctionReference<"query">,
    args: Record<string, unknown>,
  ) => inConvex(() => current.t.query(ref, args))) as never),
  spyOn(ConvexHttpClient.prototype, "mutation").mockImplementation(((
    ref: FunctionReference<"mutation">,
    args: Record<string, unknown>,
  ) => inConvex(() => current.t.mutation(ref, args))) as never),
  // Only `applySaves`. Core waits for it where the workspace asks for safe saves; else it is one of
  // the model's own `apply`s, which come at any time.
  spyOn(ConvexHttpClient.prototype, "action").mockImplementation((async (
    ref: FunctionReference<"action">,
    args: Record<string, unknown>,
  ) => {
    const row = await current.t.run((ctx) => ctx.db.get(current.workspaceId));
    const storage = row?.config?.storage as { saves?: string } | undefined;

    return storage?.saves === "fast"
      ? null
      : await inConvex(() => current.t.action(ref, args));
  }) as never),
];

beforeAll(async (): Promise<void> => {
  Object.assign(process.env, env);
  globalThis.fetch = ((url: string, init?: RequestInit) =>
    current.world.fetch(url, init)) as typeof fetch;
  // Nothing Convex schedules runs by itself: the model says when a pass begins or time is up.
  globalThis.setTimeout = ((): number => 0) as never;
  // Loads every module the steps use, which may take longer than one test does.
  await replay(vectors[0]!).catch((): void => {});
}, 120_000);

afterAll((): void => {
  for (const spy of spies) spy.mockRestore();
  globalThis.fetch = before.fetch;
  globalThis.setTimeout = before.setTimeout;
  for (const name of Object.keys(process.env))
    if (!(name in before.env)) delete process.env[name];
  Object.assign(process.env, before.env);
});

test.each(vectors)(
  "a workspace's deletes, restores and forks: $name",
  async (vector): Promise<void> => {
    await replay(vector);
  },
  30_000,
);

async function replay(vector: Vector): Promise<void> {
  clock = 0;
  current = await start(vector);
  expect(await snapshot(current)).toEqual(vector.world);
  for (const [at, step] of vector.steps.entries()) {
    const effects = await apply(current, step);
    const where = `step ${at}, ${step.op}`;
    expect(effects, where).toEqual(step.effects.map(sorted));
    for (const id of current.calls.keys())
      if (!step.calls.includes(id) && current.calls.get(id)?.isOver)
        current.calls.delete(id);
    expect(await snapshot(current), where).toEqual({
      phase: step.phase,
      fence: step.fence,
      calls: step.calls,
      fast: step.fast,
      machine: step.machine,
      disks: step.disks.map((disk) => disk && sorted(disk)),
      tokens: step.tokens,
      net: step.net,
    });
  }
}

/** One input of the model, done with the real code. */
async function apply(
  run: Replay,
  step: Step,
): Promise<Record<string, unknown>[]> {
  const { t, world, accountId, workspaceId, calls } = run;
  const own = { accountId: accountId, workspaceId: workspaceId };
  const call = calls.get(step.id);
  switch (step.op) {
    case "trash":
      clock = step.now;
      await refusable(t.mutation(internal.workspace.configs.trash, own));

      return [];
    case "purge":
      await refusable(t.mutation(internal.workspace.configs.purge, own));

      return [];
    case "pass": {
      const args = await scheduled(run, "purgeDeleted");
      if (!call && step.calls.includes(step.id))
        calls.set(step.id, {
          begin: () =>
            t.action(internal.aws.workspaceFiles.purgeDeleted, args as never),
        });

      return [];
    }
    case "restore":
      if (!call)
        await begin(run, step.id, { isAttempt: true }, () =>
          t.action(internal.aws.workspaceFiles.restore, own),
        );

      return [];
    // A pass has the names of the disks a step before it does something with them.
    case "look":
      await beginPass(run, call);

      return [];
    case "stop":
      return await endMachine(run, call);
    case "choose":
      await refusable(
        t.mutation(internal.workspace.configs.update, {
          ...own,
          config: {
            storage: { provider: "s3", saves: step.fast ? "fast" : "safe" },
          },
        }),
      );

      return [];
    case "apply": {
      const apply: Call = {};
      await turn(world, apply, () =>
        follow(apply, () =>
          t.action(internal.aws.workspaceFiles.applySaves, {
            ...own,
            disk: world.disks[step.disk]!,
          }),
        ),
      );

      return [];
    }
    case "reserve":
      if (!(await machineRow(run)) && (await isAdmitted(run)))
        await reserve(run, step.machine);

      return [];
    case "release":
      await release(run);

      return [];
    case "list":
      if (!(await machineRow(run))) await beginPass(run, call);
      if (call?.list && !call.answer) call.answer = await call.list();
      if (call?.list && call.isAttempt) await goOn(world, call);

      return [];
    case "claim":
      if (call?.list && call.answer) await goOn(world, call);

      return [];
    case "publish":
      if (call?.answer?.ok) await goOn(world, call);

      return [];
    case "abandon":
      if (call?.isAttempt)
        await goOn(
          world,
          call,
          call.refusal ?? new TypeError("connection reset"),
        );

      return [];
    case "drop":
      if (call) await goOn(world, call, new Response(null, { status: 204 }));

      return [];
    case "expire":
      await t.mutation(
        internal.workspace.configs.expireTrashed,
        (await scheduled(run, "expireTrashed")) as never,
      );

      return [];
    case "serverExpire": {
      const disk = world.disks[step.disk]!;
      if (step.disks[step.disk] === null && world.server.trash.delete(disk))
        world.server.settings.delete(disk);

      return [];
    }
    case "upload":
      await upload(run, step);

      return [];
    case "read":
      return await read(run, step.disk);
    case "mint": {
      coreClock = step.now;
      const minted = await mountTokens(run, "POST", "");
      coreClock = undefined;
      if (minted.status === 201)
        world.sessions.set((await tokenRows(run)).at(-1)!.sub, step.sub);

      return [];
    }
    case "revoke": {
      const token = await tokenRow(run, step.sub);
      const revoke: Call = {};
      if (!token) return [];
      run.revokes.push({ call: revoke, sub: step.sub });
      await turn(world, revoke, () =>
        follow(revoke, () => mountTokens(run, "DELETE", `/${token._id}`)),
      );

      return [];
    }
    case "mark":
      for (const revoke of run.revokes)
        if (revoke.sub === step.sub && revoke.call.answer)
          await goOn(world, revoke.call);

      return [];
    case "deliver":
      return await deliver(run, step.message);
    default:
      throw new Error(`no such input: ${step.op}`);
  }
}

async function begin(
  { world, calls }: Replay,
  id: number,
  call: Call,
  work: () => Promise<unknown>,
): Promise<void> {
  calls.set(id, call);
  await turn(world, call, () => follow(call, work));
}

/** A pass runs until it waits for core or for the file server. */
async function beginPass(
  { world }: Replay,
  call: Call | undefined,
): Promise<void> {
  if (!call?.begin) return;
  const { begin: work } = call;
  call.begin = undefined;
  await turn(world, call, () => follow(call, work));
}

/** Core takes the request of a pass: it ends what has the key, or only the named machine. */
async function endMachine(
  run: Replay,
  call: Call | undefined,
): Promise<Record<string, unknown>[]> {
  if (!call?.ends) return [];
  const { reservationKey, externalId } = call.ends;
  call.ends = undefined;
  const row = await machineRow(run);
  const isMeant =
    row?.reservationKey === reservationKey &&
    (externalId === undefined || row.externalId === externalId);
  if (isMeant) await release(run);
  await goOn(run.world, call, Response.json({ status: "terminated" }));

  return isMeant ? [{ kind: "stopped", machine: Number(row.externalId) }] : [];
}

/** The nth request arrives; an upload its caller now hears about is confirmed while it is live. */
async function deliver(
  run: Replay,
  index: number,
): Promise<Record<string, unknown>[]> {
  const { t, world, workspaceId } = run;
  isServerTime = true;
  const isDone = await world.arrive(index);
  isServerTime = false;
  const { kind, disk, file } = world.net[index]?.message ?? {};
  const upload = run.uploads.find((it) => it.file === file);
  if (!upload || kind !== "put") return [];
  await goOn(world, upload.call);
  const row = await t.run((ctx) => ctx.db.get(workspaceId));
  if (!isDone || !upload.isStored || !row || row.deletedAt !== undefined)
    return [];
  if (upload.isConfirmed) return [];
  upload.isConfirmed = true;

  return [{ kind: "confirmed", disk: disk, file: file }];
}

/** Lets a call hear an answer, the server's own when none is given, and go on. */
async function goOn(
  world: LifecycleWorld,
  call: Call,
  answer: Response | Error | undefined = call.answer,
): Promise<void> {
  if (call.isOver || !answer) return;
  const { goOn: hear } = call;
  await turn(world, call, () => hear?.(answer));
}

/** The route's own answer, as the workspace's account. */
async function mountTokens(
  { workspaceId }: Replay,
  method: string,
  path: string,
): Promise<Response> {
  return await handleMountTokensRequest(
    new Request(
      `http://core.test/v1/workspaces/${workspaceId}/mount-tokens${path}`,
      { method: method, headers: { Authorization: `Bearer ${SECRET}` } },
    ),
    "{}",
  );
}

/** What the files route shows of a disk that is there. */
async function read(
  { t, world, workspaceId }: Replay,
  disk: number,
): Promise<Record<string, unknown>[]> {
  if (!world.slot(disk)) return [];
  const folder = disk === 0 ? "" : `${await privateFolder()}/`;
  const response = await t.fetch(
    `/v1/workspaces/${workspaceId}/files?delimiter=/&prefix=${encodeURIComponent(folder)}`,
    { headers: { Authorization: `Bearer ${SECRET}` } },
  );
  if (response.status !== 200) return [];
  const { files } = (await response.json()) as { files: { name: string }[] };

  return [
    {
      kind: "shown",
      disk: disk,
      files: files
        .filter((file) => /^f\d+$/.test(file.name))
        .map((file) => Number(file.name.slice(1)))
        .sort(ascending),
    },
  ];
}

async function inConvex<Answer>(work: () => Promise<Answer>): Promise<Answer> {
  const core = coreClock;
  coreClock = undefined;
  try {
    return await work();
  } finally {
    coreClock = core;
  }
}

/** Whether core lets a run into the workspace. */
async function isAdmitted({
  t,
  accountId,
  workspaceId,
}: Replay): Promise<boolean> {
  const workspace = await t.query(internal.runtimeLookups.workspaceConfigById, {
    accountId: accountId,
    workspaceId: workspaceId,
  });

  return Boolean(workspace);
}

async function machineRow({
  t,
}: Replay): Promise<Doc<"sandboxInstances"> | null> {
  return await t.run((ctx) => ctx.db.query("sandboxInstances").first());
}

/** A user may ask for what the workspace cannot do now; any other failure is a fault. */
async function refusable(work: Promise<unknown>): Promise<void> {
  await work.catch((error: unknown): void => {
    if (!/Workspace not found|Workspace config does not/.test(String(error)))
      throw error;
  });
}

async function release(run: Replay): Promise<void> {
  const row = await machineRow(run);
  if (row) await run.t.run((ctx) => ctx.db.delete(row._id));
}

/** The workspace's sandbox, always under its one key. */
async function reserve(run: Replay, machine: number): Promise<void> {
  const { t, accountId, workspaceId } = run;
  const namespace = await workspaceNamespace(accountId, workspaceId);
  await t.run(async (ctx) => {
    const now = Date.now();
    const configs = await ctx.db.query("sandboxConfigs").collect();
    const configId =
      configs[0]?._id ??
      (await ctx.db.insert("sandboxConfigs", {
        accountId: accountId,
        name: "sandbox",
        managedBy: "api",
        createdAt: now,
        updatedAt: now,
      }));
    await ctx.db.insert("sandboxInstances", {
      accountId: accountId,
      provider: "lambda",
      reservationKey: `${namespace}@${configId}`,
      sandboxConfigId: configId,
      externalId: String(machine),
      name: "sandbox",
      status: "running",
      specs: { vcpu: 1, memoryMb: 1024, storageGb: 1 },
      createdAt: now,
      lastUsedAt: now,
    });
  });
}

/** The arguments of the job of that name for the newest state: an older pass schedules its own. */
async function scheduled(
  { t }: Replay,
  name: string,
): Promise<Record<string, unknown>> {
  const jobs = await t.run((ctx) =>
    ctx.db.system.query("_scheduled_functions").collect(),
  );

  return jobs
    .filter((job) => job.name.endsWith(`:${name}`))
    .map((job) => job.args[0] as { fence: number })
    .reduce((newest, args) => (args.fence < newest.fence ? newest : args), {
      fence: 0,
    });
}

async function snapshot(run: Replay): Promise<Snapshot> {
  const { t, world, workspaceId, calls } = run;
  const row = await t.run((ctx) => ctx.db.get(workspaceId));
  const machine = await machineRow(run);
  if (row?.fence !== undefined) world.fences.add(row.fence);
  const { storage } = (row?.config ?? {}) as { storage?: { saves?: string } };

  return {
    phase: !row
      ? "none"
      : (row.pending ?? (row.deletedAt === undefined ? "live" : "trash")),
    fence: row ? world.count(row.fence ?? 0) : null,
    // A purge pass that waits for its last answer is over for the model.
    calls: [...calls]
      .filter(
        ([, call]) => call.isAttempt || call.begin || call.ends || call.list,
      )
      .map(([id]) => id)
      .sort(ascending),
    fast: row ? storage?.saves === "fast" : null,
    machine: machine && Number(machine.externalId),
    disks: [0, 1].map((disk) => world.slot(disk)),
    tokens: (await tokenRows(run))
      .map((token) => ({
        sub: world.sessions.get(token.sub)!,
        stamp: modelTime(token.createdAt),
        revoked: token.revokedAt !== undefined,
      }))
      .reverse(),
    net: world.net.map(({ message }) =>
      message.fence === undefined
        ? message
        : { ...message, fence: world.count(message.fence) },
    ),
  };
}

/** Lists sorted, as the server names files and sessions in an order of its own. */
function sorted(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(fields).map(([name, value]) => [
      name,
      Array.isArray(value) ? (value as number[]).toSorted(ascending) : value,
    ]),
  );
}

/** One workspace of one account, or a fork of it whose branch request was just sent. */
async function start(vector: Vector): Promise<Replay> {
  const t = convexTest(schema, modules);
  const world = new LifecycleWorld();
  const accountId = await t.run(async (ctx): Promise<Id<"accounts">> => {
    const now = Date.now();
    const orgId = await ctx.db.insert("orgs", {
      name: "lifecycle",
      slug: "lifecycle",
      ownerAuthId: "auth_owner",
      plan: "free",
      createdAt: now,
    });

    return await ctx.db.insert("accounts", {
      orgId: orgId,
      username: "lifecycle",
      secretHash: await sha256Hex(SECRET),
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
  });
  const first = await t.mutation(internal.workspace.configs.create, {
    accountId: accountId,
    name: "docs",
    config: {},
  });
  const run: Replay = {
    t: t,
    world: world,
    accountId: accountId,
    workspaceId: first,
    calls: new Map(),
    revokes: [],
    uploads: [],
  };
  current = run;
  if (vector.checkpoint) {
    const source = await workspaceNamespace(accountId, first);
    const files = new Map(
      vector.checkpoint.map((file) => [`f${file}`, new Uint8Array()]),
    );
    world.server.disks.set(source, new Map());
    world.server.settings.set(source, {
      snapshots: new Map([["v1", files]]),
      revokedSubs: [],
    });
    await begin(run, 0, { isAttempt: true }, () =>
      t.fetch(`/v1/workspaces/${first}/checkpoints/v1/fork`, {
        method: "POST",
        headers: { Authorization: `Bearer ${SECRET}` },
        body: "{}",
      }),
    );
    const rows = await t.run((ctx) =>
      ctx.db.query("workspaceConfigs").collect(),
    );
    run.workspaceId = rows.at(-1)!._id;
  }
  const namespace = await workspaceNamespace(accountId, run.workspaceId);
  for (const path of [namespace, `${namespace}/${await privateFolder()}`])
    world.disks.push((await fileSystemDisk(path)).id);

  return run;
}

async function privateFolder(): Promise<string> {
  return `users/${await normalizeFilesystemNamespace("someone")}`;
}

async function tokenRow(
  run: Replay,
  sub: number,
): Promise<Doc<"workspaceMountTokens"> | undefined> {
  return (await tokenRows(run)).find(
    (row) => run.world.sessions.get(row.sub) === sub,
  );
}

async function tokenRows({
  t,
}: Replay): Promise<Doc<"workspaceMountTokens">[]> {
  return await t.run((ctx) => ctx.db.query("workspaceMountTokens").collect());
}

/** Runs a call's code until it waits on the file server or is over. */
async function turn(
  world: LifecycleWorld,
  call: Call,
  work: () => unknown,
): Promise<void> {
  const arrived = new Promise<void>((resolve) => {
    call.arrived = resolve;
  });
  world.turn = call;
  work();
  await arrived;
  world.turn = undefined;
}

/**
 * A run is let in, makes the disk and writes one file, as core does. It holds the setting for fast
 * saves, whatever the workspace asks for now.
 */
async function upload(run: Replay, step: Step): Promise<void> {
  const { world, accountId, workspaceId } = run;
  if (!(await isAdmitted(run))) return;
  const namespace = await workspaceNamespace(accountId, workspaceId);
  const folder = step.disk === 0 ? "" : `/${await privateFolder()}`;
  const upload: Upload = { call: {}, disk: step.disk, file: step.file };
  run.uploads.push(upload);
  await turn(world, upload.call, () =>
    follow(upload.call, async (): Promise<void> => {
      const disk = await fileSystemDisk(namespace + folder, undefined, {
        saves: { asked: "fast", apply: async (): Promise<void> => {} },
      });
      await disk.create();
      await disk.write(`f${step.file}`, "");
      upload.isStored = true;
    }),
  );
}

/** Starts a call's code; its end lets the turn go. */
function follow(call: Call, work: () => Promise<unknown>): void {
  void work()
    .catch((): void => {})
    .finally((): void => {
      call.isOver = true;
      call.arrived?.();
    });
}
