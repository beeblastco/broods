// Drives the real @mv37/workdir SDK over a mocked fetch, so its own wire handling is tested.

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
  mock,
  setSystemTime,
} from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requestBodyText, stubPublicDns } from "./helpers/http.ts";
import { drainInFlight } from "../src/shared/in-flight.ts";
import {
  inSandbox,
  tellNotice,
  withOwed,
  WRITES_LOST_EXIT,
} from "../src/harness/sandbox/file-system-session.ts";
import {
  inMount,
  runWithoutFileSystem,
  sessionStdout,
} from "./helpers/file-system.ts";
import type { WorkdirSandboxExecutor as WorkdirExecutor } from "../src/harness/sandbox/workdir-executor.ts";
import type { SandboxSnapshotRecord } from "../src/shared/convex/sandbox-snapshots.ts";
import type { SandboxRunResult } from "../src/harness/sandbox/types.ts";

const realFetch = globalThis.fetch;

interface FetchCall {
  method: string;
  path: string;
  body: Record<string, unknown> | undefined;
  headers: Record<string, string>;
}

let fetchCalls: FetchCall[] = [];
let fileSystemCalls: string[] = [];
let fileSystemAway = false;
const FILE_SYSTEM_URL = "http://file-system.test:7002";
let reconnectState = "running";
let hostCpu = "1 shared vCPU";
let hostMemory: unknown = 2048;
let execResult = { exit_code: 0, stdout: "workdir ok\n", stderr: "" };
let createRefusal: number | null = null;
// Runs while the host holds an exec's answer back.
let duringExec: ((cmd: string) => Promise<void>) | null = null;
let execRefusal: number | null = null;
// Refuses the agent's command only, after its mount came up.
let commandRefusal: number | null = null;
let mountExitCode = 0;
let mountAnswer: Parameters<typeof sessionStdout>[1] = {};
let drainExitCode = 0;
let drainError = "";
let pendingDelete: Promise<void> | null = null;
let execElapsedMs = 0;
let resumeInFlight = false;
let resumeHangs: (() => void) | null = null;
let releaseHungResume: () => void = (): void => {};

// workdir refuses a second resume while the first is still running.
async function resumeResponse(): Promise<Response> {
  if (resumeHangs) {
    resumeHangs();
    await new Promise<void>((resolve): void => {
      releaseHungResume = resolve;
    });

    return jsonResponse(sandboxObject("sbx_stored", "running"));
  }
  if (resumeInFlight)
    return jsonResponse(
      {
        error: {
          code: "conflict",
          message: "conflict: cannot resume from resuming",
        },
      },
      409,
    );
  resumeInFlight = true;
  await new Promise((resolve): void => {
    setTimeout(resolve, 5);
  });
  resumeInFlight = false;

  return jsonResponse(sandboxObject("sbx_stored", "running"));
}

function sandboxObject(id: string, state: string): Record<string, unknown> {
  return {
    id: id,
    runtime: "firecracker",
    image: "base",
    state: state,
    resources: { cpu: hostCpu, memory_mb: hostMemory, disk_gb: 8 },
    boot_path: "hot_pool",
    urls: { ports: {} },
    mounts: [],
    volumes: [],
    network: { egress: "default" },
    // workdir keeps the reason on the record only while the sandbox is failed.
    ...(state === "failed" ? { error: "standby failed: snapshot boom" } : {}),
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(payload === undefined ? null : JSON.stringify(payload), {
    status: status,
  });
}

let imageHasNoFileSystem = false;
// Workdir answers 404 "not_found" for a sandbox it does not have.
function failedResponse(status: number): Response {
  return jsonResponse(
    {
      error: {
        code: status === 404 ? "not_found" : "failed",
        message: "no such file or directory",
      },
    },
    status,
  );
}

// The status of each coming GET of a sandbox that fails, before the host answers normally again.
let failedLooks: number[] = [];
let failedDelete: number | null = null;
let failedExecs: number[] = [];
const fetchMock = mock(
  async (url: string | URL, init?: RequestInit): Promise<Response> => {
    const full = String(url);
    if (full.startsWith(FILE_SYSTEM_URL)) {
      fileSystemCalls.push(
        `${init?.method ?? "GET"} ${full.slice(FILE_SYSTEM_URL.length)}`,
      );

      return Response.json({}, { status: fileSystemAway ? 503 : 200 });
    }
    const path = full.replace(/^https?:\/\/[^/]+/, "");
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body
      ? (JSON.parse(requestBodyText(init.body)) as Record<string, unknown>)
      : undefined;
    fetchCalls.push({
      method: method,
      path: path,
      body: body,
      headers: (init?.headers ?? {}) as Record<string, string>,
    });

    if (method === "POST" && path === "/v1/sandboxes") {
      if (createRefusal !== null) {
        return jsonResponse(
          { error: { code: "capacity", message: "admission ceiling" } },
          createRefusal,
        );
      }

      return jsonResponse(sandboxObject("sbx_new", "running"), 201);
    }
    if (method === "GET" && /^\/v1\/sandboxes\/[^/]+$/.test(path)) {
      const failure = failedLooks.shift();
      if (failure !== undefined) return failedResponse(failure);

      return jsonResponse(
        sandboxObject(path.split("/").pop()!, reconnectState),
      );
    }
    if (method === "POST" && path.endsWith("/exec")) {
      await duringExec?.(String(body?.cmd));
      const failure = failedExecs.shift();
      if (failure !== undefined) return failedResponse(failure);
      if (execRefusal !== null) {
        return jsonResponse(
          { error: { code: "busy", message: "proxy" } },
          execRefusal,
        );
      }
      const script = String(body?.cmd);
      if (script.includes("file-system session up "))
        return jsonResponse({
          exit_code: mountExitCode,
          stdout: sessionStdout(script, mountAnswer),
          stderr: "",
        });
      if (imageHasNoFileSystem && script.includes("file-system session ")) {
        const { exitCode, ...output } = runWithoutFileSystem(script);

        return jsonResponse({ exit_code: exitCode, ...output });
      }
      if (/file-system session (down|flush) /.test(script))
        return jsonResponse({
          exit_code: drainExitCode,
          stdout: sessionStdout(script, { error: drainError }),
          stderr: "",
        });
      if (commandRefusal !== null)
        return jsonResponse(
          { error: { code: "internal", message: "exec lost" } },
          commandRefusal,
        );
      if (execElapsedMs > 0) setSystemTime(Date.now() + execElapsedMs);

      return jsonResponse(execResult);
    }
    if (method === "POST" && path.endsWith("/snapshot"))
      return jsonResponse({ id: "snap_1", image_id: "img_1" });
    if (method === "POST" && path.endsWith("/pause"))
      return jsonResponse(sandboxObject("sbx_stored", "stopped"));
    if (method === "POST" && path.endsWith("/resume")) return resumeResponse();
    if (method === "DELETE") {
      await pendingDelete;
      if (failedDelete !== null) return failedResponse(failedDelete);

      return jsonResponse({});
    }

    return jsonResponse({ error: { code: "not_found", message: path } }, 404);
  },
);

let storedSandboxExternalId: string | null = null;
const getSandboxExternalIdMock = mock(
  async (_provider: string, _key: string) => storedSandboxExternalId,
);
const claimSandboxInstanceMock = mock(
  async (_provider: string, _key: string, externalId: string) => {
    storedSandboxExternalId = externalId;

    return true;
  },
);
const saveSandboxInstanceMock = mock(
  async (_provider: string, _key: string, externalId: string) => {
    storedSandboxExternalId = externalId;
  },
);
const deleteSandboxInstanceMock = mock(
  async (
    _provider: string,
    _key: string,
    _accountId?: string,
    _externalId?: string,
  ) => {
    storedSandboxExternalId = null;
  },
);
const upsertSandboxInstanceMock = mock(async () => {});
const removeSandboxInstanceMock = mock(
  async (
    _accountId: string,
    _reservationKey: string,
    _externalId?: string,
  ): Promise<void> => {},
);
let storedReservedAt = Date.now();
const getSandboxReservationRecordMock = mock(
  async (
    _provider: string,
    _key: string,
  ): Promise<{
    externalId: string;
    claimedAt: number;
    mountRoot?: string;
  } | null> =>
    storedSandboxExternalId === null
      ? null
      : { externalId: storedSandboxExternalId, claimedAt: storedReservedAt },
);

await mock.module("../src/harness/sandbox/instance-store.ts", () => ({
  getSandboxReleaseTarget: mock(async () => ({
    externalId: null,
    instance: null,
  })),
  getSandboxExternalId: getSandboxExternalIdMock,
  getSandboxReservationRecord: getSandboxReservationRecordMock,
  claimSandboxInstance: claimSandboxInstanceMock,
  saveSandboxInstance: saveSandboxInstanceMock,
  deleteSandboxInstance: deleteSandboxInstanceMock,
}));
// mock.module replaces the whole module: a missing export the executor or the microvm
// executor imports is a SyntaxError at import time.
await mock.module("../src/shared/convex/sandbox-instances.ts", () => ({
  listRunningSandboxKeys: async (): Promise<string[]> => [],
  setSandboxInstanceSpecs: mock(async (): Promise<void> => {}),
  upsertSandboxInstance: upsertSandboxInstanceMock,
  setSandboxInstanceStatus: mock(async (): Promise<void> => {}),
  sandboxInstanceIsControllable: mock(async (): Promise<boolean> => true),
  recordSandboxBurst: mock(async (): Promise<boolean> => true),
  removeSandboxInstance: removeSandboxInstanceMock,
}));

// null is a provider image no account registered.
let snapshotRow: SandboxSnapshotRecord | null = null;
const findSandboxSnapshotMock = mock(
  async (
    _accountId: string | undefined,
    _image: string,
  ): Promise<SandboxSnapshotRecord | null> => snapshotRow,
);
await mock.module("../src/shared/convex/sandbox-snapshots.ts", () => ({
  findSandboxSnapshot: findSandboxSnapshotMock,
  upsertSandboxSnapshot: mock(async (): Promise<void> => {}),
}));

const NS = "fs-0123456789abcdef0123456789abcdef01234567";
const BASE = "https://workdir.test";
const JOB_READ = {
  externalId: "sbx_stored",
  reservationKey: NS,
  jobId: "job-1",
  offset: 0,
  maxBytes: 1_024,
};

// One macrotask, so work the run left off its clock (a delete, its catch) settles.
function tick(): Promise<void> {
  return new Promise((resolve): void => {
    setTimeout(resolve, 0);
  });
}

function execCalls(): FetchCall[] {
  return fetchCalls.filter((c) => c.path.endsWith("/exec"));
}

function execCommands(): string[] {
  return execCalls().map((c): string => String(c.body?.cmd));
}

function createBody(): Record<string, unknown> {
  const create = fetchCalls.find(
    (c) => c.method === "POST" && c.path === "/v1/sandboxes",
  );

  return (create?.body ?? {}) as Record<string, unknown>;
}

async function newExecutor(
  config: Record<string, unknown>,
): Promise<WorkdirExecutor> {
  const { WorkdirSandboxExecutor } =
    await import("../src/harness/sandbox/workdir-executor.ts");
  const options =
    config.options &&
    typeof config.options === "object" &&
    !Array.isArray(config.options)
      ? { ...(config.options as Record<string, unknown>) }
      : undefined;
  const safeConfig =
    options?.workdirUrl && !options.apiKey
      ? { ...config, options: { ...options, apiKey: "tenant-workdir-key" } }
      : config;

  return new WorkdirSandboxExecutor(safeConfig as never);
}

let restoreDns: () => void;

beforeEach(() => {
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  restoreDns = stubPublicDns();
  fetchCalls = [];
  failedLooks = [];
  failedDelete = null;
  failedExecs = [];
  reconnectState = "running";
  hostCpu = "1 shared vCPU";
  hostMemory = 2048;
  execResult = { exit_code: 0, stdout: "workdir ok\n", stderr: "" };
  createRefusal = null;
  execRefusal = null;
  duringExec = null;
  commandRefusal = null;
  mountExitCode = 0;
  drainExitCode = 0;
  drainError = "";
  imageHasNoFileSystem = false;
  mountAnswer = {};
  fileSystemCalls = [];
  process.env.FILE_SYSTEM_URL = FILE_SYSTEM_URL;
  process.env.FILE_SYSTEM_ADMIN_SECRET =
    "admin-secret-0123456789abcdef0123456789";
  process.env.FILE_SYSTEM_TOKEN_SECRET =
    "token-secret-0123456789abcdef0123456789";
  process.env.FILE_SYSTEM_MOUNT_ADDRESS = "file-system.test:7001";
  pendingDelete = null;
  execElapsedMs = 0;
  resumeInFlight = false;
  resumeHangs = null;
  releaseHungResume = (): void => {};
  storedSandboxExternalId = null;
  storedReservedAt = Date.now();
  delete process.env.WORKDIR_URL;
  delete process.env.WORKDIR_API_KEY;
  fetchMock.mockClear();
  getSandboxExternalIdMock.mockClear();
  claimSandboxInstanceMock.mockClear();
  saveSandboxInstanceMock.mockClear();
  deleteSandboxInstanceMock.mockClear();
  upsertSandboxInstanceMock.mockClear();
  removeSandboxInstanceMock.mockClear();
  getSandboxReservationRecordMock.mockClear();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  restoreDns();
  setSystemTime();
});

describe("createSandboxExecutor (sandbox provider)", () => {
  it("throws when no workdir base URL is configured", () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    expect(() => createSandboxExecutor({ provider: "sandbox" })).toThrow(
      /WORKDIR_URL/,
    );
  });

  it("requires a tenant API key when a tenant workdir URL is configured", async () => {
    const { WorkdirSandboxExecutor } =
      await import("../src/harness/sandbox/workdir-executor.ts");
    expect(
      () =>
        new WorkdirSandboxExecutor({
          provider: "sandbox",
          options: { workdirUrl: BASE },
        } as never),
    ).toThrow("config.options.apiKey is required");
  });

  it("rejects unsafe tenant workdir URLs", async () => {
    const { WorkdirSandboxExecutor } =
      await import("../src/harness/sandbox/workdir-executor.ts");
    expect(
      () =>
        new WorkdirSandboxExecutor({
          provider: "sandbox",
          options: {
            workdirUrl: "http://127.0.0.1:7777",
            apiKey: "tenant-key",
          },
        } as never),
    ).toThrow("config.options.workdirUrl must use https");
  });
});

