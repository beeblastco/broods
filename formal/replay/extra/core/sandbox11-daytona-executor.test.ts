import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import type { DaytonaSandboxExecutor as Executor } from "../../../../apps/core/src/harness/sandbox/daytona-executor.ts";
import * as instanceStore from "../../../../apps/core/src/harness/sandbox/instance-store.ts";
import type {
  SandboxExecutorConfig,
  SandboxReservationRecord,
} from "../../../../apps/core/src/harness/sandbox/types.ts";
import * as sandboxInstances from "../../../../apps/core/src/shared/convex/sandbox-instances.ts";
import {
  sessionStdout,
  startFakeFileSystem,
} from "../../../../apps/core/tests/helpers/file-system.ts";

interface Reply {
  exitCode: number;
  output?: string;
}

interface Ran {
  reason: "exited";
  exitCode: number;
  stdout: string;
  stderr: string;
  output: string;
}

interface FakeDaytona {
  id: string;
  state: string;
  cpu: number;
  memory: number;
  disk: number;
  start: () => Promise<void>;
  delete: () => Promise<void>;
  updateLifecyclePolicy: (policy: object) => Promise<object>;
  lifecyclePolicy: { idleExpirySeconds?: number };
  process: { run: (...args: unknown[]) => Promise<Ran> };
}

type Spy = { mockRestore: () => void };

const KEY = "custom-tool:acct_1:key";
let spies: Spy[] = [];
let replies: Reply[] = [];
let commands: unknown[][] = [];
let getImpl: (id: string) => Promise<FakeDaytona> = async (
  id: string,
): Promise<FakeDaytona> => box(id);
let createImpl: () => Promise<FakeDaytona> = async (): Promise<FakeDaytona> =>
  box("fresh");
let made: FakeDaytona[] = [];
let starts: string[] = [];
let policies: object[] = [];
let deletes: string[] = [];
let creates: unknown[] = [];

function box(id: string, state = "started"): FakeDaytona {
  const sandbox: FakeDaytona = {
    id: id,
    state: state,
    cpu: 2,
    memory: 4,
    disk: 10,
    start: async (): Promise<void> => {
      starts.push(id);
    },
    delete: async (): Promise<void> => {
      deletes.push(id);
    },
    lifecyclePolicy: { idleExpirySeconds: 900 },
    updateLifecyclePolicy: async (policy: object): Promise<object> => {
      policies.push(policy);

      return {};
    },
    process: {
      run: async (...args: unknown[]): Promise<Ran> => {
        commands.push(args);
        const reply = replies.shift() ?? {
          exitCode: 0,
          output: sessionStdout(String(args[0])) || "ok\n",
        };
        const output = reply.output ?? "";

        return {
          reason: "exited",
          exitCode: reply.exitCode,
          stdout: output,
          stderr: "",
          output: output,
        };
      },
    },
  };
  made.push(sandbox);

  return sandbox;
}

// The SDK resolves only from apps/core, so its error class is faked by name as well.
class DaytonaError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

class RequestTimeoutError extends DaytonaError {
  constructor(message: string) {
    super(message, "REQUEST_TIMEOUT");
  }
}

class ImageBuildTimeoutError extends RequestTimeoutError {
  readonly reason?: string;
  constructor(message: string, options?: { reason?: string }) {
    super(message);
    this.reason = options?.reason;
  }
}

class LimitExceededError extends DaytonaError {
  readonly limit?: string;
  constructor(message: string, options?: { code?: string; limit?: string }) {
    super(message, options?.code ?? "LIMIT_EXCEEDED");
    this.limit = options?.limit;
  }
}

class SandboxTerminalStateError extends DaytonaError {
  readonly reason?: string;
  constructor(message: string, options?: { reason?: string }) {
    super(message, "CONFLICT");
    this.reason = options?.reason;
  }
}

class QueueTimeoutError extends SandboxTerminalStateError {}

