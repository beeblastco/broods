import { afterAll, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { S3Client } from "../../apps/core/node_modules/@aws-sdk/client-s3";
import { STSClient } from "../../apps/core/node_modules/@aws-sdk/client-sts";
import { ConvexHttpClient } from "../../packages/convex/node_modules/convex/dist/esm/browser/index.js";
import { getFunctionName } from "../../packages/convex/node_modules/convex/dist/esm/server/index.js";
import {
  inSandbox,
  tellNotice,
  withOwed,
  WRITES_LOST_EXIT,
  type SandboxSessions,
} from "../../apps/core/src/harness/sandbox/file-system-session.ts";
import { deleteSaved } from "../../apps/core/src/harness/sandbox/release-drain.ts";
import { WorkspaceUnsavedError } from "../../apps/core/src/harness/sandbox/utils.ts";
import { ClientError } from "../../packages/convex/model/clientError.ts";
import type * as FileSystem from "../../packages/convex/model/fileSystem.ts";
import {
  normalizeFilesystemNamespace,
  workspaceNamespace,
} from "../../packages/convex/model/workspaceRules.ts";
import type * as LegacyImport from "../../packages/convex/workspace/legacyImport.ts";
import type * as CoreImport from "../../apps/core/src/shared/legacy-import.ts";
import type * as Accounts from "../../apps/core/src/accounts/cleanup.ts";
import type * as Integrations from "../../apps/core/src/harness/integrations.ts";
import { Cleanups, LEFT } from "./cutover-cleanup.ts";
import {
  FILE_SYSTEM,
  bucketName,
  World,
  type Bucket,
  type Call,
  type DiskView,
  type Net,
  type ProcName,
} from "./cutover-world.ts";

interface Settings {
  legacy: Bucket;
  platform: Bucket;
  keys: boolean;
  folders: boolean;
}

interface Snapshot {
  calls: (string[] | null)[];
  cleanups: (string[] | null)[];
  trash: string[];
  bucket: string[];
  disks: DiskView[];
}

interface CutoverStep extends Snapshot {
  op: string;
  effects: Record<string, unknown>[];
  id: number;
  proc: ProcName;
  settings: Settings;
  /** None for the cleanup of an account. */
  folder: string | null;
  call: "make" | "mount" | "list" | "write";
  key: string;
  via: ProcName | null;
  net: Net;
  remove: boolean;
  version: number;
  failsAt: number | null;
}

interface CutoverVector {
  kind: "cutover";
  name: string;
  core: Settings;
  convex: Settings;
  world: Snapshot;
  steps: CutoverStep[];
}

interface DrainStep {
  op: "tick" | "command" | "release" | "ended" | "delete";
  effects: string[][];
  since: number | null;
  ms: number;
  inside: boolean;
  end: "saved" | "lost" | "failed" | "silent";
  works: boolean;
  discard: boolean;
  running: boolean;
  leaving: boolean;
  root: boolean;
  sub: boolean;
  canShip: boolean | null;
  fresh: boolean;
  marks: boolean;
  account: boolean;
  owner: boolean;
}

interface DrainVector {
  kind: "drain";
  name: string;
  steps: DrainStep[];
}

interface Proc {
  settings: Settings;
  fileSystem: typeof FileSystem;
  core?: typeof CoreImport;
  convex?: typeof LegacyImport;
  integrations?: typeof Integrations;
  accounts?: typeof Accounts;
}

interface Runs {
  calls: Map<number, Running>;
  cleanups: Map<number, Running>;
}

interface Running extends Call {
  done: Promise<Record<string, unknown>>;
}

type Handler = {
  _handler(ctx: unknown, args: object): Promise<unknown>;
};

const COUNT = process.env.SPEC_CUTOVER_COUNT ?? "200";
const SEED = process.env.SPEC_CUTOVER_SEED ?? "1";
const ACCOUNT = "account1";
const WORKSPACE = "workspace1";
const AGENT_OF_1 = "agent1";
const SOURCE = {
  fileSystem: require.resolve("../../packages/convex/model/fileSystem.ts"),
  core: require.resolve("../../apps/core/src/shared/legacy-import.ts"),
  convex: require.resolve("../../packages/convex/workspace/legacyImport.ts"),
  integrations: require.resolve("../../apps/core/src/harness/integrations.ts"),
  accounts: require.resolve("../../apps/core/src/accounts/cleanup.ts"),
};
const env = {
  ACCOUNT_CONFIG_ENCRYPTION_SECRET: "0".repeat(64),
  AWS_ACCESS_KEY_ID: "test",
  AWS_REGION: "eu-west-1",
  AWS_SECRET_ACCESS_KEY: "test",
  BROODS_AUTH_PROVIDER: "self-host",
  FILE_SYSTEM_ADMIN_SECRET: "test",
  FILE_SYSTEM_URL: FILE_SYSTEM,
  CONVEX_AWS_ROLE_ARN: "arn:aws:iam::1:role/convex",
  CONVEX_DEPLOY_KEY: "test",
  CONVEX_URL: "http://convex.test",
  SANDBOX_MOUNT_ROLE_ARN: "arn:aws:iam::1:role/mount",
};
const NAMESPACE = await workspaceNamespace(ACCOUNT, WORKSPACE);
// The model's `#n`: 1 is the agent the account has, 3 the issue that closes, the others are people
// and agents that went.
const HASHES = new Map<string, string>();
for (const n of [1, 2, 4, 5])
  HASHES.set(
    `#${n}`,
    await normalizeFilesystemNamespace(n === 1 ? AGENT_OF_1 : `other${n}`),
  );
const closer = new Cleanups(ACCOUNT, WORKSPACE);
// Here, as the first load of all that core needs takes longer than a test may.
await import(SOURCE.integrations);
await import(SOURCE.accounts);
HASHES.set("#3", closer.folder().split("/")[1]!);

const before = { env: { ...process.env }, fetch: globalThis.fetch };
Object.assign(process.env, env);
let world = new World(NAMESPACE);
// How the cleanup of a conversation ended that core logged as not through.
let left: string | undefined;
let onFetch = (url: string, init?: RequestInit): Promise<Response> =>
  world.fetch(url, init);
globalThis.fetch = ((url: string, init?: RequestInit) =>
  onFetch(url, init)) as typeof fetch;
const spies = [
  spyOn(S3Client.prototype, "send").mockImplementation(async function (
    this: S3Client,
    command: Parameters<World["s3"]>[0],
  ): Promise<object> {
    const { secretAccessKey } = await this.config.credentials();

    return await world.s3(command, secretAccessKey);
  } as never),
  spyOn(STSClient.prototype, "send").mockImplementation(((
    command: Parameters<World["sts"]>[0],
  ) => world.sts(command)) as never),
  spyOn(console, "error").mockImplementation((): void => {}),
  // Where core's log lines go.
  spyOn(process.stdout, "write").mockImplementation(((line: unknown) => {
    for (const [message, kind] of Object.entries(LEFT))
      if (String(line).includes(message)) left = kind;

    return true;
  }) as never),
  spyOn(Bun, "sleep").mockResolvedValue(),
  spyOn(console, "warn").mockImplementation((): void => {}),
];
afterAll((): void => {
  for (const spy of spies) spy.mockRestore();
  closer.end();
  globalThis.fetch = before.fetch;
  for (const name of Object.keys(process.env))
    if (!(name in before.env)) delete process.env[name];
  Object.assign(process.env, before.env);
});

const lean = spawnSync(
  `${import.meta.dir}/../.lake/build/bin/spec-replay`,
  ["sandbox", "cutover", COUNT, "30", SEED],
  { cwd: `${import.meta.dir}/..`, encoding: "utf8", maxBuffer: 1 << 28 },
);
if (lean.status !== 0) throw new Error(lean.stderr + lean.stdout);
const vectors = lean.stdout
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as CutoverVector | DrainVector);