describe("WorkdirSandboxExecutor.run", () => {
  it("creates an ephemeral sandbox, execs in the workspace cwd, then deletes it", async () => {
    const executor = await newExecutor({
      provider: "sandbox",
      network: { mode: "allow-all" },
      options: { workdirUrl: BASE },
    });

    const result = await executor.run({
      code: "echo hi && ls",
      namespace: NS,
      workspaceRoot: "/mnt/workspaces",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    expect(result).toMatchObject({
      ok: true,
      provider: "sandbox",
      stdout: "workdir ok\n",
      exitCode: 0,
    });
    expect(
      fetchCalls.find((c) => c.method === "POST" && c.path === "/v1/sandboxes"),
    ).toBeTruthy();
    const [, command, drain] = execCalls();
    expect(String(command!.body?.cmd)).toContain("file-system session exec ");
    // The mount ships and stops before the sandbox is deleted.
    expect(String(drain!.body?.cmd)).toEndWith(
      "exec file-system session down --stop-users 10 --timeout 90 --json --all '/mnt/workspaces'",
    );
    const deleted = fetchCalls.findIndex((c) => c.method === "DELETE");
    expect(deleted).toBeGreaterThan(fetchCalls.indexOf(drain!));
    await tick();
    expect(fileSystemCalls).toContain(`POST /v1/disks/${NS}/revoke`);
  });

  it("fails an ephemeral run whose mount could not ship its writes", async (): Promise<void> => {
    const executor = await newExecutor({
      provider: "sandbox",
      options: { workdirUrl: BASE },
    });
    drainExitCode = 5;
    drainError = "workspace changes were not saved: NOT SHIPPED";

    await expect(
      executor.run({
        code: "echo saved > file",
        namespace: NS,
        workspaceRoot: "/mnt/workspaces",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      }),
    ).rejects.toThrow("workspace changes were not saved");
    await tick();
    expect(fetchCalls.some((c) => c.method === "DELETE")).toBe(true);
  });

  it("drains a mounted workspace when the command fails, keeping the command's error and naming a failed drain", async (): Promise<void> => {
    const executor = await newExecutor({
      provider: "sandbox",
      options: { workdirUrl: BASE },
    });
    commandRefusal = 500;
    drainExitCode = 5;
    drainError = "workspace changes were not saved: NOT SHIPPED";

    const error = await executor
      .run({
        code: "echo saved > file",
        namespace: NS,
        workspaceRoot: "/mnt/workspaces",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      })
      .catch((caught: unknown) => caught);

    expect(String(error)).toContain("exec lost");
    expect(String(error)).toContain(
      "the workspace's last writes may not be saved, so look before you run this again: /ws: workspace changes were not saved",
    );
    expect(execCommands().at(-1)).toContain("file-system session down ");
    await tick();
    expect(fetchCalls.some((c) => c.method === "DELETE")).toBe(true);
  });

  it("mirrors an ephemeral sandbox for the call and removes it only after the upsert lands", async (): Promise<void> => {
    let settleUpsert = (): void => {};
    upsertSandboxInstanceMock.mockImplementationOnce(
      (): Promise<void> =>
        new Promise((resolve): void => {
          settleUpsert = resolve;
        }),
    );
    const executor = await newExecutor({
      provider: "sandbox",
      options: { workdirUrl: BASE },
      controlPlane: { accountId: "acct_1", name: "box" },
    });

    await executor.run({
      code: "echo hi",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });
    await tick();

    expect(upsertSandboxInstanceMock.mock.calls[0]).toMatchObject([
      { accountId: "acct_1" },
      "sandbox",
      "sbx_new",
      "sbx_new",
      undefined,
      {
        ephemeral: true,
        specs: { vcpu: 1, memoryMb: 2048, storageGb: 8 },
      },
    ]);
    // A remove that beat the pending upsert would let it recreate the row.
    expect(removeSandboxInstanceMock).not.toHaveBeenCalled();
    settleUpsert();
    await drainInFlight();
    expect(removeSandboxInstanceMock.mock.calls).toEqual([
      ["acct_1", "sbx_new", "sbx_new"],
    ]);
  });

  it("records the size the host gave, not the config's, on create and on each reconnect", async (): Promise<void> => {
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      options: { workdirUrl: BASE },
      controlPlane: {
        accountId: "acct_1",
        name: "box",
        specs: { vcpu: 0.5, memoryMb: 1024, storageGb: 8 },
      },
    });
    const run = async (): Promise<void> => {
      await executor.run({
        reservationKey: "box-1",
        code: "echo hi",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      });
      await drainInFlight();
    };

    await run();
    hostCpu = "0.5 shared vCPU";
    await run();
    hostCpu = "2 shared vCPU";
    await executor.resumeHarnessReservation({ reservationKey: "box-1" });
    await drainInFlight();
    // A size Convex would refuse, or that no machine has, must not cost the row its write.
    for (const unusable of ["2048", -1]) {
      hostMemory = unusable;
      await run();
    }

    expect(
      upsertSandboxInstanceMock.mock.calls.map((call: unknown[]) => call[5]),
    ).toMatchObject([
      { specs: { vcpu: 1, memoryMb: 2048, storageGb: 8 } },
      { specs: { vcpu: 0.5, memoryMb: 2048, storageGb: 8 } },
      { specs: { vcpu: 2, memoryMb: 2048, storageGb: 8 } },
      { specs: undefined },
      { specs: undefined },
    ]);
  });

  it("writes no row for an ephemeral sandbox on the account's own workdir node", async (): Promise<void> => {
    const executor = await newExecutor({
      provider: "sandbox",
      options: { workdirUrl: BASE },
      controlPlane: { accountId: "acct_1", name: "box", ownCredentials: true },
    });

    await executor.run({
      code: "echo hi",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });
    await drainInFlight();

    expect(upsertSandboxInstanceMock).not.toHaveBeenCalled();
    expect(removeSandboxInstanceMock).not.toHaveBeenCalled();
  });

  it("reports the wrapper's exit 124 and its follow-up kill as a timeout", async (): Promise<void> => {
    execElapsedMs = 30_000;
    for (const exitCode of [124, 137]) {
      execResult = { exit_code: exitCode, stdout: "", stderr: "" };
      const executor = await newExecutor({
        provider: "sandbox",
        options: { workdirUrl: BASE },
      });

      const result = await executor.run({
        code: "sleep 60",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      });

      expect(result).toMatchObject({
        ok: false,
        exitCode: null,
        timedOut: true,
      });
    }
  });

  it("answers a command no signal ends shortly after its deadline", async (): Promise<void> => {
    const started = Promise.withResolvers<void>();
    duringExec = async (): Promise<void> => {
      started.resolve();
      await new Promise((): void => {});
    };
    const executor = await newExecutor({
      provider: "sandbox",
      options: { workdirUrl: BASE },
    });
    jest.useFakeTimers();
    try {
      const running = executor.run({
        code: "cat gone.txt",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      });
      await started.promise;
      jest.advanceTimersByTime(45_000);

      expect(await running).toMatchObject({ exitCode: null, timedOut: true });
    } finally {
      jest.useRealTimers();
    }
  });

  it("reports an exit 137 before the deadline as the command's own exit", async (): Promise<void> => {
    execResult = { exit_code: 137, stdout: "", stderr: "Killed" };
    const executor = await newExecutor({
      provider: "sandbox",
      options: { workdirUrl: BASE },
    });

    const result = await executor.run({
      code: "python3 oom.py",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    expect(result).toMatchObject({ exitCode: 137, timedOut: false });
  });

  it("returns an ephemeral result without waiting for the sandbox delete", async (): Promise<void> => {
    let settleDelete = (): void => {};
    pendingDelete = new Promise((resolve): void => {
      settleDelete = resolve;
    });
    const executor = await newExecutor({
      provider: "sandbox",
      options: { workdirUrl: BASE },
    });

    // A run that awaited the delete would hang here until the test times out.
    const result = await executor.run({
      code: "echo hi",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    expect(result).toMatchObject({ ok: true, stdout: "workdir ok\n" });
    expect(fetchCalls.some((c): boolean => c.method === "DELETE")).toBe(true);
    const drained = drainInFlight().then((): "drained" => "drained");
    const pending = tick().then((): "pending" => "pending");
    expect(await Promise.race([drained, pending])).toBe("pending");
    settleDelete();
    expect(await drained).toBe("drained");
  });

  it("logs a failed ephemeral delete instead of failing the run", async (): Promise<void> => {
    let failDelete = (_reason: Error): void => {};
    pendingDelete = new Promise((_resolve, reject): void => {
      failDelete = reject;
    });
    const lines: string[] = [];
    const originalWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array): boolean => {
      lines.push(String(chunk));

      return true;
    }) as typeof process.stdout.write;
    const executor = await newExecutor({
      provider: "sandbox",
      options: { workdirUrl: BASE },
    });

    try {
      const result = await executor.run({
        code: "echo hi",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      });
      expect(result).toMatchObject({ ok: true, stdout: "workdir ok\n" });
      failDelete(new Error("host busy"));
      await tick();

      expect(
        lines.some(
          (line): boolean =>
            line.includes("workdir sandbox delete failed") &&
            line.includes('"sandboxId":"sbx_new"') &&
            line.includes("host busy"),
        ),
      ).toBe(true);
    } finally {
      process.stdout.write = originalWrite;
    }
  });

  it("reads the base URL and bearer key from env when options omit them", async () => {
    process.env.WORKDIR_URL = BASE;
    process.env.WORKDIR_API_KEY = "sk_test";
    const executor = await newExecutor({ provider: "sandbox" });

    await executor.run({
      code: "echo ok",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    const create = fetchCalls.find((c) => c.path === "/v1/sandboxes")!;
    expect(create.headers.Authorization).toBe("Bearer sk_test");
  });

  it("omits cwd for stateless execs without a workspace namespace", async () => {
    const executor = await newExecutor({
      provider: "sandbox",
      options: { workdirUrl: BASE },
    });

    await executor.run({
      code: "echo ok",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    expect(execCalls()[0]!.body).toMatchObject({
      cmd: "timeout -k 5 30 bash -c 'echo ok'",
    });
    expect(execCalls()[0]!.body).not.toHaveProperty("cwd");
  });

  it("maps the predefined resource knobs onto the SDK's snake_case wire shape", async () => {
    const executor = await newExecutor({
      provider: "sandbox",
      options: { workdirUrl: BASE, cpu: 2, memoryMb: 4096, diskGb: 16 },
    });
    await executor.run({
      code: "echo ok",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });
    expect(createBody().resources).toEqual({
      cpu: 2,
      memory_mb: 4096,
      disk_gb: 16,
    });
  });

  it("clamps the size vcpu to workdir's allowed set (tiny 0.25 -> 0.5) and lets explicit options win", async () => {
    const executor = await newExecutor({
      provider: "sandbox",
      size: "tiny",
      options: { workdirUrl: BASE, memoryMb: 2048 },
    });
    await executor.run({
      code: "echo ok",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });
    expect(createBody().resources).toEqual({
      cpu: 0.5,
      memory_mb: 2048,
      disk_gb: 8,
    });
  });

  it("launches from the config snapshot pin", async () => {
    const executor = await newExecutor({
      provider: "sandbox",
      snapshot: "img_curated",
      options: { workdirUrl: BASE },
    });
    await executor.run({
      code: "echo ok",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });
    expect(createBody().image).toBe("img_curated");
  });

  describe("snapshot ownership", () => {
    const devPlane = {
      accountId: "acct_owner",
      projectId: "proj_1",
      stageId: "stage_dev",
      name: "dev-box",
      specs: { vcpu: 1, memoryMb: 2048, storageGb: 8 },
    };
    const run = async (
      config: Record<string, unknown>,
    ): Promise<string | undefined> => {
      const executor = await newExecutor({
        provider: "sandbox",
        snapshot: "img_registered",
        options: { workdirUrl: BASE },
        ...config,
      });

      return await executor
        .run({ code: "echo ok", timeoutSeconds: 30, outputLimitBytes: 4096 })
        .then(
          (): undefined => undefined,
          (error: unknown): string => String(error),
        );
    };
    afterEach(() => {
      snapshotRow = null;
      findSandboxSnapshotMock.mockClear();
    });

    it("boots its own stage's snapshot", async () => {
      snapshotRow = {
        accountId: "acct_owner",
        scope: { projectId: "proj_1", stageId: "stage_dev" },
        baseImage: "sandbox",
        status: "active",
      };

      expect(await run({ controlPlane: devPlane })).toBeUndefined();
      expect(findSandboxSnapshotMock).toHaveBeenCalledWith(
        "acct_owner",
        "img_registered",
      );
      expect(createBody().image).toBe("img_registered");
    });

    it.each([
      [
        "another stage",
        {
          accountId: "acct_owner",
          scope: { projectId: "proj_1", stageId: "stage_prod" },
        },
        "snapshot taken on another stage",
      ],
      [
        "another account",
        { accountId: "acct_other", scope: "account" as const },
        "snapshot of another account",
      ],
      ["no recorded stage", { accountId: "acct_owner" }, "take it again"],
    ])(
      "refuses a snapshot of %s before creating anything",
      async (_label, owner, message) => {
        snapshotRow = { ...owner, baseImage: "sandbox", status: "active" };

        expect(await run({ controlPlane: devPlane })).toContain(message);
        expect(
          fetchCalls.some(
            (c) => c.method === "POST" && c.path === "/v1/sandboxes",
          ),
        ).toBe(false);
      },
    );

    it("refuses a registered snapshot when the config names no account", async () => {
      snapshotRow = {
        accountId: "acct_owner",
        scope: "account",
        baseImage: "sandbox",
        status: "active",
      };

      expect(await run({})).toContain("of its own account and stage");
    });
  });

  it("maps network modes onto workdir egress policy", async () => {
    const allowAll = await newExecutor({
      provider: "sandbox",
      network: { mode: "allow-all" },
      options: { workdirUrl: BASE },
    });
    await allowAll.run({
      code: "echo ok",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });
    expect((createBody().startup as Record<string, unknown>).network).toEqual({
      egress: "default",
    });

    fetchCalls = [];
    const denyAll = await newExecutor({
      provider: "sandbox",
      network: { mode: "deny-all" },
      options: { workdirUrl: BASE },
    });
    await denyAll.run({
      code: "echo ok",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });
    expect((createBody().startup as Record<string, unknown>).network).toEqual({
      egress: "none",
    });

    fetchCalls = [];
    const restricted = await newExecutor({
      provider: "sandbox",
      network: {
        mode: "restricted",
        allowDomains: ["api.example.com"],
        allowCidrs: ["10.0.0.0/8"],
      },
      options: { workdirUrl: BASE },
    });
    await restricted.run({
      code: "echo ok",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });
    expect((createBody().startup as Record<string, unknown>).network).toEqual({
      egress: "allowlist",
      allow: [{ type: "domain", value: "api.example.com" }, "10.0.0.0/8"],
    });
  });

  it("has no internet without a network setting, as on every other provider", async () => {
    const executor = await newExecutor({
      provider: "sandbox",
      options: { workdirUrl: BASE },
    });
    await executor.run({
      code: "echo ok",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    expect(createBody().startup).toEqual({ network: { egress: "none" } });
  });

  it("lets a workspace sandbox reach the file server host however its egress is set", async () => {
    for (const [network, allow] of [
      [undefined, [{ type: "domain", value: "file-system.test" }]],
      [{ mode: "deny-all" }, [{ type: "domain", value: "file-system.test" }]],
      [
        { mode: "restricted", allowCidrs: ["10.0.0.0/8"] },
        [{ type: "domain", value: "file-system.test" }, "10.0.0.0/8"],
      ],
    ] as const) {
      fetchCalls = [];
      const executor = await newExecutor({
        provider: "sandbox",
        ...(network ? { network: network } : {}),
        options: { workdirUrl: BASE },
      });
      await executor.run({
        code: "ls",
        namespace: NS,
        workspaceRoot: "/mnt/workspaces",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      });
      expect((createBody().startup as Record<string, unknown>).network).toEqual(
        { egress: "allowlist", allow: allow },
      );
    }

    for (const [address, cidr] of [
      ["tls://10.1.2.3:7001", "10.1.2.3/32"],
      ["[2001:db8::7]:7001", "2001:db8::7/128"],
    ] as const) {
      process.env.FILE_SYSTEM_MOUNT_ADDRESS = address;
      fetchCalls = [];
      await (
        await newExecutor({
          provider: "sandbox",
          network: { mode: "deny-all" },
          options: { workdirUrl: BASE },
        })
      ).run({
        code: "ls",
        namespace: NS,
        workspaceRoot: "/mnt/workspaces",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      });
      expect((createBody().startup as Record<string, unknown>).network).toEqual(
        {
          egress: "allowlist",
          allow: [cidr],
        },
      );
    }
  });

  it("mounts the workspace's file system disk in its own exec, the token never in the command's env", async () => {
    const executor = await newExecutor({
      provider: "sandbox",
      options: { workdirUrl: BASE },
    });

    // A namespace of its own: core makes each managed disk once per process.
    await executor.run({
      code: "ls",
      namespace: "fs-mounted",
      workspaceRoot: "/mnt/workspaces",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    expect(createBody().mounts).toBeUndefined();
    expect(fileSystemCalls).toEqual(["PUT /v1/disks/fs-mounted?mode=511"]);
    const [mount, command] = execCalls();
    expect(mount?.body?.cmd).toBe(
      "exec file-system session up --json --server 'file-system.test:7001' '/mnt/workspaces/fs-mounted'",
    );
    expect(Object.keys(mount?.body?.env as object)).toEqual([
      "FILE_SYSTEM_TOKEN",
    ]);
    const inWorkspace = inMount("/mnt/workspaces/fs-mounted", "ls");
    expect(command?.body?.cmd).toBe(
      `timeout -k 5 30 bash -c '${inWorkspace.replaceAll("'", "'\\''")}'`,
    );
    expect(JSON.stringify(command?.body?.env ?? {})).not.toContain(
      "FILE_SYSTEM_TOKEN",
    );
  });

  it("skips mounting for a run with no workspace", async () => {
    const executor = await newExecutor({
      provider: "sandbox",
      options: { workdirUrl: BASE },
    });

    await executor.run({
      code: "echo hi",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    expect(fileSystemCalls).toEqual([]);
    expect(execCommands()).toEqual(["timeout -k 5 30 bash -c 'echo hi'"]);
  });

  it("fails the run with the mount's own error, and still deletes an ephemeral sandbox", async (): Promise<void> => {
    mountExitCode = 5;
    mountAnswer = { error: "the server does not answer the mount" };
    const executor = await newExecutor({
      provider: "sandbox",
      options: { workdirUrl: BASE },
    });

    await expect(
      executor.run({
        code: "ls",
        namespace: NS,
        workspaceRoot: "/mnt/workspaces",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      }),
    ).rejects.toThrow(
      "nothing was run: /ws: the server does not answer the mount",
    );
    await drainInFlight();
    expect(fetchCalls.some((c) => c.method === "DELETE")).toBe(true);
  });

  it("reserves a persistent sandbox, reconnects by stored id, and never deletes it", async () => {
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      options: { workdirUrl: BASE },
    });

    await executor.run({
      code: "echo one",
      reservationKey: "tool:acct_1",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });
    expect(claimSandboxInstanceMock).toHaveBeenCalledWith(
      "sandbox",
      "tool:acct_1",
      "sbx_new",
      undefined,
      undefined,
      {},
    );
    expect(fetchCalls.some((c) => c.method === "DELETE")).toBe(false);

    fetchCalls = [];
    reconnectState = "stopped";
    await executor.run({
      code: "echo two",
      reservationKey: "tool:acct_1",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });
    expect(
      fetchCalls.some((c) => c.method === "POST" && c.path === "/v1/sandboxes"),
    ).toBe(false);
    expect(fetchCalls.some((c) => c.path.endsWith("/resume"))).toBe(true);
    expect(fetchCalls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("gives two sandbox configs on one workspace a machine each, with the workspace at one path", async (): Promise<void> => {
    const rows = new Map<string, string>();
    const claim = claimSandboxInstanceMock.getMockImplementation();
    const record = getSandboxReservationRecordMock.getMockImplementation();
    claimSandboxInstanceMock.mockImplementation(async (_provider, key, id) => {
      rows.set(key, id);

      return true;
    });
    getSandboxReservationRecordMock.mockImplementation(async (_provider, key) =>
      rows.has(key)
        ? { externalId: rows.get(key)!, claimedAt: Date.now() }
        : null,
    );
    const run = async (config: string, image: string): Promise<void> => {
      const executor = await newExecutor({
        provider: "sandbox",
        network: { mode: "allow-all" },
        persistent: true,
        snapshot: image,
        options: { workdirUrl: BASE, workspaceRoot: "/mnt/workspaces" },
        controlPlane: {
          accountId: "acct_1",
          sandboxConfigId: config,
          name: config,
        },
      });
      await executor.run({
        code: "ls",
        namespace: NS,
        workspaceRoot: "/mnt/workspaces",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      });
    };
    try {
      await run("cfg_open", "img-open");
      await run("cfg_shut", "img-shut");
      await run("cfg_open", "img-open");
    } finally {
      claimSandboxInstanceMock.mockImplementation(claim!);
      getSandboxReservationRecordMock.mockImplementation(record!);
    }

    expect([...rows.keys()]).toEqual([`${NS}@cfg_open`, `${NS}@cfg_shut`]);
    const created = fetchCalls
      .filter((c) => c.method === "POST" && c.path === "/v1/sandboxes")
      .map((c) => c.body?.image);
    expect(created).toEqual(["img-open", "img-shut"]);
    expect(execCommands().some((cmd) => cmd.includes("@cfg"))).toBe(false);
  });

  it("sets the guest clock to now after a resume, before the workspace mount", async (): Promise<void> => {
    storedSandboxExternalId = "sbx_stored";
    reconnectState = "stopped";
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      options: { workdirUrl: BASE, workspaceRoot: "/mnt/workspaces" },
    });

    await executor.run({
      code: "ls",
      namespace: NS,
      workspaceRoot: "/mnt/workspaces",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    const commands = execCommands();
    expect(commands).toHaveLength(3);
    const epoch = Number(/^date -u -s @(\d+) /.exec(commands[0] ?? "")?.[1]);
    expect(Math.abs(epoch - Date.now() / 1000)).toBeLessThan(5);
    expect(commands[1]).toContain("file-system session up ");
    expect(commands[2]).toContain("file-system session exec ");
  });

  it("gives up on a host that does not resume the reservation within a minute", async (): Promise<void> => {
    storedSandboxExternalId = "sbx_stored";
    reconnectState = "stopped";
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      options: { workdirUrl: BASE },
    });
    const call = (code: string): Promise<SandboxRunResult> =>
      executor.run({
        code: code,
        reservationKey: "tool:acct_1",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      });
    const reached = new Promise<void>((resolve): void => {
      resumeHangs = resolve;
    });
    jest.useFakeTimers();
    const first = call("echo one");
    const settled = first.then(
      (): string => "settled",
      (): string => "settled",
    );
    await reached;
    jest.advanceTimersByTime(59_999);
    expect(await Promise.race([settled, Promise.resolve("pending")])).toBe(
      "pending",
    );
    jest.advanceTimersByTime(1);
    jest.useRealTimers();
    await expect(first).rejects.toThrow(
      "workdir host did not answer for sandbox sbx_stored within 60s",
    );
    expect(execCommands()).toHaveLength(0);
    expect(fetchCalls.some((c) => c.method === "DELETE")).toBe(false);

    // The host now reports the abandoned resume as `resuming`; a retry waits for it.
    reconnectState = "resuming";
    const second = call("echo two");
    await Bun.sleep(50);
    expect(execCommands()).toHaveLength(0);
    resumeHangs = null;
    releaseHungResume();
    expect((await second).ok).toBe(true);
    const commands = execCommands();
    expect(commands[0]).toStartWith("date -u -s @");
    expect(commands.at(-1)).toBe("timeout -k 5 30 bash -c 'echo two'");
  });

  it("shares one resume between parallel calls on a stopped reservation", async (): Promise<void> => {
    storedSandboxExternalId = "sbx_stored";
    reconnectState = "stopped";
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      options: { workdirUrl: BASE },
    });
    const call = (code: string): Promise<SandboxRunResult> =>
      executor.run({
        code: code,
        reservationKey: "tool:acct_1",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      });

    const results = await Promise.all([call("echo one"), call("echo two")]);
    expect(results.map((r): boolean => r.ok)).toEqual([true, true]);
    expect(fetchCalls.filter((c) => c.path.endsWith("/resume"))).toHaveLength(
      1,
    );
  });

  it("keeps a resumed reservation when setting its clock is refused", async (): Promise<void> => {
    storedSandboxExternalId = "sbx_stored";
    reconnectState = "stopped";
    execRefusal = 404;
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      options: { workdirUrl: BASE },
    });

    await executor
      .run({
        code: "echo resumed",
        reservationKey: "tool:acct_1",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      })
      .catch((): void => {});
    expect(fetchCalls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("leaves the guest clock alone when the reservation is already running", async (): Promise<void> => {
    storedSandboxExternalId = "sbx_stored";
    reconnectState = "running";
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      options: { workdirUrl: BASE },
    });

    await executor.run({
      code: "echo warm",
      reservationKey: "tool:acct_1",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });
    expect(
      execCommands().some((cmd): boolean => cmd.startsWith("date -u -s")),
    ).toBe(false);
  });

  it("retires a reserved sandbox workdir reports as failed and creates a fresh one", async (): Promise<void> => {
    storedSandboxExternalId = "sbx_stored";
    reconnectState = "failed";
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      options: { workdirUrl: BASE },
    });

    await executor.run({
      code: "echo again",
      reservationKey: "tool:acct_1",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });
    expect(
      fetchCalls.some(
        (c) => c.method === "DELETE" && c.path === "/v1/sandboxes/sbx_stored",
      ),
    ).toBe(true);
    expect(deleteSandboxInstanceMock).toHaveBeenCalled();
    expect(
      fetchCalls.some((c) => c.method === "POST" && c.path === "/v1/sandboxes"),
    ).toBe(true);
    expect(fetchCalls.some((c) => c.path.endsWith("/resume"))).toBe(false);
    expect(execCalls().every((c) => c.path.includes("/sbx_new/"))).toBe(true);
  });

  it("retires a reserved sandbox workdir reports as deleted, without deleting it twice", async (): Promise<void> => {
    storedSandboxExternalId = "sbx_stored";
    reconnectState = "deleted";
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      options: { workdirUrl: BASE },
    });

    await executor.run({
      code: "echo again",
      reservationKey: "tool:acct_1",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });
    // workdir keeps a deleted record and refuses a second delete, so release only drops the row.
    expect(fetchCalls.some((c) => c.method === "DELETE")).toBe(false);
    expect(deleteSandboxInstanceMock).toHaveBeenCalled();
    expect(
      fetchCalls.some((c) => c.method === "POST" && c.path === "/v1/sandboxes"),
    ).toBe(true);
    expect(execCalls().every((c) => c.path.includes("/sbx_new/"))).toBe(true);
  });

  it.each([
    { name: "the host says it runs", looks: [500], kept: true },
    { name: "the host cannot say", looks: [500, 503], kept: true },
    { name: "the host answers 404", looks: [404, 404], kept: false },
  ])(
    "takes a stored sandbox as gone only on the host's word: $name",
    async ({ looks, kept }): Promise<void> => {
      storedSandboxExternalId = "sbx_stored";
      failedLooks = [...looks];
      const executor = await newExecutor({
        provider: "sandbox",
        persistent: true,
        options: { workdirUrl: BASE },
      });
      const run = executor.run({
        code: "echo again",
        reservationKey: "tool:acct_1",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      });

      if (kept)
        await expect(run).rejects.toThrow(
          "[500 failed] no such file or directory",
        );
      else await run;
      expect(fetchCalls.some((c) => c.method === "DELETE")).toBe(false);
      expect(storedSandboxExternalId).toBe(kept ? "sbx_stored" : "sbx_new");
    },
  );

  it.each([
    { name: "the host says it runs", looks: [500], kept: true },
    { name: "the host answers 404", looks: [404, 404], kept: false },
  ])(
    "tells a harness its machine is gone only on the host's word: $name",
    async ({ looks, kept }): Promise<void> => {
      const { SandboxGoneError } =
        await import("../src/harness/sandbox/utils.ts");
      storedSandboxExternalId = "sbx_stored";
      failedLooks = [...looks];
      const executor = await newExecutor({
        provider: "sandbox",
        persistent: true,
        options: { workdirUrl: BASE },
      });
      const failure = await executor
        .resumeHarnessReservation({ reservationKey: "harness:session-1" })
        .catch((error: unknown): unknown => error);

      expect(failure).toBeInstanceOf(Error);
      expect(failure instanceof SandboxGoneError).toBe(!kept);
      expect(storedSandboxExternalId === "sbx_stored").toBe(kept);
    },
  );

  it.each([
    {
      name: "its resume hook fails",
      hook: { exit_code: 1, stdout: "", stderr: "No such file or directory" },
      execs: [],
    },
    { name: "the host fails the hook", hook: execResult, execs: [500] },
  ])(
    "keeps the conversation on a live machine when $name",
    async ({ hook, execs }): Promise<void> => {
      const { openAiSdkHarnessSession } =
        await import("../src/harness/ai-sdk-harness/session.ts");
      storedSandboxExternalId = "sbx_stored";
      execResult = hook;
      failedExecs = [...execs];
      const executor = await newExecutor({
        provider: "sandbox",
        persistent: true,
        onResume: ["cat settings.json"],
        options: { workdirUrl: BASE },
      });
      const createSession = mock(async (): Promise<never> => {
        throw new Error("a new conversation");
      });

      await expect(
        openAiSdkHarnessSession({
          abortSignal: new AbortController().signal,
          machine: "workdir:machine",
          agent: { createSession: createSession } as never,
          sandbox: {
            createSession: createSession,
            resumeSession: (): Promise<unknown> =>
              executor.resumeHarnessReservation({
                reservationKey: "harness:session-1",
              }),
          } as never,
          stored: {
            harnessType: "opencode",
            sessionId: "native-session",
            resumeState: { type: "resume-session" } as never,
            machine: "workdir:machine",
          },
          type: "opencode",
        }),
      ).rejects.toThrow(/no such file or directory/i);
      expect(createSession).not.toHaveBeenCalled();
      expect(storedSandboxExternalId).toBe("sbx_stored");
    },
  );

  it.each([
    { status: 500, kept: true },
    { status: 404, kept: false },
  ])(
    "releases a sandbox whose host answers $status only if that means gone",
    async ({ status, kept }): Promise<void> => {
      storedSandboxExternalId = "sbx_stored";
      failedLooks = [status];
      const executor = await newExecutor({
        provider: "sandbox",
        persistent: true,
        options: { workdirUrl: BASE },
      });
      const release = executor.release({ namespace: NS });

      if (kept) await expect(release).rejects.toThrow("no such file");
      else await release;
      expect(storedSandboxExternalId === "sbx_stored").toBe(kept);
    },
  );

  it.each([{ state: "failed" }, { state: "running" }])(
    "keeps a $state sandbox when the answer to its delete is unclear",
    async ({ state }): Promise<void> => {
      storedSandboxExternalId = "sbx_stored";
      reconnectState = state;
      failedDelete = 500;
      const executor = await newExecutor({
        provider: "sandbox",
        persistent: true,
        options: { workdirUrl: BASE },
      });

      await expect(executor.release({ namespace: NS })).rejects.toThrow(
        "no such file",
      );
      expect(storedSandboxExternalId === "sbx_stored").toBe(true);
    },
  );

  it("does not replace a failed sandbox whose delete gets an unclear answer", async (): Promise<void> => {
    storedSandboxExternalId = "sbx_stored";
    reconnectState = "failed";
    failedDelete = 500;
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      options: { workdirUrl: BASE },
    });

    await expect(
      executor.run({
        code: "echo again",
        reservationKey: "tool:acct_1",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      }),
    ).rejects.toThrow("no such file");
    expect(storedSandboxExternalId === "sbx_stored").toBe(true);
  });

  it("keeps the record when the host does not answer a delete in time", async (): Promise<void> => {
    storedSandboxExternalId = "sbx_stored";
    reconnectState = "failed";
    pendingDelete = new Promise<void>((): void => {});
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      options: { workdirUrl: BASE },
    });
    jest.useFakeTimers();
    const release = executor
      .release({ namespace: NS })
      .catch((error: unknown): unknown => error);
    while (!fetchCalls.some((c): boolean => c.method === "DELETE"))
      await Promise.resolve();
    jest.advanceTimersByTime(60_000);
    jest.useRealTimers();

    expect(String(await release)).toContain("did not answer for sandbox");
    expect(storedSandboxExternalId).toBe("sbx_stored");
  });

  it.each([
    {
      name: "status",
      look: (executor: WorkdirExecutor): Promise<unknown> =>
        executor.getInstanceInfo({ namespace: NS }),
    },
    {
      name: "background job",
      look: (executor: WorkdirExecutor): Promise<unknown> =>
        executor.readJob(JOB_READ),
    },
  ])(
    "gives up on a $name the host does not answer in time",
    async ({ look }): Promise<void> => {
      storedSandboxExternalId = "sbx_stored";
      const executor = await newExecutor({
        provider: "sandbox",
        persistent: true,
        options: { workdirUrl: BASE },
      });
      const asked = Promise.withResolvers<void>();
      globalThis.fetch = ((): Promise<Response> => {
        asked.resolve();

        return new Promise((): void => {});
      }) as unknown as typeof fetch;
      jest.useFakeTimers();
      const info = look(executor).catch((error: unknown): unknown => error);
      await asked.promise;
      jest.advanceTimersByTime(60_000);
      jest.useRealTimers();

      expect(String(await info)).toContain("did not answer for sandbox");
    },
  );

  it.each([
    { name: "a page", body: "<h1>Tunnel not found</h1>" },
    { name: "no body", body: "" },
    { name: "JSON of its own", body: '{"message":"route missing"}' },
  ])(
    "keeps a sandbox when a proxy answers 404 with $name",
    async ({ body }): Promise<void> => {
      storedSandboxExternalId = "sbx_stored";
      const executor = await newExecutor({
        provider: "sandbox",
        persistent: true,
        options: { workdirUrl: BASE },
      });
      globalThis.fetch = (async (): Promise<Response> =>
        new Response(body, { status: 404 })) as unknown as typeof fetch;

      await expect(executor.release({ namespace: NS })).rejects.toThrow();
      await expect(
        executor.run({
          code: "echo again",
          reservationKey: "tool:acct_1",
          timeoutSeconds: 30,
          outputLimitBytes: 4096,
        }),
      ).rejects.toThrow();
      expect(storedSandboxExternalId).toBe("sbx_stored");
    },
  );

  it.each([
    { status: 500, state: null },
    { status: 404, state: "terminating" },
  ])(
    "reports $state for a sandbox whose host answers $status",
    async ({ status, state }): Promise<void> => {
      storedSandboxExternalId = "sbx_stored";
      failedLooks = [status];
      const executor = await newExecutor({
        provider: "sandbox",
        persistent: true,
        options: { workdirUrl: BASE },
      });
      const info = executor.getInstanceInfo({ namespace: NS });

      if (state === null) await expect(info).rejects.toThrow("no such file");
      else expect(await info).toMatchObject({ state: state });
    },
  );

  it.each([
    { status: 500, gone: false },
    { status: 404, gone: true },
  ])(
    "settles a background job as gone when the host answers $status: $gone",
    async ({ status, gone }): Promise<void> => {
      const { SandboxGoneError } =
        await import("../src/harness/sandbox/utils.ts");
      failedLooks = [status];
      const executor = await newExecutor({
        provider: "sandbox",
        persistent: true,
        options: { workdirUrl: BASE },
      });

      const error = await executor
        .readJob(JOB_READ)
        .catch((caught: unknown): unknown => caught);

      expect(error).toBeInstanceOf(Error);
      expect(error instanceof SandboxGoneError).toBe(gone);
    },
  );

  it("reports a failed sandbox as error with workdir's reason", async (): Promise<void> => {
    storedSandboxExternalId = "sbx_stored";
    reconnectState = "failed";
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      options: { workdirUrl: BASE },
    });

    expect(await executor.getInstanceInfo({ namespace: NS })).toEqual({
      externalId: "sbx_stored",
      state: "error",
      errorMessage: "standby failed: snapshot boom",
    });
  });

  it("retires a reserved sandbox that outlived lifecycle.maxLifetimeSeconds", async (): Promise<void> => {
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      lifecycle: { idleTimeoutSeconds: 120, maxLifetimeSeconds: 900 },
      options: { workdirUrl: BASE },
    });

    storedSandboxExternalId = "sbx_stored";
    storedReservedAt = Date.now() - 901_000;
    await executor.run({
      code: "echo expired",
      reservationKey: "tool:acct_1",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });
    expect(fetchCalls.some((c) => c.method === "DELETE")).toBe(true);
    expect(
      fetchCalls.some((c) => c.method === "POST" && c.path === "/v1/sandboxes"),
    ).toBe(true);
    expect(fetchCalls.some((c) => c.path.endsWith("/resume"))).toBe(false);
  });

  it("makes no sandbox for a workspace named by its key alone", async (): Promise<void> => {
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      lifecycle: { idleTimeoutSeconds: 120, maxLifetimeSeconds: 900 },
      options: { workdirUrl: BASE },
    });
    const byKey = (): Promise<SandboxRunResult> =>
      executor.run({
        code: "echo kept > a.txt",
        reservationKey: `${NS}@sb_1`,
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      });
    const ended = [
      { id: "sbx_gone", state: "deleted", reservedAt: Date.now() },
      { id: "sbx_old", state: "running", reservedAt: Date.now() - 3600_000 },
      { id: null, state: "running", reservedAt: Date.now() },
    ];
    for (const { id, state, reservedAt } of ended) {
      storedSandboxExternalId = id;
      reconnectState = state;
      storedReservedAt = reservedAt;

      await expect(byKey()).rejects.toThrow("agent's next use");
    }

    expect(createBody()).toEqual({});
    expect(execCalls()).toEqual([]);
    // Kept, so the sweep that ends expired reservations still finds it.
    expect(deleteSandboxInstanceMock).not.toHaveBeenCalled();
  });

  it("keeps a sandbox whose workspace cannot be saved: a release and a run past its lifetime both fail", async (): Promise<void> => {
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      lifecycle: { idleTimeoutSeconds: 120, maxLifetimeSeconds: 900 },
      options: { workdirUrl: BASE },
    });
    storedSandboxExternalId = "sbx_stored";
    storedReservedAt = Date.now() - 901_000;
    drainExitCode = 5;
    drainError = "the server is away";

    await expect(executor.release({ namespace: NS })).rejects.toThrow(
      "its workspace's last writes are not saved yet: /ws: the server is away",
    );
    expect(deleteSandboxInstanceMock).not.toHaveBeenCalled();
    expect(fileSystemCalls).not.toContain(`POST /v1/disks/${NS}/revoke`);

    await expect(
      executor.run({
        code: "echo still here",
        reservationKey: NS,
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      }),
    ).rejects.toThrow("The sandbox was kept");
    expect(fetchCalls.some((c) => c.method === "DELETE")).toBe(false);
    expect(
      fetchCalls.some((c) => c.method === "POST" && c.path === "/v1/sandboxes"),
    ).toBe(false);
  });

  it.each([
    ["stopped", ["resume", "down", "delete"]],
    ["failed", ["delete"]],
  ])(
    "deletes a %s sandbox that had a workspace only with its loss told",
    async (state, order): Promise<void> => {
      tellNotice(withOwed(NS, {}));
      const executor = await newExecutor({
        provider: "sandbox",
        persistent: true,
        options: { workdirUrl: BASE },
      });
      storedSandboxExternalId = "sbx_stored";
      reconnectState = state;
      drainExitCode = WRITES_LOST_EXIT;
      drainError = "the mount ended while it held changes";
      await executor.release({ namespace: NS, mountRoot: "/mnt/workspaces" });

      expect(
        fetchCalls.flatMap(({ method, path, body }): string[] => {
          if (method === "DELETE") return ["delete"];
          if (path.endsWith("/resume")) return ["resume"];

          return String(body?.cmd).includes("session down") ? ["down"] : [];
        }),
      ).toEqual(order);
      expect(tellNotice(withOwed(NS, {}))).toContain(
        "deleted before everything was saved",
      );
    },
  );

  it("has nothing to save in an image without file-system, unless a workspace was mounted there", async (): Promise<void> => {
    const root = mkdtempSync(join(tmpdir(), "no-file-system-"));
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      options: { workdirUrl: BASE },
    });
    const release = async (): Promise<void> => {
      storedSandboxExternalId = "sbx_stored";
      await executor.release({ namespace: NS, mountRoot: root });
    };
    const deletes = (): number =>
      fetchCalls.filter((c) => c.method === "DELETE").length;
    imageHasNoFileSystem = true;
    try {
      getSandboxReservationRecordMock.mockResolvedValueOnce({
        externalId: "sbx_stored",
        claimedAt: Date.now(),
        mountRoot: root,
      });
      expect(await executor.snapshot({ namespace: NS })).toMatchObject({
        snapshotId: "snap_1",
      });
      await release();
      expect(deletes()).toBe(1);
      expect(withOwed(NS, {})).toEqual({});

      mkdirSync(join(root, `.${NS}.file-system`));
      await expect(release()).rejects.toThrow("The sandbox was kept");
      expect(deletes()).toBe(1);
      expect(deleteSandboxInstanceMock).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps a reserved sandbox that is still inside its max lifetime", async (): Promise<void> => {
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      lifecycle: { idleTimeoutSeconds: 120, maxLifetimeSeconds: 900 },
      options: { workdirUrl: BASE },
    });

    storedSandboxExternalId = "sbx_stored";
    storedReservedAt = Date.now() - 60_000;
    reconnectState = "stopped";
    await executor.run({
      code: "echo fresh",
      reservationKey: "tool:acct_1",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });
    expect(fetchCalls.some((c) => c.method === "DELETE")).toBe(false);
    expect(
      fetchCalls.some((c) => c.method === "POST" && c.path === "/v1/sandboxes"),
    ).toBe(false);
    expect(fetchCalls.some((c) => c.path.endsWith("/resume"))).toBe(true);
  });

  it("never expires a reserved sandbox when no max lifetime is configured", async (): Promise<void> => {
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      options: { workdirUrl: BASE },
    });

    storedSandboxExternalId = "sbx_stored";
    storedReservedAt = Date.now() - 30 * 24 * 60 * 60 * 1000;
    await executor.run({
      code: "echo ancient",
      reservationKey: "tool:acct_1",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });
    expect(fetchCalls.some((c) => c.method === "DELETE")).toBe(false);
    expect(
      fetchCalls.some((c) => c.method === "POST" && c.path === "/v1/sandboxes"),
    ).toBe(false);
  });

  it("clamps auto_stop_seconds into the range workdir accepts", async (): Promise<void> => {
    // Accounts may set up to a week; workdir 400s anything over an hour, failing every create.
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      lifecycle: { idleTimeoutSeconds: 7 * 24 * 60 * 60 },
      options: { workdirUrl: BASE },
    });

    await executor.run({
      code: "echo clamp",
      reservationKey: "tool:acct_1",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });
    expect(createBody().auto_stop_seconds).toBe(60 * 60);
  });

  it("runs onCreate/onResume lifecycle hooks for a persistent sandbox", async () => {
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      onCreate: ["echo create > hook.txt"],
      onResume: ["echo resume >> hook.txt"],
      options: { workdirUrl: BASE },
    });

    await executor.run({
      code: "cat hook.txt",
      reservationKey: "tool:acct_1",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });
    expect(
      execCalls().find((c) =>
        String(c.body?.cmd).includes("echo create > hook.txt"),
      ),
    ).toBeTruthy();
  });
});