await mock.module("@daytona/sdk/v2", () => ({
  DaytonaError: DaytonaError,
  DISABLED: -1,
  ImageBuildTimeoutError: ImageBuildTimeoutError,
  LimitExceededError: LimitExceededError,
  QueueTimeoutError: QueueTimeoutError,
  RequestTimeoutError: RequestTimeoutError,
  SandboxTerminalStateError: SandboxTerminalStateError,
}));

await mock.module("@daytona/sdk", () => ({
  Daytona: class {
    v2 = {
      create: (_image: unknown, options: unknown): Promise<FakeDaytona> => {
        creates.push(options);

        return createImpl();
      },
      get: (id: string): Promise<FakeDaytona> => getImpl(id),
      delete: async (id: string): Promise<void> => (await getImpl(id)).delete(),
    };
  },
}));

// Lazy: the executor imports the Daytona SDK eagerly, so the mock above must be in place first.
const { DaytonaSandboxExecutor } =
  await import("../../../../apps/core/src/harness/sandbox/daytona-executor.ts");

function config(
  extra: Partial<SandboxExecutorConfig> = {},
): SandboxExecutorConfig {
  return {
    provider: "daytona",
    persistent: true,
    controlPlane: {
      accountId: "acct_1",
      name: "box",
      specs: { vcpu: 1, memoryMb: 1024 },
    },
    options: { apiKey: "key" },
    ...extra,
  } as SandboxExecutorConfig;
}

// The row write is queued, so it reaches the spy a tick after the launch returns.
async function launch(
  executor: Executor,
  extra: Record<string, unknown> = {},
): Promise<Awaited<ReturnType<Executor["runBackground"]>>> {
  const handle = await executor.runBackground({
    code: "echo hi",
    reservationKey: KEY,
    timeoutSeconds: 30,
    outputLimitBytes: 1024,
    jobId: "job_1",
    ...extra,
  });
  await new Promise<void>((resolve): void => {
    setTimeout(resolve, 0);
  });

  return handle;
}

function stored(...ids: Array<string | undefined>): void {
  const spy = spyOn(instanceStore, "getSandboxReservationRecord");
  const row = (id: string | undefined): SandboxReservationRecord | null =>
    id ? { externalId: id, claimedAt: 0, expiresAt: 0 } : null;
  for (const id of ids) spy.mockResolvedValueOnce(row(id));
  spy.mockResolvedValue(null);
  spies.push(spy);
}

function gone(): Error {
  return Object.assign(new Error("sandbox not found"), { statusCode: 404 });
}

let claim: ReturnType<
  typeof spyOn<typeof instanceStore, "claimSandboxInstance">
>;
let removeRow: ReturnType<
  typeof spyOn<typeof instanceStore, "deleteSandboxInstance">
>;
let upsert: ReturnType<
  typeof spyOn<typeof sandboxInstances, "upsertSandboxInstance">
>;

beforeEach((): void => {
  replies = [];
  commands = [];
  made = [];
  starts = [];
  policies = [];
  deletes = [];
  creates = [];
  getImpl = async (id: string): Promise<FakeDaytona> => box(id);
  createImpl = async (): Promise<FakeDaytona> => box("fresh");
  claim = spyOn(instanceStore, "claimSandboxInstance").mockResolvedValue(true);
  removeRow = spyOn(instanceStore, "deleteSandboxInstance").mockResolvedValue(
    undefined,
  );
  upsert = spyOn(sandboxInstances, "upsertSandboxInstance").mockResolvedValue(
    undefined,
  );
  spies = [
    claim,
    removeRow,
    upsert,
    spyOn(instanceStore, "saveSandboxInstance").mockResolvedValue(undefined),
  ];
});

afterEach((): void => {
  for (const spy of spies) spy.mockRestore();
});

function clearFileSystemEnv(): void {
  for (const name of [
    "FILE_SYSTEM_URL",
    "FILE_SYSTEM_ADMIN_SECRET",
    "FILE_SYSTEM_TOKEN_SECRET",
    "FILE_SYSTEM_MOUNT_ADDRESS",
  ])
    delete process.env[name];
}