test.each(vectors.filter((vector) => vector.kind === "cutover"))(
  "the switch: $name",
  async (vector): Promise<void> => {
    await replayCutover(vector);
  },
);

test.failing(
  "G406 status names the folder of an old file three private folders deep",
  async (): Promise<void> => {
    world = new World(NAMESPACE);
    const folder = "agent/#1/users/#2/x/#3";
    world.bucket.set(`${NAMESPACE}/${real(folder)}/file`, 1);
    const both: Settings = {
      legacy: "right",
      platform: "right",
      keys: true,
      folders: true,
    };
    const convex = await startProc("convex", both);
    enter(convex);
    const [effect] = await operate("status", convex.convex!);

    expect([effect?.waiting, effect?.unowned].flat()).toContain(folder);
  },
);

test.each(vectors.filter((vector) => vector.kind === "drain"))(
  "a sandbox's end: $name",
  async (vector): Promise<void> => {
    await replayDrain(vector);
  },
);

async function replayCutover(vector: CutoverVector): Promise<void> {
  world = new World(NAMESPACE);
  for (const object of vector.world.bucket) {
    const [key = "", version] = object.split("@");
    world.bucket.set(`${NAMESPACE}/${real(key)}`, Number(version));
  }
  const procs = {
    core: await startProc("core", vector.core),
    convex: await startProc("convex", vector.convex),
  };
  const runs: Runs = { calls: new Map(), cleanups: new Map() };
  expect(snapshot(runs)).toEqual(sorted(vector.world));
  for (const [at, step] of vector.steps.entries()) {
    const effects = await apply(step, procs, runs);
    const where = `step ${at}, ${step.op}`;
    expect(effects, where).toEqual(step.effects.map(withSortedLists));
    expect(snapshot(runs), where).toEqual(sorted(step));
  }
}