describe("WorkdirSandboxExecutor background jobs", () => {
  it("launches a detached job through exec for a persistent sandbox", async () => {
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      options: { workdirUrl: BASE },
    });

    const handle = await executor.runBackground({
      code: "node runner.js",
      reservationKey: "tool:acct_1",
      jobId: "job_test",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    expect(handle).toEqual({ jobId: "job_test", externalId: "sbx_new" });
    const launch = execCalls().find((c) =>
      String(c.body?.cmd).includes("setsid bash -c"),
    );
    expect(launch).toBeTruthy();
    expect(String(launch!.body?.cmd)).toContain("job_test.running");
  });

  it("mounts the workspace before launching a job", async (): Promise<void> => {
    storedSandboxExternalId = "sbx_stored";
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      options: { workdirUrl: BASE, workspaceRoot: "/mnt/workspaces" },
    });

    await executor.runBackground({
      code: "node runner.js",
      namespace: NS,
      workspaceRoot: "/mnt/workspaces",
      jobId: "job_test",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    const commands = execCommands();
    expect(commands).toHaveLength(2);
    expect(commands[0]).toContain("file-system session up ");
    expect(commands[1]).toStartWith(
      `exec file-system session exec '/mnt/workspaces/${NS}' -- bash -c `,
    );
    expect(commands[1]).toContain("setsid bash -c");
  });

  it("requires a persistent reservation for background jobs", async () => {
    const executor = await newExecutor({
      provider: "sandbox",
      options: { workdirUrl: BASE },
    });
    await expect(
      executor.runBackground({
        code: "x",
        jobId: "job_test",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      }),
    ).rejects.toThrow(
      "background jobs require a persistent workdir sandbox reservation key",
    );
  });
});