describe("daytona acquire", () => {
  test("restarts a stopped sandbox it reconnects to", async (): Promise<void> => {
    stored("ext-1");
    const stopped = box("ext-1", "stopped");
    getImpl = async (): Promise<FakeDaytona> => stopped;

    const handle = await launch(new DaytonaSandboxExecutor(config()));

    expect(handle).toEqual({ jobId: "job_1", externalId: "ext-1" });
    expect(starts).toEqual(["ext-1"]);
    expect(policies).toEqual([
      { idleExpirySeconds: -1 },
      { idleExpirySeconds: -1 },
    ]);
    expect(upsert).toHaveBeenCalledTimes(1);
  });

  test("recreates a sandbox the provider no longer has", async (): Promise<void> => {
    stored("ext-1");
    getImpl = async (): Promise<FakeDaytona> => {
      throw gone();
    };

    const handle = await launch(new DaytonaSandboxExecutor(config()));

    expect(handle.externalId).toBe("fresh");
    expect(removeRow).toHaveBeenCalledTimes(1);
  });

  test("keeps the stored sandbox on a transient lookup error", async (): Promise<void> => {
    stored("ext-1");
    getImpl = async (): Promise<FakeDaytona> => {
      throw new Error("upstream broke");
    };

    await expect(launch(new DaytonaSandboxExecutor(config()))).rejects.toThrow(
      "upstream broke",
    );
    expect(removeRow).toHaveBeenCalledTimes(0);
  });

  test("connects to the winner and drops its own sandbox when the claim is lost", async (): Promise<void> => {
    stored(undefined, "winner");
    claim.mockResolvedValue(false);

    const handle = await launch(new DaytonaSandboxExecutor(config()));

    expect(handle.externalId).toBe("winner");
    expect(deletes).toEqual(["fresh"]);
  });

  test("fails when the claim is lost and no winner row exists", async (): Promise<void> => {
    stored(undefined, undefined);
    claim.mockResolvedValue(false);

    await expect(launch(new DaytonaSandboxExecutor(config()))).rejects.toThrow(
      "lost create race",
    );
  });

  test("undoes both sides when the claim call fails", async (): Promise<void> => {
    stored(undefined);
    claim.mockRejectedValue(new Error("claim exploded"));

    await expect(launch(new DaytonaSandboxExecutor(config()))).rejects.toThrow(
      "claim exploded",
    );
    expect(deletes).toHaveLength(1);
    expect(removeRow).toHaveBeenCalledTimes(1);
  });

  test("turns a runner shortage into a capacity error", async (): Promise<void> => {
    stored(undefined);
    createImpl = async (): Promise<FakeDaytona> => {
      throw new DaytonaError("overloaded", "OVERLOADED");
    };

    await expect(launch(new DaytonaSandboxExecutor(config()))).rejects.toThrow(
      "cannot place a sandbox",
    );
  });

  test("passes any other create failure through", async (): Promise<void> => {
    stored(undefined);
    createImpl = async (): Promise<FakeDaytona> => {
      throw new Error("quota");
    };

    await expect(launch(new DaytonaSandboxExecutor(config()))).rejects.toThrow(
      "quota",
    );
  });
});