/** One input of the model, done with the real code. */
async function apply(
  step: CutoverStep,
  procs: Record<ProcName, Proc>,
  { calls, cleanups }: Runs,
): Promise<Record<string, unknown>[]> {
  const { convex } = procs;
  const folder = step.folder ?? "";
  const disk = await diskId(folder);
  switch (step.op) {
    case "configure":
      procs[step.proc].settings = step.settings;

      return [];
    case "restart":
      procs[step.proc] = await startProc(step.proc, procs[step.proc].settings);
      for (const [id, call] of calls)
        if (call.proc === step.proc || call.runs === step.proc)
          calls.delete(id);
      if (step.proc === "core") cleanups.clear();

      return [];
    case "begin":
      return calls.has(step.id) ? [] : await begin(step, procs, calls);
    case "answer": {
      const call = calls.get(step.id);

      return call
        ? await drive(call, procs, calls, () => call.answer?.(step.net))
        : [];
    }
    case "cleanup":
      return cleanups.has(step.id) ? [] : await clean(step, procs, cleanups);
    case "message":
      closer.messages += 1;

      return [];
    case "again":
      await world.repeatPurge(disk);

      return [];
    case "sweep": {
      const cleanup = cleanups.get(step.id);

      return cleanup
        ? await drive(cleanup, procs, cleanups, () =>
            cleanup.answer?.(step.net),
          )
        : [];
    }
    case "edit":
      world.edit(disk, inside(folder, step.key), step.remove);

      return [];
    case "copy":
      world.copy(disk);

      return [];
    case "expire": {
      const found = world.disks.get(disk);
      if (found) found.fresh = false;

      return [];
    }
    case "purge":
      world.disks.delete(disk);
      world.trash.delete(disk);

      return [];
    case "oldPut":
      world.bucket.delete(`${NAMESPACE}/${real(step.key)}`);
      world.bucket.set(`${NAMESPACE}/${real(step.key)}`, step.version);

      return [];
    case "oldDelete":
      world.bucket.delete(`${NAMESPACE}/${real(step.key)}`);

      return [];
    case "deleteLate": {
      enter(convex);
      const late = await convex.fileSystem.fileSystemDisk(namespaceOf(folder));
      await late.deleteImportSource().catch(expectRefusal);

      return [];
    }
    default:
      enter(convex);
      world.failsAt = step.failsAt ?? null;

      return await operate(step.op, convex.convex!);
  }
}