describe("WorkdirSandboxExecutor lifecycle", () => {
  it("runs lifecycle hooks when Harness acquires or resumes a reservation", async () => {
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      onCreate: ["echo create > hook.txt"],
      onResume: ["echo resume >> hook.txt"],
      options: { workdirUrl: BASE },
    });

    await executor.acquireHarnessReservation({
      reservationKey: "harness:session-1",
    });
    expect(
      execCalls().some((call) =>
        String(call.body?.cmd).includes("echo create > hook.txt"),
      ),
    ).toBe(true);

    fetchCalls = [];
    await executor.resumeHarnessReservation({
      reservationKey: "harness:session-1",
    });
    expect(
      execCalls().some((call) =>
        String(call.body?.cmd).includes("echo resume >> hook.txt"),
      ),
    ).toBe(true);
  });

  it("starts a harness machine that shares the agent's sandbox, and starts it again once it ended", async (): Promise<void> => {
    const { sharedHarnessKey } = await import("./helpers/reservation-keys.ts");
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      options: { workdirUrl: BASE },
    });
    const reservation = { reservationKey: sharedHarnessKey("sandbox") };

    expect(await executor.acquireHarnessReservation(reservation)).toMatchObject(
      { isFirstCreate: true },
    );
    reconnectState = "deleted";
    expect(await executor.acquireHarnessReservation(reservation)).toMatchObject(
      { isFirstCreate: true },
    );
  });

  it("reports whether a Harness reservation won the existing atomic create claim", async () => {
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      options: { workdirUrl: BASE },
    });

    const first = await executor.acquireHarnessReservation({
      reservationKey: "harness:session-1",
    });
    expect(first.sandbox.id).toBe("sbx_new");
    expect(first.isFirstCreate).toBe(true);

    fetchCalls = [];
    const existing = await executor.acquireHarnessReservation({
      reservationKey: "harness:session-1",
    });
    expect(existing.sandbox.id).toBe("sbx_new");
    expect(existing.isFirstCreate).toBe(false);
    expect(
      fetchCalls.some(
        (call) => call.method === "POST" && call.path === "/v1/sandboxes",
      ),
    ).toBe(false);
  });

  it.each([
    ["committed, drops the record once the new sandbox is deleted", true, null],
    [
      "committed, keeps and shows a sandbox the host will not delete",
      true,
      500,
    ],
    ["never landed, leaves it to Convex to refuse the row", false, 500],
    ["committed, counts a sandbox the host does not know as gone", true, 404],
  ])("after a rejected claim that %s", async (_name, landed, refusal) => {
    failedDelete = refusal;
    claimSandboxInstanceMock.mockImplementationOnce(
      async (_provider, _key, externalId): Promise<boolean> => {
        if (landed) storedSandboxExternalId = externalId;
        throw new Error("claim response lost");
      },
    );
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      controlPlane: { accountId: "acct_1", sandboxId: "sandbox_1" },
      options: { workdirUrl: BASE },
    });

    await expect(
      executor.acquireHarnessReservation({
        reservationKey: "harness:session-1",
      }),
    ).rejects.toThrow("claim response lost");

    expect(
      fetchCalls.some(
        (call) =>
          call.method === "DELETE" && call.path === "/v1/sandboxes/sbx_new",
      ),
    ).toBe(true);
    const refused = refusal === 500;
    expect(deleteSandboxInstanceMock.mock.calls).toEqual(
      refused ? [] : [["sandbox", "harness:session-1", "acct_1", "sbx_new"]],
    );
    expect(storedSandboxExternalId).toBe(landed && refused ? "sbx_new" : null);
    expect(upsertSandboxInstanceMock).toHaveBeenCalledTimes(refused ? 1 : 0);
  });

  it("shows no sandbox it deleted when a rejected claim's record stays", async () => {
    claimSandboxInstanceMock.mockImplementationOnce(
      async (_provider, _key, externalId): Promise<boolean> => {
        storedSandboxExternalId = externalId;
        throw new Error("claim response lost");
      },
    );
    deleteSandboxInstanceMock.mockImplementationOnce(async () => {
      throw new Error("Convex is away");
    });
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      controlPlane: { accountId: "acct_1", sandboxId: "sandbox_1" },
      options: { workdirUrl: BASE },
    });

    await expect(
      executor.acquireHarnessReservation({
        reservationKey: "harness:session-1",
      }),
    ).rejects.toThrow("claim response lost");

    expect(storedSandboxExternalId).toBe("sbx_new");
    expect(upsertSandboxInstanceMock).not.toHaveBeenCalled();
  });

  it("deletes its own sandbox after a lost claim even when the winner cannot be read", async () => {
    claimSandboxInstanceMock.mockImplementationOnce(async () => {
      getSandboxReservationRecordMock.mockImplementationOnce(async () => {
        throw new Error("Convex is away");
      });

      return false;
    });
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      options: { workdirUrl: BASE },
    });

    await expect(
      executor.acquireHarnessReservation({
        reservationKey: "harness:session-1",
      }),
    ).rejects.toThrow("Convex is away");

    expect(
      fetchCalls.some(
        (call) =>
          call.method === "DELETE" && call.path === "/v1/sandboxes/sbx_new",
      ),
    ).toBe(true);
  });

  it("cleans up a newly claimed reservation when its lifecycle fails", async () => {
    execResult = {
      exit_code: 1,
      stdout: "",
      stderr: "pnpm setup failed",
    };
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      onCreate: ["npm install --global pnpm@10.34.5"],
      options: { workdirUrl: BASE },
    });

    await expect(
      executor.acquireHarnessReservation({
        reservationKey: "harness:session-1",
      }),
    ).rejects.toThrow("pnpm setup failed");

    expect(
      fetchCalls.some(
        (call) =>
          call.method === "DELETE" && call.path === "/v1/sandboxes/sbx_new",
      ),
    ).toBe(true);
    expect(storedSandboxExternalId).toBeNull();
  });

  it("resumes only an existing Harness reservation", async () => {
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      options: { workdirUrl: BASE },
    });
    await expect(
      executor.resumeHarnessReservation({ reservationKey: "harness:missing" }),
    ).rejects.toThrow("no reserved workdir sandbox");

    storedSandboxExternalId = "sbx_stored";
    reconnectState = "stopped";
    expect(
      (
        await executor.resumeHarnessReservation({
          reservationKey: "harness:session-1",
        })
      ).id,
    ).toBe("sbx_stored");
    expect(fetchCalls.some((call) => call.path.endsWith("/resume"))).toBe(true);
  });

  it("suspends, resumes, snapshots, and reports instance info for a reserved sandbox", async () => {
    storedSandboxExternalId = "sbx_stored";
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      options: { workdirUrl: BASE },
    });

    await executor.suspend({ namespace: NS });
    expect(
      fetchCalls.some((c) => c.path === "/v1/sandboxes/sbx_stored/pause"),
    ).toBe(true);

    fetchCalls = [];
    await executor.resume({ namespace: NS });
    expect(
      fetchCalls.some((c) => c.path === "/v1/sandboxes/sbx_stored/resume"),
    ).toBe(true);

    fetchCalls = [];
    const snap = await executor.snapshot({ namespace: NS });
    expect(snap).toEqual({ snapshotId: "snap_1", externalImageId: "img_1" });

    fetchCalls = [];
    reconnectState = "standby";
    const info = await executor.getInstanceInfo({ namespace: NS });
    expect(info).toEqual({ externalId: "sbx_stored", state: "suspended" });
  });

  it.each([
    [0, true],
    [5, false],
    [WRITES_LOST_EXIT, true],
  ])(
    "a pause after a flush that exits %i goes on: %p",
    async (exitCode, paused) => {
      storedSandboxExternalId = "sbx_stored";
      drainExitCode = exitCode;
      drainError = "not saved";
      const executor = await newExecutor({
        provider: "sandbox",
        persistent: true,
        options: { workdirUrl: BASE },
      });

      const suspend = executor.suspend({ namespace: NS });
      if (paused) await suspend;
      else await expect(suspend).rejects.toThrow("not saved");
      expect(
        fetchCalls
          .map((call) => call.path.split("/").pop())
          .filter((verb) => verb === "exec" || verb === "pause"),
      ).toEqual(paused ? ["exec", "pause"] : ["exec"]);
      expect(execCommands()[0]).toContain("file-system session flush ");
    },
  );

  it("carries what was lost with every result until a reader got it", async () => {
    mountAnswer = { notice: { id: 7, text: "killed" } };
    storedSandboxExternalId = "sbx_stored";
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      options: { workdirUrl: BASE },
    });
    const run = (): Promise<SandboxRunResult> =>
      executor.run({
        code: "echo hi",
        namespace: NS,
        workspaceRoot: "/mnt/workspaces",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      });

    await run();
    const second = await run();
    expect(tellNotice(second)).toContain("killed");
    await run();

    const mounts = execCommands().filter((cmd) => cmd.includes("session up"));
    expect(mounts.map((cmd) => cmd.includes(" --ack 7 "))).toEqual([
      false,
      false,
      true,
    ]);
  });

  it("copies the disk only once a command that is mounting has run", async () => {
    storedSandboxExternalId = "sbx_stored";
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      options: { workdirUrl: BASE },
    });
    let snapshot: Promise<unknown> | undefined;
    duringExec = async (): Promise<void> => {
      if (snapshot) return;
      snapshot = executor.snapshot({ namespace: NS });
      await Bun.sleep(30);
    };

    await executor.run({
      code: "echo the-command",
      namespace: NS,
      workspaceRoot: "/mnt/workspaces",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });
    await snapshot;

    const command = fetchCalls.findIndex((call) =>
      String(call.body?.cmd).includes("the-command"),
    );
    const copied = fetchCalls.findIndex((call) =>
      call.path.endsWith("/snapshot"),
    );
    expect(command).toBeGreaterThan(0);
    expect(copied).toBeGreaterThan(command);
  });

  it.each(["release", "suspend"] as const)(
    "%s saves a stopped sandbox that a run started before it got its turn",
    async (verb) => {
      storedSandboxExternalId = "sbx_stored";
      reconnectState = "stopped";
      const executor = await newExecutor({
        provider: "sandbox",
        persistent: true,
        options: { workdirUrl: BASE },
      });
      const running = Promise.withResolvers<void>();
      const command = inSandbox("sbx_stored", () => running.promise);
      const ended = executor[verb]({ namespace: NS });
      await Bun.sleep(5);
      reconnectState = "running";
      running.resolve();
      await Promise.all([command, ended]);

      expect(execCommands().at(-1)).toContain(
        verb === "release"
          ? "file-system session down "
          : "file-system session flush ",
      );
    },
  );

  it("starts a stopped sandbox to clear its mounts before a snapshot", async () => {
    storedSandboxExternalId = "sbx_stored";
    reconnectState = "stopped";
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      options: { workdirUrl: BASE },
    });
    await executor.snapshot({ namespace: NS });

    const verbs = fetchCalls.map(({ path, body }) =>
      String(body?.cmd).includes("session down --clear")
        ? "clear"
        : (path.split("/").pop() ?? ""),
    );
    expect(
      verbs.filter((verb) => ["resume", "clear", "snapshot"].includes(verb)),
    ).toEqual(["resume", "clear", "snapshot"]);
  });

  it("ends the tokens a copy could hold, and deletes the copy when that fails", async (): Promise<void> => {
    storedSandboxExternalId = "sbx_stored";
    for (let snapshots = 0; snapshots < 2; snapshots += 1)
      getSandboxReservationRecordMock.mockResolvedValueOnce({
        externalId: "sbx_stored",
        claimedAt: Date.now(),
        mountRoot: "/mnt/workspaces",
      });
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      options: { workdirUrl: BASE },
    });
    const copied = (): string[] =>
      fetchCalls
        .filter(
          ({ path }) => path.endsWith("/snapshot") || path.includes("img"),
        )
        .map(({ method, path }) => `${method} ${path}`);
    try {
      expect(await executor.snapshot({ namespace: NS })).toEqual({
        snapshotId: "snap_1",
        externalImageId: "img_1",
      });
      expect(fileSystemCalls.at(-1)).toBe(`POST /v1/disks/${NS}/revoke`);

      fileSystemAway = true;
      await expect(executor.snapshot({ namespace: NS })).rejects.toThrow(
        "Nothing was captured",
      );
    } finally {
      fileSystemAway = false;
    }

    expect(copied()).toEqual([
      "POST /v1/sandboxes/sbx_stored/snapshot",
      "POST /v1/sandboxes/sbx_stored/snapshot",
      "DELETE /v1/images/img_1",
    ]);
  });

  it("takes no snapshot while a workspace mount cannot save what it holds", async () => {
    storedSandboxExternalId = "sbx_stored";
    drainExitCode = 4;
    drainError = "in use by node (pid 41)";
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      options: { workdirUrl: BASE },
    });

    await expect(executor.snapshot({ namespace: NS })).rejects.toThrow(
      "Nothing was captured: /ws: in use by node (pid 41)",
    );
    expect(fetchCalls.some((call) => call.path.endsWith("/snapshot"))).toBe(
      false,
    );
  });

  it.each(["run", "release"] as const)(
    "a %s keeps a live sandbox when its host name fails to resolve for a moment",
    async (verb) => {
      storedSandboxExternalId = "sbx_live";
      const executor = await newExecutor({
        provider: "sandbox",
        persistent: true,
        options: { workdirUrl: BASE },
      });
      // The words Bun 1.4 gives a failed lookup, on the first request only.
      fetchMock.mockImplementationOnce(async (): Promise<Response> => {
        throw Object.assign(
          new TypeError("getaddrinfo ENOTFOUND workdir.test"),
          { code: "ENOTFOUND" },
        );
      });

      await expect(
        executor[verb]({
          code: "pwd",
          namespace: NS,
          timeoutSeconds: 30,
          outputLimitBytes: 4096,
        }),
      ).rejects.toThrow("ENOTFOUND");
      expect(fetchCalls).toEqual([]);
      expect(storedSandboxExternalId).toBe("sbx_live");
    },
  );

  it("releases a reserved sandbox and drops its instance record", async () => {
    storedSandboxExternalId = "sbx_stored";
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      options: { workdirUrl: BASE },
    });

    await executor.release({ namespace: NS });
    const deleted = fetchCalls.findIndex(
      (c) => c.method === "DELETE" && c.path === "/v1/sandboxes/sbx_stored",
    );
    // Every file system mount it holds ships what it has before the sandbox goes.
    const drained = fetchCalls.findIndex(
      (c) =>
        c.path.endsWith("/exec") &&
        String(c.body?.cmd).includes(
          "file-system session down --stop-users 10",
        ),
    );
    expect(drained).toBeGreaterThanOrEqual(0);
    expect(deleted).toBeGreaterThan(drained);
    // A token copied out of the sandbox stops working once it is released.
    expect(fileSystemCalls).toContain(`POST /v1/disks/${NS}/revoke`);
    expect(deleteSandboxInstanceMock).toHaveBeenCalledWith(
      "sandbox",
      NS,
      undefined,
      "sbx_stored",
    );
  });

  it("types a 503 on the create as a capacity refusal, and a 503 on exec as an error", async (): Promise<void> => {
    const { SandboxCapacityError } =
      await import("../src/harness/sandbox/utils.ts");
    const executor = await newExecutor({
      provider: "sandbox",
      options: { workdirUrl: BASE },
    });
    createRefusal = 503;
    await expect(
      executor.run({
        code: "echo hi",
        timeoutSeconds: 10,
        outputLimitBytes: 4096,
      }),
    ).rejects.toBeInstanceOf(SandboxCapacityError);

    createRefusal = null;
    execRefusal = 503;
    await expect(
      executor.run({
        code: "echo hi",
        timeoutSeconds: 10,
        outputLimitBytes: 4096,
      }),
    ).rejects.not.toBeInstanceOf(SandboxCapacityError);
  });

  it("tears down the named sandbox, not the one another acquire re-claimed", async (): Promise<void> => {
    // The caller read sbx_old; the key now points at sbx_new, which stays.
    storedSandboxExternalId = "sbx_new";
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      options: { workdirUrl: BASE },
    });

    await executor.release({ namespace: NS, expectedExternalId: "sbx_old" });
    expect(
      fetchCalls.filter((c) => c.method === "DELETE").map((c) => c.path),
    ).toEqual(["/v1/sandboxes/sbx_old"]);
    expect(deleteSandboxInstanceMock.mock.calls[0]?.[3]).toBe("sbx_old");
  });

  it("returns null instance info when nothing is reserved", async () => {
    const executor = await newExecutor({
      provider: "sandbox",
      persistent: true,
      options: { workdirUrl: BASE },
    });
    expect(await executor.getInstanceInfo({ namespace: NS })).toBeNull();
  });
});