describe("daytona background jobs", () => {
  test("refuses a sandbox with no reservation", async (): Promise<void> => {
    await expect(
      new DaytonaSandboxExecutor(config({ persistent: false })).runBackground({
        code: "x",
        timeoutSeconds: 1,
        outputLimitBytes: 1,
      }),
    ).rejects.toThrow("require a persistent daytona sandbox");
  });

  test("runs the lifecycle hooks before launching", async (): Promise<void> => {
    stored("ext-1");

    await launch(new DaytonaSandboxExecutor(config({ onCreate: ["npm i"] })), {
      callback: { url: "https://hook.test/cb", token: "tok" },
    });

    expect(commands).toHaveLength(2);
    expect(String(commands[0]?.[0])).toContain("npm i");
    expect(commands[1]?.[1]).toEqual({ env: { __CB_TOKEN: "tok" } });
  });

  test("reports a failed lifecycle hook", async (): Promise<void> => {
    stored("ext-1");
    replies = [{ exitCode: 1, output: "hook broke" }];

    await expect(
      launch(new DaytonaSandboxExecutor(config({ onResume: ["x"] }))),
    ).rejects.toThrow("hook broke");
  });

  test("falls back when a failed hook printed nothing", async (): Promise<void> => {
    stored("ext-1");
    replies = [{ exitCode: 1 }];

    await expect(
      launch(new DaytonaSandboxExecutor(config({ onResume: ["x"] }))),
    ).rejects.toThrow("daytona lifecycle hook failed");
  });

  test("reports what a failed launch printed", async (): Promise<void> => {
    stored("ext-1");
    replies = [{ exitCode: 7, output: "no room" }];

    await expect(launch(new DaytonaSandboxExecutor(config()))).rejects.toThrow(
      "no room",
    );
  });

  test("falls back when a failed launch printed nothing", async (): Promise<void> => {
    stored("ext-1");
    replies = [{ exitCode: 7 }];

    await expect(launch(new DaytonaSandboxExecutor(config()))).rejects.toThrow(
      "failed to launch background job",
    );
  });

  test("reads a job's status, logs and stop", async (): Promise<void> => {
    const executor = new DaytonaSandboxExecutor(config());
    const ref = { jobId: "job_1", reservationKey: KEY };

    stored("ext-1");
    replies = [{ exitCode: 0, output: "done 0\n" }];
    expect(await executor.jobStatus(ref)).toEqual({
      jobId: "job_1",
      state: "completed",
      exitCode: 0,
    });

    stored("ext-1");
    replies = [{ exitCode: 0, output: "line one\n" }];
    expect(await executor.jobLogs(ref)).toEqual({
      jobId: "job_1",
      logs: "line one\n",
      truncated: false,
    });

    stored("ext-1");
    replies = [{ exitCode: 0 }, { exitCode: 0, output: "done 137\n" }];
    expect(await executor.stopJob(ref)).toEqual({
      jobId: "job_1",
      state: "failed",
      exitCode: 137,
    });
  });

  test("a job call needs a stored reservation", async (): Promise<void> => {
    stored(undefined);

    await expect(
      new DaytonaSandboxExecutor(config()).jobStatus({
        jobId: "job_1",
        reservationKey: KEY,
      }),
    ).rejects.toThrow("no reserved daytona sandbox");
  });

  test("a job call needs a reservation key", async (): Promise<void> => {
    await expect(
      new DaytonaSandboxExecutor(config()).jobLogs({ jobId: "job_1" }),
    ).rejects.toThrow("a persistent sandbox reservation key is required");
  });
});