/** The runbook's commands: `start`, `status`, `refreshKeys`, `verify` and `deleteSource`. */
async function operate(
  op: string,
  runbook: typeof LegacyImport,
): Promise<Record<string, unknown>[]> {
  const run = async <T>(command: unknown, args = {}): Promise<T> =>
    (await (command as Handler)._handler(actionCtx, args)) as T;
  const workspace = { accountId: ACCOUNT, workspaceId: WORKSPACE };
  try {
    switch (op) {
      case "start": {
        const { done, failed } = await run<{ done: number; failed: unknown[] }>(
          runbook.start,
          workspace,
        );

        return [{ kind: "started", done: done, failed: failed.length }];
      }
      case "status": {
        const { waiting, unowned, disks } = await run<{
          waiting: string[];
          unowned: string[];
          disks: { disk: string }[];
        }>(runbook.status, workspace);
        expect(disks.map(({ disk }) => disk)).toEqual([...world.disks.keys()]);

        return [
          withSortedLists({
            kind: "status",
            waiting: waiting.map(short),
            unowned: unowned.map(short),
          }),
        ];
      }
      case "refreshKeys":
        await run(runbook.refreshKeys);

        return [];
      case "verify": {
        const reports = await run<{ verified: boolean }[]>(
          runbook.verify,
          workspace,
        );

        return [
          { kind: "reports", verified: reports.map((it) => it.verified) },
        ];
      }
      case "deleteSource": {
        const deleted = await run<{ deleted: number }[]>(
          runbook.deleteSource,
          workspace,
        );
        const objects = deleted.reduce((sum, it) => sum + it.deleted, 0);

        return [{ kind: "sourceDeleted", objects: objects }];
      }
      default:
        throw new TypeError(`unknown step ${op}`);
    }
  } catch (error) {
    expectRefusal(error);

    return [{ kind: "operatorRefused" }];
  } finally {
    world.failsAt = null;
  }
}

async function begin(
  step: CutoverStep,
  procs: Record<ProcName, Proc>,
  calls: Map<number, Running>,
): Promise<Record<string, unknown>[]> {
  const call: Running = {
    id: step.id,
    proc: step.proc,
    runs: step.proc,
    done: Promise.resolve({}),
  };
  calls.set(step.id, call);
  enter(procs[step.proc]);
  const folder = step.folder ?? "";
  const disk = await procs[step.proc].fileSystem.fileSystemDisk(
    namespaceOf(folder),
  );
  const make = async (): Promise<void> => {
    call.runs = step.via!;
    enter(procs[call.runs]);
    const maker = procs[call.runs].fileSystem;
    await (await maker.fileSystemDisk(namespaceOf(folder))).create();
    call.runs = step.proc;
    enter(procs[call.runs]);
  };
  const run = async (): Promise<Record<string, unknown>> => {
    if (step.call === "make") {
      await disk.create();

      return { kind: "made", id: step.id };
    }
    if (step.call === "mount") {
      await disk.create();

      return answered(step.id, folder, await sandboxFiles(disk.id));
    }
    if (step.via) await disk.openImport(make);
    if (step.call === "write") {
      await disk.write(inside(folder, step.key), "new");

      return { kind: "wrote", id: step.id };
    }
    const files = await disk.list();

    return answered(
      step.id,
      folder,
      files.map((file) => file.path),
    );
  };

  return await drive(call, procs, calls, (): void => {
    call.done = run().catch((error: unknown) => {
      expectRefusal(error);

      return { kind: "refused", id: step.id };
    });
  });
}

