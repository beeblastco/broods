/// <reference types="vite/client" />

// When a save counts, `storage.saves`, from every place that sets it to the disks it is for.

import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { FakeFileSystemServer } from "../../../apps/core/tests/helpers/fake-file-system";
import type { MutationCtx } from "../_generated/server";
import type { CliResource } from "../model/cliSync";
import { syncWorkspaceResources } from "../model/cliSyncResources";
import { diskSettings } from "../model/diskSettings";
import { fileSystemDisk } from "../model/fileSystem";
import schema from "../schema";
import {
  call,
  fork,
  seedWorkspace,
  stubFileSystem,
  type Seeded,
  type T,
} from "./workspaces.helper";

// The fake timers replace the global one.
const realImmediate = setImmediate;
const modules = import.meta.glob("../**/*.ts");
const FAST = { storage: { provider: "s3", saves: "fast" } };
const SAFE = { storage: { provider: "s3", saves: "safe" } };

let fileSystem: FakeFileSystemServer;
let t: T;
let seeded: Seeded;
let path: string;

beforeEach(async () => {
  vi.useFakeTimers();
  t = convexTest(schema, modules);
  fileSystem = stubFileSystem();
  seeded = await seedWorkspace(t, fileSystem);
  path = `/v1/workspaces/${seeded.workspaceId}`;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("a new workspace's saves count once they are in the bucket, unless it says fast", async () => {
  for (const [name, config, ack] of [
    ["plain", undefined, "store"],
    ["named", SAFE, "store"],
    ["quick", FAST, "local"],
  ] as const) {
    const made = await call(t, "POST", "/v1/workspaces", {
      name: name,
      ...(config ? { config: config } : {}),
    });
    const { workspaceId } = made.body as { workspaceId: string };
    const before = new Set(fileSystem.disks.keys());
    await call(t, "POST", `/v1/workspaces/${workspaceId}/files`, {
      path: "a.txt",
      contentBase64: "",
    });
    await vi.advanceTimersByTimeAsync(1);
    await t.finishInProgressScheduledFunctions();
    const disk = [...fileSystem.disks.keys()].find((id) => !before.has(id));

    expect([name, fileSystem.settings.get(disk!)?.ack]).toEqual([name, ack]);
  }
});

test.each<[string, (config: unknown) => Promise<unknown>]>([
  ["by the API", (config) => call(t, "PATCH", path, { config: config })],
  [
    "by a deploy",
    (config) =>
      t.run(async (ctx) => {
        await syncWorkspaceResources(
          ctx as MutationCtx,
          seeded.accountId,
          seeded.projectId,
          seeded.stageId,
          [{ kind: "workspace", name: "docs", config: config } as CliResource],
        );
      }),
  ],
])(
  "a change %s reaches the disks a live workspace has, private folders too, both ways",
  async (_name, change) => {
    const folder = await fileSystemDisk(
      `${seeded.disk}/users/fs-${"1".repeat(40)}`,
    );
    await folder.create();
    const acks = async (): Promise<unknown[]> => {
      await vi.advanceTimersByTimeAsync(1);
      await t.finishInProgressScheduledFunctions();

      return [seeded.disk, folder.id].map(
        (id) => fileSystem.settings.get(id)?.ack,
      );
    };

    await change(FAST);
    expect(await acks()).toEqual(["local", "local"]);
    await change(SAFE);
    expect(await acks()).toEqual(["store", "store"]);
  },
);

test("a caller that still has the old `fast` makes no disk of a now safe workspace fast, nor turns one back", async () => {
  await call(t, "PATCH", path, { config: FAST });
  await vi.advanceTimersByTimeAsync(1);
  await t.finishInProgressScheduledFunctions();
  await call(t, "PATCH", path, { config: SAFE });
  await vi.advanceTimersByTimeAsync(1);
  await t.finishInProgressScheduledFunctions();
  const ref = {
    accountId: seeded.accountId,
    workspaceId: seeded.workspaceId,
  };
  const made = `${seeded.disk}/users/fs-${"2".repeat(40)}`;
  const ids = await t.action(async (ctx) => {
    const ids: string[] = [];
    for (const namespace of [seeded.disk, made]) {
      const disk = await fileSystemDisk(
        namespace,
        undefined,
        diskSettings(ctx, ref, { saves: "fast" }),
      );
      await disk.create();
      ids.push(disk.id);
    }

    return ids;
  });
  await vi.advanceTimersByTimeAsync(60_000);
  await t.finishInProgressScheduledFunctions();

  expect(ids.map((id) => fileSystem.settings.get(id)?.ack)).toEqual([
    "store",
    "store",
  ]);
});

test("a disk that never heard of a change to safe saves is safe from its next use", async () => {
  const ref = {
    accountId: seeded.accountId,
    workspaceId: seeded.workspaceId,
  };
  const settings = fileSystem.settings.get(seeded.disk)!;
  settings.ack = "local";
  await t.action(async (ctx) => {
    const disk = await fileSystemDisk(
      seeded.disk,
      undefined,
      diskSettings(ctx, ref, undefined),
    );
    await disk.create();
  });
  await vi.advanceTimersByTimeAsync(1);
  await t.finishInProgressScheduledFunctions();

  expect(fileSystem.settings.get(seeded.disk)?.ack).toBe("store");
});

test("a fork saves as its workspace does", async () => {
  await call(t, "PATCH", path, { config: FAST });
  const { workspace } = (await call(t, "POST", fork(seeded), {})).body as {
    workspace: { workspaceId: string };
  };
  const disk = [...fileSystem.disks.keys()].find((id) => id !== seeded.disk);

  expect(workspace.workspaceId).toBeTruthy();
  expect(fileSystem.settings.get(disk!)?.ack).toBe("local");
});

test("a change the file server does not take is tried again until it does", async () => {
  let isDown = true;
  const patches: string[] = [];
  fileSystem.before = (method, at): Response | undefined => {
    if (method === "PATCH") patches.push(at);

    return method === "PATCH" && isDown
      ? Response.json({ error: "no" }, { status: 500 })
      : undefined;
  };
  const ack = (): unknown => fileSystem.settings.get(seeded.disk)?.ack;
  const wait = async (ms: number): Promise<void> => {
    await vi.advanceTimersByTimeAsync(ms);
    await t.finishInProgressScheduledFunctions();
  };
  await call(t, "PATCH", path, { config: FAST });
  await wait(1);
  expect(ack()).not.toBe("local");
  isDown = false;
  await wait(60_000);
  expect(ack()).toBe("local");

  const { length } = patches;
  await wait(24 * 60 * 60 * 1000);
  expect(patches).toHaveLength(length);
});

test("a change that lands after a later one is put right", async () => {
  const acks: unknown[] = [];
  let arrive = (): void => {};
  const handle = fileSystem.handle.bind(fileSystem);
  fileSystem.handle = async (request) => {
    if (request.method !== "PATCH") return await handle(request);
    acks.push(((await request.clone().json()) as { ack: string }).ack);
    if (acks.length === 1)
      await new Promise<void>((resolve) => {
        arrive = resolve;
      });

    return await handle(request);
  };
  const sent = async (count: number): Promise<void> => {
    for (let at = 0; at < 20_000 && acks.length < count; at += 1) {
      await vi.advanceTimersByTimeAsync(1);
      await new Promise((resolve): void => {
        realImmediate(resolve);
      });
    }
  };
  await call(t, "PATCH", path, { config: FAST });
  await sent(1);
  await call(t, "PATCH", path, { config: SAFE });
  await sent(2);
  expect(acks).toEqual(["local", "store"]);
  arrive();
  await vi.advanceTimersByTimeAsync(60_000);
  await t.finishInProgressScheduledFunctions();

  expect(fileSystem.settings.get(seeded.disk)?.ack).toBe("store");
});
