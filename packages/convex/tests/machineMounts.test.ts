/// <reference types="vite/client" />

import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  fakeFileSystemServer,
  type FakeFileSystemServer,
} from "../../../apps/core/tests/helpers/fake-file-system";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");
const DISKS = [`fs-${"a".repeat(40)}`, `fs-${"b".repeat(40)}`] as const;

type T = ReturnType<typeof convexTest>;

interface Daemon {
  accountId: Id<"accounts">;
  sandboxConfigId: Id<"sandboxConfigs">;
  connectionId: string;
  instance?: string;
}

let fileSystem: FakeFileSystemServer;

beforeEach(() => {
  vi.useFakeTimers();
  fileSystem = fakeFileSystemServer();
  for (const disk of DISKS) fileSystem.disks.set(disk, new Map());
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
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("one daemon keeps its session over reconnects and core restarts, and another daemon ends it", async () => {
  const { t, daemon } = await seed();
  const sub = await open(t, daemon, DISKS[0]);
  const back = { ...daemon, connectionId: "after-restart" };
  await connect(t, back);
  expect(await open(t, back, DISKS[1])).toBe(sub);
  await t.mutation(internal.sandbox.machines.disconnected, back);
  await settle(t);
  expect(revoked()).toEqual([[], []]);

  await connect(t, { ...daemon, connectionId: "other", instance: "two" });
  await settle(t);

  expect(revoked()).toEqual([[sub], [sub]]);
  expect(
    await open(t, { ...daemon, connectionId: "other", instance: "two" }),
  ).not.toBe(sub);
});

test("a daemon that sends no instance keeps its session for one connection only", async () => {
  const { t, daemon } = await seed();
  const old = { ...daemon, instance: undefined };
  const sub = await open(t, old);
  // The connect is a mirror and may land after the first mount.
  await connect(t, old);
  expect(await open(t, old)).toBe(sub);
  await connect(t, { ...old, connectionId: "next" });
  await settle(t);

  expect(revoked()[0]).toEqual([sub]);
});

test("removing the sandbox record or refusing the daemon revokes with no socket in core, and retries while the file server is down", async () => {
  const { t, daemon } = await seed();
  const first = await open(t, daemon);
  await t.mutation(internal.sandbox.machineMounts.end, {
    ...daemon,
    connectionId: "stranger",
    instance: "stranger",
  });
  await settle(t);
  expect(revoked()[0]).toEqual([]);
  await t.mutation(internal.sandbox.machineMounts.end, {
    ...daemon,
    connectionId: "reconnected",
  });
  await settle(t);
  expect(revoked()[0]).toEqual([first]);

  const second = await open(t, daemon);
  let refusals = 2;
  fileSystem.before = (_method, path): Response | undefined =>
    path.endsWith("/revoke") && refusals-- > 0
      ? new Response(null, { status: 502 })
      : undefined;
  await t.mutation(internal.sandbox.configs.remove, {
    accountId: daemon.accountId,
    sandboxId: daemon.sandboxConfigId,
  });
  await settle(t);

  expect(revoked()[0]).toEqual([first, second]);
  expect(await t.run((ctx) => ctx.db.query("machineMounts").collect())).toEqual(
    [],
  );
});

test("a revoke core could not make is tried again until the file server answers", async () => {
  const { t } = await seed();
  let refusals = 2;
  fileSystem.before = (_method, path): Response | undefined =>
    path.endsWith("/revoke") && refusals-- > 0
      ? new Response(null, { status: 502 })
      : undefined;
  await t.mutation(internal.sandbox.machineMounts.revokeLater, {
    sub: "sbx-1",
    namespace: DISKS[0],
  });
  await settle(t);

  expect(revoked()[0]).toEqual(["sbx-1"]);
});

function connect(t: T, daemon: Daemon): Promise<null> {
  return t.mutation(internal.sandbox.machines.connected, {
    ...daemon,
    computer: false,
    mcp: [],
  });
}

function open(
  t: T,
  daemon: Daemon,
  namespace: string = DISKS[0],
): Promise<string> {
  return t.mutation(internal.sandbox.machineMounts.open, {
    ...daemon,
    namespace: namespace,
  });
}

function revoked(): (string[] | undefined)[] {
  return DISKS.map((disk) => fileSystem.settings.get(disk)?.revokedSubs ?? []);
}

async function seed(): Promise<{ t: T; daemon: Daemon }> {
  const t = convexTest(schema, modules);
  const now = Date.now();
  const ids = await t.run(async (ctx) => {
    const accountId = await ctx.db.insert("accounts", {
      orgId: "org",
      username: "machine",
      secretHash: "hash-machine-mounts",
      status: "active" as const,
      createdAt: now,
      updatedAt: now,
    });
    const sandboxConfigId = await ctx.db.insert("sandboxConfigs", {
      accountId: accountId,
      name: "my-mac",
      createdAt: now,
      updatedAt: now,
    });

    return { accountId: accountId, sandboxConfigId: sandboxConfigId };
  });

  return {
    t: t,
    daemon: { ...ids, connectionId: "first", instance: "one" },
  };
}

function settle(t: T): Promise<void> {
  return t.finishAllScheduledFunctions(() => vi.runAllTimers());
}