/** Core's own cleanup, from the webhook or the account's delete down to its first request. */
async function clean(
  step: CutoverStep,
  procs: Record<ProcName, Proc>,
  running: Map<number, Running>,
): Promise<Record<string, unknown>[]> {
  const cleanup: Running = {
    id: step.id,
    proc: "core",
    runs: "core",
    done: Promise.resolve({}),
  };
  running.set(step.id, cleanup);
  const { accounts, integrations } = procs.core;
  const run = async (): Promise<Record<string, unknown>> => {
    await (step.folder === null
      ? closer.account(accounts!)
      : closer.conversation(integrations!));

    return { kind: left ?? "cleaned", id: step.id };
  };

  return await drive(cleanup, procs, running, (): void => {
    cleanup.done = run().catch((error: unknown) => {
      expectRefusal(error);

      return { kind: "cleanupFailed", id: step.id };
    });
  });
}

/** Lets one call or cleanup go on to its next request or its end; no other code runs meanwhile. */
async function drive(
  call: Running,
  procs: Record<ProcName, Proc>,
  calls: Map<number, Running>,
  go: () => void,
): Promise<Record<string, unknown>[]> {
  enter(procs[call.runs]);
  left = undefined;
  world.turn = call;
  const arrived = new Promise<undefined>((resolve): void => {
    call.arrived = (): void => resolve(undefined);
  });
  go();
  const effect = await Promise.race([arrived, call.done]);
  world.turn = undefined;
  if (!effect) return [];
  calls.delete(call.id);

  return [effect];
}

/** What a mounted sandbox reads, straight from the file server. */
async function sandboxFiles(id: string): Promise<string[]> {
  const response = await fetch(`${FILE_SYSTEM}/v1/disks/${id}/files?path=`);
  if (!response.ok) throw new Error("injected: the mount fails");
  const { files } = (await response.json()) as { files: { name: string }[] };

  return files.map((file) => file.name);
}

// A process of its own has its own module state, so its modules are loaded again.
async function startProc(name: ProcName, settings: Settings): Promise<Proc> {
  for (const path of Object.values(SOURCE)) delete require.cache[path];
  const proc: Proc = {
    settings: settings,
    fileSystem: (await import(SOURCE.fileSystem)) as typeof FileSystem,
  };
  if (!settings.keys) return proc;
  if (name === "convex")
    return {
      ...proc,
      convex: (await import(SOURCE.convex)) as typeof LegacyImport,
    };
  const core = (await import(SOURCE.core)) as typeof CoreImport;
  // With no platform bucket it does not wait for an operator, and remembers nothing.
  delete process.env.FILESYSTEM_BUCKET_NAME;
  await core.startLegacyImport();

  return {
    ...proc,
    core: core,
    integrations: (await import(SOURCE.integrations)) as typeof Integrations,
    accounts: (await import(SOURCE.accounts)) as typeof Accounts,
  };
}

function enter({ settings }: Proc): void {
  const variables = {
    LEGACY_WORKSPACE_BUCKET: settings.legacy,
    FILESYSTEM_BUCKET_NAME: settings.platform,
  };
  for (const [name, bucket] of Object.entries(variables))
    if (bucket === "unset") delete process.env[name];
    else process.env[name] = bucketName(bucket);
}

const actionCtx = {
  runQuery: async (
    query: Parameters<typeof getFunctionName>[0],
  ): Promise<unknown> => {
    const name = getFunctionName(query);
    switch (name) {
      case "workspace/configs:getById":
        return { _id: WORKSPACE, accountId: ACCOUNT, config: {} };
      case "agent/agents:list":
        return [{ _id: AGENT_OF_1 }];
      case "channel/records:listActive":
        return [{ config: { partition: { alias: "visitors" } } }];
      case "account/budget:get":
        return null;
      case "account/keys:list":
        return [];
      default:
        throw new TypeError(`unexpected query ${name}`);
    }
  },
  scheduler: { runAfter: async (): Promise<void> => {} },
};

