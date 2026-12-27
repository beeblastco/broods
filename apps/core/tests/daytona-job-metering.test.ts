import {
  afterEach,
  beforeEach,
  expect,
  mock,
  setDefaultTimeout,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import {
  sandboxAccrual,
  type SandboxAccrual,
} from "@broods/convex/model/usageMeter";
import type {
  setSandboxInstanceStatus,
  upsertSandboxInstance,
} from "../src/shared/convex/sandbox-instances.ts";
import type {
  SandboxExecutorConfig,
  SandboxReservationRecord,
} from "../src/harness/sandbox/types.ts";
import { runtime } from "../src/shared/convex/runtime.ts";
import * as planLimits from "../src/harness/plan-limits.ts";

const IDLE_SECONDS = 15 * 60;
const MACHINE_ID = "sbx_1";
const MINUTE = 60_000;
// Where the machine was made, not where the config would put a new one.
const MOUNT_ROOT = "/mnt/first-root";

// One vCPU, so vCPU-seconds are machine seconds.
let row: Parameters<typeof sandboxAccrual>[0] | undefined;
let metered = 0;
let state = "started";
let idleExpirySeconds: number | undefined = IDLE_SECONDS;
let isJobRunning = false;
let settled: string[] = [];
// One per test: core skips an unchanged refresh of a row it wrote less than a minute ago.
let key = "";

// Quiet: the job prints nothing and uses no CPU.
const run = mock(async (script: string) => {
  let stdout = "";
  if (script.includes(".fp-jobs")) expect(script).toContain(MOUNT_ROOT);
  if (script.includes("setsid")) isJobRunning = true;
  else if (script.includes("base64 | tr")) {
    stdout = `${isJobRunning ? "running" : "done 0"}\n\n0 0\n`;
  } else if (script.includes('echo "$n"')) stdout = isJobRunning ? "1" : "0";

  return {
    reason: "exited",
    exitCode: 0,
    stdout: stdout,
    stderr: "",
    output: stdout,
  };
});

await mock.module("@daytona/sdk", () => ({
  Daytona: class {
    v2 = {
      get: async (id: string) => ({
        id: id,
        state: state,
        cpu: 0.5,
        memory: 1,
        lifecyclePolicy: { idleExpirySeconds: idleExpirySeconds },
        process: { run: run },
        updateLifecyclePolicy: async (policy: {
          idleExpirySeconds: number;
        }): Promise<void> => {
          idleExpirySeconds =
            policy.idleExpirySeconds === -1
              ? undefined
              : policy.idleExpirySeconds;
        },
      }),
    };
  },
}));

await mock.module("../src/harness/sandbox/instance-store.ts", () => ({
  claimSandboxInstance: async (): Promise<boolean> => true,
  deleteSandboxInstance: async (): Promise<void> => {},
  getSandboxExternalId: async (): Promise<string> => MACHINE_ID,
  getSandboxReservationRecord: async (): Promise<SandboxReservationRecord> => ({
    externalId: MACHINE_ID,
    claimedAt: 0,
    expiresAt: 0,
    mountRoot: MOUNT_ROOT,
  }),
  saveSandboxInstance: async (): Promise<void> => {},
}));

// The usage row as `sandbox/instances.ts` keeps it, billed by the real meter.
await mock.module("../src/shared/convex/sandbox-instances.ts", () => ({
  listRunningSandboxKeys: async (): Promise<string[]> => [],
  recordSandboxBurst: async (): Promise<boolean> => true,
  removeSandboxInstance: async (): Promise<void> => {},
  setSandboxInstanceSpecs: async (): Promise<void> => {},
  setSandboxInstanceStatus: async (
    ...[, , status]: Parameters<typeof setSandboxInstanceStatus>
  ): Promise<boolean> => {
    if (!row) return false;
    bill(Date.now());
    row = { ...row, status: status, meteredUntil: Date.now() };

    return true;
  },
  upsertSandboxInstance: async (
    ...[plane]: Parameters<typeof upsertSandboxInstance>
  ): Promise<boolean> => {
    bill(Date.now());
    row = {
      provider: "daytona",
      specs: { vcpu: 1, memoryMb: 1024 },
      status: "running",
      lastUsedAt: Date.now(),
      meteredUntil: Date.now(),
      idleTimeoutSeconds: plane?.idleTimeoutSeconds,
      ownCredentials: plane?.ownCredentials,
    };

    return true;
  },
}));

const { startJobWatcher, stopJobWatcher, watchLaunchedJob } =
  await import("../src/harness/job-watch.ts");
const { createSandboxExecutor } =
  await import("../src/harness/sandbox/index.ts");

// Each step of the clock waits for the watcher's real timer.
setDefaultTimeout(30_000);

beforeEach((): void => {
  row = undefined;
  metered = 0;
  state = "started";
  idleExpirySeconds = IDLE_SECONDS;
  isJobRunning = false;
  settled = [];
  key = crypto.randomUUID();
  process.env.DAYTONA_API_KEY = "test-key";
  process.env.STAGE_TICKET_SECRET ??= "test";
  spyOn(planLimits, "assertSandboxBudget").mockResolvedValue();
  spyOn(runtime, "mutate").mockImplementation((async (
    name: string,
    args: { watches: { resultId: string }[] },
  ): Promise<unknown> =>
    name === "claimJobWatches"
      ? []
      : args.watches.map((watch) => ({
          resultId: watch.resultId,
        }))) as unknown as typeof runtime.mutate);
  startJobWatcher({
    loadRuntime: async () => ({ secretValues: [], workspaces: [] }),
    settle: async (settlement): Promise<void> => {
      settled.push(settlement.status);
    },
  });
});

afterEach(async (): Promise<void> => {
  await stopJobWatcher();
  setSystemTime();
  mock.restore();
  delete process.env.DAYTONA_API_KEY;
});

// No callback ever arrives here, as from a sandbox without network.
test.each([
  ["30 minute", 30],
  ["2 minute", 2],
])(
  "meters a quiet %s job and one idle timeout when its callback is lost",
  async (_name, minutes) => {
    await launch();
    await pass(minutes);
    isJobRunning = false;
    await pass(0.5);

    expectSeconds(minutes * 60 + IDLE_SECONDS);
    expect(idleExpirySeconds).toBe(IDLE_SECONDS);
    expect(settled).toEqual(["completed"]);
  },
);

test("meters a job whose callback arrives once", async () => {
  const { jobFinished } = await launch();
  await pass(30);
  isJobRunning = false;
  await jobFinished();
  await pass(0.5);

  expectSeconds(30 * 60 + IDLE_SECONDS);
  expect(idleExpirySeconds).toBe(IDLE_SECONDS);
});

test.each(["stopped", "destroyed"])(
  "counts no time after the machine is %s under a running job",
  async (end) => {
    await launch();
    await pass(10);
    state = end;
    await pass(0.5);
    await pass(20);

    expectSeconds(10 * 60);
  },
);

test("meters nothing on the account's own Daytona key", async () => {
  await launch({ ownCredentials: true });
  await pass(30);

  expect(meteredSeconds()).toBe(0);
});

function bill(now: number): void {
  if (!row) return;
  const accrual: SandboxAccrual = sandboxAccrual(row, now);
  metered += accrual.usage.sandboxVcpuSeconds ?? 0;
  row = { ...row, meteredUntil: accrual.meteredUntil };
}

// The half minute is the step the watcher needs to see an end.
function expectSeconds(seconds: number): void {
  const total = meteredSeconds();
  expect(total).toBeGreaterThanOrEqual(seconds - 1);
  expect(total).toBeLessThanOrEqual(seconds + 40);
}

async function launch(
  plane: { ownCredentials?: true } = {},
): Promise<{ jobFinished: () => Promise<void> }> {
  const config: SandboxExecutorConfig = {
    provider: "daytona",
    persistent: true,
    controlPlane: {
      accountId: "acct_1",
      name: "files",
      specs: { vcpu: 1, memoryMb: 1024 },
      idleTimeoutSeconds: IDLE_SECONDS,
      ...plane,
    },
  };
  const executor = createSandboxExecutor(config);
  const { mountRoot } = await executor.runBackground!({
    code: "sleep 1800",
    jobId: "job_1",
    reservationKey: key,
    timeoutSeconds: 30,
    outputLimitBytes: 4096,
  });
  watchLaunchedJob({
    resultId: "result_1",
    jobId: "job_1",
    command: "sleep 1800",
    sandboxName: "files",
    config: config,
    sandbox: {
      provider: "daytona",
      reservationKey: key,
      externalId: MACHINE_ID,
    },
    mountRoot: mountRoot,
    isSensitive: (): boolean => false,
    isRunOver: (): boolean => true,
  })?.start();
  await Bun.sleep(600);

  return {
    jobFinished: (): Promise<void> =>
      executor.jobFinished!({ jobId: "job_1", reservationKey: key }),
  };
}

// What the hourly accrual would have billed a day later.
function meteredSeconds(): number {
  bill(Date.now() + 24 * 60 * MINUTE);

  return Math.round(metered);
}

async function pass(minutes: number): Promise<void> {
  for (let left = minutes; left > 0; left -= 5) {
    setSystemTime(new Date(Date.now() + Math.min(left, 5) * MINUTE));
    await Bun.sleep(1_100);
  }
}
