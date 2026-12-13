import { afterAll, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as providers from "../../packages/convex/model/sandboxProviders.ts";
import {
  toWorkspaceRelative,
  computerSandboxTarget,
  resolveAgentSandbox,
} from "../../apps/core/src/harness/tools/filesystem-utils.ts";
import type {
  ResolvedAgentSandbox,
  ResolvedWorkspace,
} from "../../apps/core/src/shared/workspaces.ts";
import {
  parseCoreFrame,
  parseDaemonFrame,
} from "../../apps/core/src/shared/machine-socket.ts";
import { launchScript } from "../../apps/core/src/harness/sandbox/jobs.ts";

const realFetch = globalThis.fetch;
globalThis.fetch = (() => {
  throw new Error("unstubbed network call");
}) as typeof fetch;
afterAll((): void => {
  globalThis.fetch = realFetch;
});

type Provider = (typeof providers.SANDBOX_PROVIDERS)[number];
type Vector =
  | {
      kind: "provider";
      provider: Provider;
      holds: boolean;
      capabilities: boolean[];
    }
  | { kind: "path"; path: string; expected: string | null }
  | {
      kind: "computer";
      attached: number[];
      requested: number | null;
      expected: number | null;
    }
  | {
      kind: "bash";
      attached: number[];
      mounted: boolean;
      requested: number | null;
      expected: number | null;
    }
  | {
      kind: "cleanup";
      retained: boolean;
      kept: boolean;
      take: boolean;
      first: boolean[];
      second: boolean[];
      row: boolean;
      mirror: boolean;
      physical: boolean;
    }
  | {
      kind: "hello";
      occupied: boolean;
      previous: string | null;
      incoming: string | null;
      force: boolean;
      expected: boolean;
    };

const lean = spawnSync(
  `${import.meta.dir}/../.lake/build/bin/spec-replay`,
  ["sandbox"],
  {
    cwd: `${import.meta.dir}/..`,
    encoding: "utf8",
    maxBuffer: 1 << 22,
  },
);
if (lean.status !== 0) throw new Error(lean.stderr + lean.stdout);
const vectors = lean.stdout
  .trim()
  .split("\n")
  .map((line): Vector => JSON.parse(line) as Vector);

test.each(vectors)("Lean vector %# $kind", async (vector): Promise<void> => {
  if (vector.kind === "hello") {
    const { machineWebSocketHandler } =
      await import("../../apps/core/src/harness/sandbox/machine-executor.ts");
    const { setStorageForTests } =
      await import("../../apps/core/src/shared/storage.ts");
    type Socket = Parameters<
      NonNullable<typeof machineWebSocketHandler.message>
    >[0];
    const codes: number[] = [];
    let ready = false;
    const socket = (track: boolean): Socket =>
      ({
        data: { accountId: "offline-account" },
        close: (code: number): void => {
          if (track) codes.push(code);
        },
        send: (): number => {
          if (track) ready = true;
          return 1;
        },
      }) as unknown as Socket;
    const first = socket(false);
    const second = socket(true);
    setStorageForTests({
      sandboxConfigs: {
        list: async (): Promise<unknown[]> => [
          {
            name: "machine",
            sandboxId: "offline-machine",
            config: { provider: "machine" },
          },
        ],
      },
      machineConnections: {
        connected: async (): Promise<void> => {},
        disconnected: async (): Promise<void> => {},
      },
      machineKeys: { registered: async (): Promise<boolean> => false },
      auditLedger: { append: async (): Promise<void> => {} },
    } as unknown as Parameters<typeof setStorageForTests>[0]);
    const send = async (
      sock: Socket,
      instance: string | null,
      force: boolean,
    ): Promise<void> => {
      void machineWebSocketHandler.message(
        sock,
        JSON.stringify({
          type: "hello",
          sandbox: "machine",
          ...(instance === null ? {} : { instance: instance }),
          force: force,
        }),
      );
      await new Promise<void>((resolve): void => {
        setImmediate(resolve);
      });
    };
    try {
      if (vector.occupied) await send(first, vector.previous, false);
      await send(second, vector.incoming, vector.force);
      expect(ready).toBe(vector.expected);
      expect(codes).toEqual(vector.expected ? [] : [4423]);
    } finally {
      void machineWebSocketHandler.close?.(first, 1000, "done");
      void machineWebSocketHandler.close?.(second, 1000, "done");
      await new Promise<void>((resolve): void => {
        setImmediate(resolve);
      });
      setStorageForTests(null);
    }
    return;
  }
  if (vector.kind === "cleanup") {
    await replayCleanup(vector);
    return;
  }
  if (vector.kind === "computer") {
    const picked = computerSandboxTarget(
      vector.attached.map(attachedSandbox),
      vector.requested === null ? undefined : `s${vector.requested}`,
    );
    expect(picked?.name ?? null).toBe(
      vector.expected === null ? null : `s${vector.expected}`,
    );
    return;
  }
  if (vector.kind === "bash") {
    replayBash(vector);
    return;
  }
  if (vector.kind === "path") {
    if (vector.expected === null)
      expect(() => toWorkspaceRelative(vector.path)).toThrow();
    else expect(toWorkspaceRelative(vector.path)).toBe(vector.expected);
    return;
  }
  expect(providers.sandboxHoldsWorkspace({ provider: vector.provider })).toBe(
    vector.holds,
  );
  expect([
    providers.STATELESS_SANDBOX_PROVIDERS.has(vector.provider),
    providers.PLATFORM_WORKER_SANDBOX_PROVIDERS.has(vector.provider),
    providers.SNAPSHOT_SANDBOX_PROVIDERS.has(vector.provider),
    providers.SHELL_ONLY_SANDBOX_PROVIDERS.has(vector.provider),
    providers.SUSPEND_SANDBOX_PROVIDERS.has(vector.provider),
    providers.LIVE_TERMINAL_SANDBOX_PROVIDERS.has(vector.provider),
    providers.WORKSPACE_MOUNT_SANDBOX_PROVIDERS.has(vector.provider),
  ]).toEqual(vector.capabilities);
});

test("named computer never falls back to the remaining attachment", (): void => {
  expect(
    computerSandboxTarget(
      [{ name: "own", sandbox: { provider: "machine" } }],
      "foreign",
    ),
  ).toBeUndefined();
});

test("machine wire frames round trip through real parsers", (): void => {
  const daemon = [
    { type: "hello", sandbox: "own", instance: "one", force: true },
    { type: "credential", token: "token" },
    { type: "computer-result", id: "1", text: "ok" },
    { type: "mcp-result", id: "1", result: { content: [] } },
    { type: "mcp-tools", id: "1", tools: [] },
    {
      type: "result",
      id: "1",
      exitCode: 0,
      stdout: "",
      stderr: "",
      durationMs: 1,
      timedOut: false,
      truncated: false,
    },
  ];
  const core = [
    { type: "ready", sandboxId: "own" },
    {
      type: "exec",
      id: "1",
      code: "true",
      timeoutSeconds: 1,
      outputLimitBytes: 1,
    },
    { type: "computer", id: "1", action: "screenshot" },
    { type: "mcp-call", id: "1", server: "s", tool: "t", args: {} },
    { type: "mcp-list", id: "1", server: "s" },
  ];
  for (const frame of daemon)
    expect(parseDaemonFrame(JSON.stringify(frame))).toEqual(frame);
  for (const frame of core)
    expect(parseCoreFrame(JSON.stringify(frame))).toEqual(frame);
  for (const bad of [null, "{", "{}", '{"type":"exec"}']) {
    expect(parseCoreFrame(bad)).toBeNull();
    expect(parseDaemonFrame(bad)).toBeNull();
  }
});

test("job script checks count before marker creation", (): void => {
  const script = launchScript("/tmp/jobs", "job_1", "/tmp", "true", {
    maxConcurrentJobs: 2,
  });
  expect(script).toContain('if [ "$__running" -ge 2 ]');
  expect(script.indexOf("__running=$(")).toBeLessThan(
    script.indexOf("cat '/proc/sys/kernel/random/boot_id'"),
  );
  expect(() =>
    launchScript("/tmp/jobs", "../bad", "/tmp", "true", {
      maxConcurrentJobs: 2,
    }),
  ).toThrow();
});

test("grep checks a glob-derived search root like an explicit path", async (): Promise<void> => {
  const { default: grepTool } =
    await import("../../apps/core/src/harness/tools/grep.tool.ts");
  // Core reads a worker sandbox's files, so its grep runs on Byeol; a mounted one greps inside.
  const offlineEnv: Record<string, string> = {
    BYEOL_URL: "https://byeol.test",
    BYEOL_ADMIN_SECRET: "offline-admin-secret-0123456789abcdef",
    BYEOL_TOKEN_SECRET: "offline-token-secret-0123456789abcdef",
  };
  const oldEnv = Object.fromEntries(
    Object.keys(offlineEnv).map((name) => [name, process.env[name]]),
  );
  Object.assign(process.env, offlineEnv);
  const greps: { directory: string; globs?: string[] }[] = [];
  globalThis.fetch = (async (url, options): Promise<Response> => {
    const target = String(url as string | URL);
    if (!target.startsWith("https://byeol.test/v1/disks/"))
      throw new Error("unstubbed fetch");
    if (!target.endsWith("/grep")) return new Response(null, { status: 200 });
    greps.push(
      JSON.parse(options?.body as string) as {
        directory: string;
        globs?: string[];
      },
    );
    return Response.json({
      matches: [],
      stopped_reason: "completed",
      files_scanned: 0,
      files_skipped: 0,
      duration_ms: 0,
    });
  }) as typeof fetch;
  const workspace = (provider: "e2b" | "worker"): ResolvedWorkspace => ({
    name: "own",
    workspaceId: "own",
    namespace: "own",
    config: { storage: { provider: "disk" } },
    sandbox: {
      provider: provider,
      controlPlane: {
        accountId: "acct",
        name: "box",
        specs: { vcpu: 1, memoryMb: 128, storageGb: 0 },
      },
    },
  });
  try {
    const options = { toolCallId: "1", messages: [] };
    const mounted = grepTool({ workspaces: [workspace("e2b")] });
    for (const glob of ["../*.ts", "src/../../x/*"])
      await expect(
        mounted.grep?.execute?.({ pattern: "needle", glob: glob }, options),
      ).rejects.toThrow("Invalid path: directory traversal not allowed");
    const coreRead = grepTool({ workspaces: [workspace("worker")] });
    await expect(
      coreRead.grep?.execute?.({ pattern: "needle", path: "../x" }, options),
    ).rejects.toThrow("Invalid path: directory traversal not allowed");
    expect(greps).toHaveLength(0);
    expect(
      await coreRead.grep?.execute?.(
        { pattern: "needle", glob: "/etc/*" },
        options,
      ),
    ).toBe("No matches found");
    expect(greps).toHaveLength(1);
    expect(greps[0]?.directory).toBe("/");
    expect(greps[0]?.globs).toEqual(["!.git/**", "!node_modules/**", "/etc/*"]);
  } finally {
    globalThis.fetch = (() => {
      throw new Error("unstubbed network call");
    }) as typeof fetch;
    for (const [name, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("G401 cached externalId returns after concurrent provider deletion", async (): Promise<void> => {
  const { runtime } =
    await import("../../apps/core/src/shared/convex/runtime.ts");
  const { reservePlatformSandbox, releasePlatformSandbox } =
    await import("../../apps/core/src/harness/sandbox/platform-worker.ts");
  let wake: () => void = (): void => {};
  let refreshStarted: () => void = (): void => {};
  const refreshing = new Promise<void>((resolve): void => {
    refreshStarted = resolve;
  });
  const refresh = new Promise<void>((resolve): void => {
    wake = resolve;
  });
  const query = spyOn(runtime, "query").mockResolvedValue("physical-old");
  const mutate = spyOn(runtime, "mutate").mockImplementation((async (
    name: string,
  ): Promise<unknown> => {
    if (name === "saveSandboxReservation") {
      refreshStarted();
      await refresh;
      return undefined;
    }
    if (name === "deleteSandboxReservation") return true;
    throw new Error(`unstubbed mutation ${name}`);
  }) as typeof runtime.mutate);
  let deleted = false;
  try {
    const pending = reservePlatformSandbox("worker", "account", "key");
    await refreshing;
    await releasePlatformSandbox(
      "worker",
      "account",
      { namespace: "key", expectedExternalId: "physical-old" },
      async (): Promise<void> => {
        deleted = true;
      },
    );
    wake();
    expect(await pending).toBe("physical-old");
    expect(deleted).toBe(true);
  } finally {
    wake();
    query.mockRestore();
    mutate.mockRestore();
  }
});

// Two real sweeps against a stubbed Convex with no config that can tear the machine down. In the
// first, `retained` false makes the hand-back throw and `kept` false the teardown claim; `take`
// then gives the key and its mirror row to another run. Reservations all read as expired.
async function replayCleanup(
  vector: Extract<Vector, { kind: "cleanup" }>,
): Promise<void> {
  const { runtime } =
    await import("../../apps/core/src/shared/convex/runtime.ts");
  const { setStorageForTests } =
    await import("../../apps/core/src/shared/storage.ts");
  const { sweepExpiredSandboxes } =
    await import("../../apps/core/src/shared/sandbox-sweeper.ts");
  type Args = {
    reservationKey: string;
    externalId?: string;
    expectedExternalId?: string;
  };
  const reservations = new Map<string, string>([["key-a", "sbx-a"]]);
  const mirrors = new Map<string, string>([["key-a", "sbx-a"]]);
  let firstSweep = true;
  let reached = 0;
  const summary = (key: string, externalId: string): object => ({
    accountId: "acct",
    provider: "e2b",
    reservationKey: key,
    externalId: externalId,
  });
  const query = spyOn(runtime, "query").mockImplementation((async (
    name: string,
    args: Args,
  ): Promise<unknown> => {
    if (name === "listExpiredSandboxReservations") {
      return [...reservations].map(([key, id]) => summary(key, id));
    }
    if (name === "listOrphanedSandboxInstances") {
      const page = [...mirrors]
        .filter(([key]): boolean => !reservations.has(key))
        .map(([key, id]) => summary(key, id));
      return { page: page, cursor: null, isDone: true };
    }
    if (name === "getSandboxReleaseTarget") {
      const externalId =
        args.externalId ?? reservations.get(args.reservationKey) ?? null;
      if (externalId === "sbx-a") reached += 1;
      return { externalId: externalId, instance: null };
    }
    if (name === "getSandboxReservation") {
      return reservations.get(args.reservationKey) ?? null;
    }
    throw new Error(`unstubbed query ${name}`);
  }) as typeof runtime.query);
  const mutate = spyOn(runtime, "mutate").mockImplementation((async (
    name: string,
    args: Args,
  ): Promise<unknown> => {
    if (name === "claimEvent") return true;
    if (name === "releaseClaim" || name === "deferSandboxReservations") {
      return null;
    }
    if (name === "deleteSandboxReservation") {
      const held = reservations.get(args.reservationKey);
      if (held === undefined) return true;
      if (held !== args.expectedExternalId) return false;
      reservations.delete(args.reservationKey);
      return true;
    }
    if (name === "claimSandboxReservation") {
      const teardown = args.reservationKey.startsWith("teardown:");
      if (firstSweep && !(teardown ? vector.kept : vector.retained)) {
        throw new Error("claim failed");
      }
      if (reservations.has(args.reservationKey)) return false;
      reservations.set(args.reservationKey, args.externalId ?? "");
      return true;
    }
    throw new Error(`unstubbed mutation ${name}`);
  }) as typeof runtime.mutate);
  setStorageForTests({
    sandboxConfigs: { list: async (): Promise<[]> => [] },
  } as unknown as Parameters<typeof setStorageForTests>[0]);
  try {
    const first = await sweepExpiredSandboxes();
    expect(first).toBe(vector.first.filter(Boolean).length);
    expect(reached > 0).toBe(vector.first.length > 0);
    firstSweep = false;
    if (vector.take) {
      reservations.set("key-a", "sbx-other");
      mirrors.set("key-a", "sbx-other");
    }
    reached = 0;
    const second = await sweepExpiredSandboxes();
    expect(second).toBe(vector.second.filter(Boolean).length);
    expect(reached > 0).toBe(vector.second.length > 0);
    expect([...reservations.values()].includes("sbx-a")).toBe(vector.row);
    expect(mirrors.get("key-a") === "sbx-a").toBe(vector.mirror);
    expect(vector.physical).toBe(true);
  } finally {
    query.mockRestore();
    mutate.mockRestore();
    setStorageForTests(null);
  }
}

function attachedSandbox(id: number): ResolvedAgentSandbox {
  return {
    name: `s${id}`,
    sandbox: {
      provider: "machine",
      controlPlane: { sandboxConfigId: `c${id}` },
    } as ResolvedAgentSandbox["sandbox"],
  };
}

function replayBash(vector: Extract<Vector, { kind: "bash" }>): void {
  const first = vector.attached[0];
  const workspaces = vector.mounted
    ? [
        {
          name: "w",
          workspaceId: "w",
          namespace: "w",
          config: { storage: { provider: "disk" } },
          sandbox: attachedSandbox(first ?? 0).sandbox,
        } as ResolvedWorkspace,
      ]
    : [];
  let picked: string | null;
  try {
    picked =
      resolveAgentSandbox(
        {
          workspaces: workspaces,
          sandboxes: vector.attached.map(attachedSandbox),
        },
        vector.requested === null ? undefined : `s${vector.requested}`,
      )?.name ?? null;
  } catch {
    picked = null;
  }
  expect(picked).toBe(vector.expected === null ? null : `s${vector.expected}`);
}