function answered(
  id: number,
  folder: string,
  paths: string[],
): Record<string, unknown> {
  const files = paths.map((path) =>
    short(folder ? `${real(folder)}/${path}` : path),
  );

  return { kind: "answered", id: id, files: files.sort() };
}

async function diskId(folder: string): Promise<string> {
  const { fileSystemDiskId } =
    await import("../../packages/convex/model/fileSystem.ts");

  return await fileSystemDiskId(namespaceOf(folder));
}

// A refusal is one the code words itself, an answer of the file server or S3, or a fault injected
// here.
function expectRefusal(error: unknown): void {
  if (error instanceof ClientError) return;
  if (
    !(error instanceof Error) ||
    !/^(?:injected|File server .* failed|S3 could not delete|LEGACY_WORKSPACE_BUCKET needs)/.test(
      error.message,
    )
  )
    throw error;
}

function inside(folder: string, key: string): string {
  return real(folder ? key.slice(folder.length + 1) : key);
}

function namespaceOf(folder: string): string {
  return folder ? `${NAMESPACE}/${real(folder)}` : NAMESPACE;
}

function real(key: string): string {
  return key.replace(/#\d/g, (hash): string => HASHES.get(hash)!);
}

function short(key: string): string {
  return key.replace(
    /fs-[0-9a-f]{40}/g,
    (hash): string =>
      [...HASHES].find(([, value]) => value === hash)?.[0] ?? hash,
  );
}

function snapshot({ calls, cleanups }: Runs): Snapshot {
  return {
    calls: [0, 1, 2].map((id) => calls.get(id)?.waits ?? null),
    cleanups: [0, 1].map((id) => cleanups.get(id)?.waits?.map(short) ?? null),
    trash: [...world.trash.values()]
      .map((label) => short(label.replace(/\/$/, "")))
      .sort(),
    bucket: [...world.bucket]
      .map(
        ([key, version]) =>
          `${short(key.slice(NAMESPACE.length + 1))}@${version}`,
      )
      .sort(),
    disks: world
      .view((label) => short(label.replace(/\/$/, "")))
      .map((disk) => ({
        ...disk,
        files: disk.files.map(short).sort(),
        copied: disk.copied.map(short).sort(),
      })),
  };
}

function sorted(state: Snapshot): Snapshot {
  const { calls, cleanups, trash, bucket, disks } = state;

  return {
    calls: calls,
    cleanups: cleanups,
    trash: [...trash].sort(),
    bucket: [...bucket].sort(),
    disks: disks.map((disk) => ({
      ...disk,
      files: [...disk.files].sort(),
      copied: [...disk.copied].sort(),
    })),
  };
}

// The order of the disks a verify names is compared; that of files and folders says nothing.
function withSortedLists(
  effect: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(effect).map(([name, value]) => [
      name,
      Array.isArray(value) && name !== "verified"
        ? value.map(String).sort()
        : value,
    ]),
  );
}