describe("daytona run", () => {
  test("runs the lifecycle hooks of a reserved sandbox before the command", async (): Promise<void> => {
    stored("ext-1");

    const result = await new DaytonaSandboxExecutor(
      config({ onCreate: ["npm i"] }),
    ).run({
      code: "echo hi",
      reservationKey: KEY,
      timeoutSeconds: 30,
      outputLimitBytes: 1024,
    });

    expect(result).toMatchObject({
      ok: true,
      provider: "daytona",
      stdout: "ok\n",
    });
    expect(commands).toHaveLength(2);
  });

  test("keeps the domains and CIDRs of a restricted allowlist", async (): Promise<void> => {
    const result = await new DaytonaSandboxExecutor(
      config({
        persistent: false,
        network: {
          mode: "restricted",
          allowDomains: ["a.example.com"],
          allowCidrs: ["1.1.1.1/32"],
        },
      }),
    ).run({
      code: "echo hi",
      timeoutSeconds: 30,
      outputLimitBytes: 1024,
    });

    expect(result.ok).toBe(true);
    expect(deletes).toHaveLength(1);
    expect(creates[0]).toMatchObject({
      networkPolicy: {
        blockAll: true,
        allowCidrs: ["1.1.1.1/32"],
        allowDomains: ["a.example.com"],
      },
    });
  });

  test("mounts the workspace over the file system with the token on that command alone", async (): Promise<void> => {
    const fileSystem = startFakeFileSystem();
    try {
      const result = await new DaytonaSandboxExecutor(
        config({ persistent: false }),
      ).run({
        code: "echo hi",
        namespace: "ns-1",
        timeoutSeconds: 30,
        outputLimitBytes: 1024,
      });

      expect(result.ok).toBe(true);
      expect(creates[0]).toMatchObject({
        networkPolicy: { blockAll: true, allowCidrs: ["127.0.0.1/32"] },
      });
      const [mount, command] = commands;
      expect(String(mount?.[0])).toContain(
        "file-system session up --json --server",
      );
      expect(JSON.stringify(mount?.[1])).toContain("FILE_SYSTEM_TOKEN");
      expect(JSON.stringify(command)).not.toContain("FILE_SYSTEM_TOKEN");
      expect(fileSystem.disks.has("ns-1")).toBe(true);
    } finally {
      fileSystem.stop();
      clearFileSystemEnv();
    }
  });

  test("a mount that fails says why", async (): Promise<void> => {
    const fileSystem = startFakeFileSystem();
    replies = [
      {
        exitCode: 7,
        output: sessionStdout("exec file-system session up x", {
          error: "no fusermount3",
        }),
      },
    ];
    try {
      await expect(
        new DaytonaSandboxExecutor(config({ persistent: false })).run({
          code: "echo hi",
          namespace: "ns-1",
          timeoutSeconds: 30,
          outputLimitBytes: 1024,
        }),
      ).rejects.toThrow("nothing was run: /ws: no fusermount3");
      expect(deletes).toHaveLength(1);
    } finally {
      fileSystem.stop();
      clearFileSystemEnv();
    }
  });

  test("an image without file-system session says so", async (): Promise<void> => {
    const fileSystem = startFakeFileSystem();
    replies = [{ exitCode: 1, output: "denied" }];
    try {
      await expect(
        new DaytonaSandboxExecutor(config({ persistent: false })).run({
          code: "echo hi",
          namespace: "ns-1",
          timeoutSeconds: 30,
          outputLimitBytes: 1024,
        }),
      ).rejects.toThrow("put a current file-system");
      expect(deletes).toHaveLength(1);
    } finally {
      fileSystem.stop();
      clearFileSystemEnv();
    }
  });

  test("a deployment with no file system mount address cannot hold a workspace", async (): Promise<void> => {
    await expect(
      new DaytonaSandboxExecutor(config({ persistent: false })).run({
        code: "echo hi",
        namespace: "ns-1",
        timeoutSeconds: 30,
        outputLimitBytes: 1024,
      }),
    ).rejects.toThrow("This deployment cannot mount workspaces");
  });
});

describe("daytona release", () => {
  const executor = (): Executor => new DaytonaSandboxExecutor(config());

  test("ignores a request with no reservation key", async (): Promise<void> => {
    await executor().release({});
    expect(removeRow).toHaveBeenCalledTimes(0);
  });

  test("ignores a reservation with no stored sandbox", async (): Promise<void> => {
    stored(undefined);
    await executor().release({ reservationKey: KEY });
    expect(removeRow).toHaveBeenCalledTimes(0);
  });

  test("still drops the row when the sandbox is already gone", async (): Promise<void> => {
    stored();
    getImpl = async (): Promise<FakeDaytona> => {
      throw gone();
    };

    await executor().release({ reservationKey: KEY, expectedExternalId: "x" });

    expect(removeRow).toHaveBeenCalledTimes(1);
  });

  test("rethrows a release failure that is not a gone sandbox", async (): Promise<void> => {
    stored();
    getImpl = async (): Promise<FakeDaytona> => {
      throw new Error("boom");
    };

    await expect(
      executor().release({ reservationKey: KEY, expectedExternalId: "x" }),
    ).rejects.toThrow("boom");
  });
});