async function replayDrain(vector: DrainVector): Promise<void> {
  const sandbox = `sandbox-${vector.name}`;
  const start = 2_000_000_000_000;
  let now = start;
  let since: number | null = null;
  let effects: string[][] = [];
  let release: DrainStep | undefined;
  let opened: (() => void) | undefined;
  let removed: ((works: boolean) => void) | undefined;
  let ended: DrainStep["end"] = "saved";
  const realNow = Date.now;
  Date.now = (): number => now;
  const mutation = spyOn(
    ConvexHttpClient.prototype,
    "mutation",
  ).mockImplementation((async (
    reference: Parameters<typeof getFunctionName>[0],
    args: { errorMessage?: string },
  ): Promise<unknown> => {
    const name = getFunctionName(reference);
    if (name === "sandbox/auditEvents:insert") {
      const deleted = args.errorMessage?.startsWith("Deleted with");
      effects.push(["audited", deleted ? "deleted" : "kept"]);

      return null;
    }
    expect(name).toBe("runtime:markSandboxUnsaved");
    if (!release?.marks) throw new Error("injected: Convex is away");
    since ??= now;

    return since;
  }) as never);
  const fetched = onFetch;
  // The disk is gone, or the sandbox's token is.
  onFetch = async (): Promise<Response> => {
    if (release?.canShip === null)
      throw new Error("injected: the file server is away");
    if (release?.canShip === false && !release.fresh)
      return Response.json({ error: "no such disk" }, { status: 404 });

    return Response.json({
      revoked: { subs: release?.canShip ? [] : ["sub", sandbox] },
    });
  };
  const sessions: SandboxSessions = {
    root: "/workspaces",
    shell: async () => ({
      stdout: '{"mounts":[]}',
      stderr: "",
      ...(ended === "silent"
        ? {}
        : {
            exitCode:
              ended === "saved" ? 0 : ended === "lost" ? WRITES_LOST_EXIT : 1,
          }),
    }),
  };
  const drained = async (step: DrainStep): Promise<void> => {
    try {
      await deleteSaved(
        {
          reservationKey: `key-${vector.name}`,
          namespace: NAMESPACE,
          ...(step.discard ? { discard: true } : {}),
          ...(step.root ? { mountRoot: "/workspaces" } : {}),
          ...(step.sub ? { mountSub: "sub" } : {}),
          ...(step.fresh ? { unsavedSince: now } : {}),
          ...(step.account ? { accountId: ACCOUNT } : {}),
        },
        "daytona",
        sandbox,
        step.owner ? "owner" : undefined,
        (start) =>
          new Promise((resolve): void => {
            opened = (): void =>
              resolve(
                !step.leaving && (step.running || start) ? sessions : undefined,
              );
          }),
        () =>
          new Promise((resolve, reject): void => {
            removed = (works): void =>
              works
                ? resolve()
                : reject(new Error("injected: the provider refuses"));
          }),
      );
      effects.push(["deleted"]);
    } catch (error) {
      effects.push(
        error instanceof WorkspaceUnsavedError
          ? ["kept", String(error.since - start)]
          : ["deleteFailed"],
      );
    }
  };
  try {
    for (const [at, step] of vector.steps.entries()) {
      effects = [];
      switch (step.op) {
        case "tick":
          now += step.ms;
          break;
        case "command": {
          let gaveUp = false;
          const closing = opened !== undefined;
          const command = async (): Promise<void> => {
            if (gaveUp) return;
            effects.push(["ran"]);
            if (!closing) since = null;
          };
          // One already inside writes on while the release waits for it.
          if (step.inside && closing) await command();
          else {
            void inSandbox(sandbox, command);
            await settle();
            gaveUp = true;
          }
          break;
        }
        case "release":
          release = step;
          void drained(step);
          break;
        case "ended":
          ended = step.end;
          opened?.();
          opened = undefined;
          break;
        case "delete":
          removed?.(step.works);
          removed = undefined;
          break;
      }
      await settle();
      const { notice } = withOwed<{
        notice?: {
          mount: string;
          id: number;
          text: string;
          workspace?: string;
        };
      }>(NAMESPACE, {});
      if (notice) {
        tellNotice({ notice: notice });
        effects.push(["noticed"]);
      }
      expect(
        { effects: effects, since: since === null ? null : since - start },
        `step ${at}, ${step.op}`,
      ).toEqual({ effects: step.effects, since: step.since });
    }
  } finally {
    Date.now = realNow;
    onFetch = fetched;
    mutation.mockRestore();
  }
}

/** Lets everything that waits on no outside answer run. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 3; turn++)
    await new Promise<void>((resolve): void => {
      setImmediate(resolve);
    });
}
