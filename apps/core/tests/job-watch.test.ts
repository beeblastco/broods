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
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AsyncToolResultRecord } from "../src/harness/async-tool-result.ts";
import {
  completeLines,
  JOB_LOG_CAP_BYTES,
  JOB_READ_BYTES,
  secretLines,
  startJobWatcher,
  stopJobWatcher,
  watchLaunchedJob,
  type JobSettlement,
} from "../src/harness/job-watch.ts";
import bashTool from "../src/harness/tools/bash.tool.ts";
import * as sandboxes from "../src/harness/sandbox/index.ts";
import { jobFiles, readJobLocally } from "./helpers/sandbox-jobs.ts";
import { parseJobRead } from "../src/harness/sandbox/jobs.ts";
import type {
  SandboxExecutor,
  SandboxExecutorConfig,
  SandboxJobRead,
  SandboxJobReadRequest,
} from "../src/harness/sandbox/types.ts";
import { SandboxGoneError } from "../src/harness/sandbox/utils.ts";
import { hashTraceContent } from "../src/harness/trace-content.ts";
import { runtime } from "../src/shared/convex/runtime.ts";
import {
  runWithObservabilityScope,
  setObservabilityContext,
} from "../src/shared/otel.ts";
import type { ResolvedWorkspace } from "../src/shared/workspaces.ts";

const ENDPOINT = "http://loki.example/otlp";
const SECRET = "sk-very-secret";

const config = {
  provider: "sandbox",
  persistent: true,
  controlPlane: { accountId: "acct_1" },
} as SandboxExecutorConfig;
const machine = {
  provider: "sandbox",
  reservationKey: "ws_1",
  externalId: "vm_1",
} as const;

const originalFetch = globalThis.fetch;
const originalEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
let lines: string[] = [];
let ids: string[] = [];
let settled: JobSettlement[] = [];
let checkpoints: {
  handOver?: boolean;
  watches: { resultId: string; resting?: boolean; isRunClean?: boolean }[];
}[] = [];
let claimable: AsyncToolResultRecord[] = [];
let pushStatuses: number[] = [];
let reservedUntil = 1;

// A refused push is sent again after 4 s, close to the default limit.
setDefaultTimeout(20_000);

beforeEach((): void => {
  lines = [];
  ids = [];
  settled = [];
  checkpoints = [];
  claimable = [];
  pushStatuses = [];
  reservedUntil = 1;
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT = ENDPOINT;
  process.env.STAGE_TICKET_SECRET ??= "test";
  globalThis.fetch = Object.assign(
    async (_url: unknown, init?: RequestInit): Promise<Response> => {
      const status = pushStatuses.shift() ?? 200;
      if (status === 200) {
        const body = JSON.parse(init?.body as string) as {
          resourceLogs: {
            scopeLogs: {
              logRecords: {
                body: { stringValue: string };
                attributes: { key: string; value: { stringValue: string } }[];
              }[];
            }[];
          }[];
        };
        for (const record of body.resourceLogs[0]!.scopeLogs[0]!.logRecords) {
          lines.push(record.body.stringValue);
          ids.push(
            record.attributes.find((entry) => entry.key === "log_id")!.value
              .stringValue,
          );
        }
      }

      return new Response("{}", { status: status });
    },
    { preconnect: originalFetch.preconnect },
  );
  spyOn(runtime, "mutate").mockImplementation((async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<unknown> => {
    if (name === "claimJobWatches") return claimable.splice(0);
    checkpoints.push(args as unknown as (typeof checkpoints)[number]);

    return (args.watches as { resultId: string }[]).map((w) => ({
      resultId: w.resultId,
      reservedUntil: reservedUntil,
    }));
  }) as unknown as typeof runtime.mutate);
});

afterEach(async (): Promise<void> => {
  setSystemTime();
  await stopJobWatcher();
  mock.restore();
  globalThis.fetch = originalFetch;
  if (originalEndpoint === undefined) {
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  } else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = originalEndpoint;
});

test("keeps a line that is still being printed for the next read", () => {
  expect(completeLines(Buffer.from("one\ntw"), false)).toEqual({
    text: "one\n",
    bytes: 4,
  });
  expect(completeLines(Buffer.from("one\ntw"), true).bytes).toBe(6);
  expect(completeLines(Buffer.from("10%\r20%"), false).text).toBe("10%\r");
  expect(completeLines(Buffer.from("no end"), false).bytes).toBe(0);
});

test("a cut-off reply never settles a job", () => {
  expect(parseJobRead("job_1", "running").state).toBe("running");
  expect(parseJobRead("job_1", "done 3").exitCode).toBe(3);
  expect(() => parseJobRead("job_1", "")).toThrow();
  expect(() => parseJobRead("job_1", "runn")).toThrow();
  // The exit file exists a moment before its code is in it.
  expect(() => parseJobRead("job_1", "done ")).toThrow();
});

test("hides each line of a multi-line secret", () => {
  expect(secretLines(["-----BEGIN KEY-----\nmeadow7\n}\n"])).toEqual([
    "-----BEGIN KEY-----\nmeadow7\n}\n",
    "-----BEGIN KEY-----",
    "meadow7",
  ]);
});

test("ships a job's lines without secrets and settles it when it exits", async () => {
  const files = jobFiles(`ok\n\u001b[31mred\u001b[0m\ntoken ${SECRET}\n`, 3);
  watch((request) => readJobLocally(files, request));
  await until(() => lines.includes("exit 3"));

  expect(lines).toEqual(["ok", "red", "token [redacted]", "exit 3"]);
  expect(settled).toMatchObject([{ resultId: "job_1", status: "failed" }]);
  expect(settled[0]?.error).toContain("exited with code 3");
});

test("reads a job under the folder its machine was made with", async () => {
  const roots: (string | undefined)[] = [];
  watch(
    async (request) => {
      roots.push(request.mountRoot);

      return runningRead("", request, undefined);
    },
    { mountRoot: "/old/root" },
  );
  await until(() => roots.length > 0);

  expect(roots[0]).toBe("/old/root");
});

test("a sensitive run ships nothing and is still settled", async () => {
  const asked: number[] = [];
  const files = jobFiles("balance 42\n", 0);
  watch(
    async (request) => {
      asked.push(request.maxBytes);

      return await readJobLocally(files, request);
    },
    { isSensitive: () => true },
  );
  await until(() => settled.length === 1);

  expect(settled[0]?.status).toBe("completed");
  // No output for the logs; the second read is the result's own tail.
  expect(asked).toEqual([0, 32 * 1024]);
  expect(lines).toEqual([]);
});

test("ships nothing more once the run that launched the job turns sensitive", async () => {
  let output = "before\n";
  let isSensitive = false;
  let reads = 0;
  watch(
    async (request) => {
      reads += 1;

      return runningRead(output, request, undefined);
    },
    { isSensitive: () => isSensitive },
  );
  await until(() => lines.includes("before"));
  isSensitive = true;
  output += "balance 42\n";
  const before = reads;
  await until(() => reads > before + 1);
  await stopJobWatcher();

  expect(lines).toEqual(["before"]);
  expect(checkpoints.at(-1)?.watches[0]?.isRunClean).toBeUndefined();
});

test("sends the same bytes again when Loki refuses them", async () => {
  pushStatuses = [503];
  const files = jobFiles("once\n", 0);
  watch((request) => readJobLocally(files, request));
  await until(() => lines.includes("exit 0"));

  expect(lines).toEqual(["once", "exit 0"]);
  expect(ids).toEqual(["job_1:0", "job_1:6"]);
  expect(settled).toHaveLength(1);
});

test("leaves out a line longer than one read", async () => {
  const long = "x".repeat(JOB_READ_BYTES + 10);
  const files = jobFiles(`${long}\nafter\n`, 0);
  watch((request) => readJobLocally(files, request));
  await until(() => lines.includes("exit 0"));

  expect(lines).toEqual(["[line over 128 KB left out]", "after", "exit 0"]);
});

test("keeps no output past the size cap", async () => {
  const shipped = "y".repeat(JOB_LOG_CAP_BYTES - 6);
  claimable = [claimedRow(JOB_LOG_CAP_BYTES - 6)];
  const files = jobFiles(`${shipped}first\nsecond\n`, 0);
  start((request) => readJobLocally(files, request), [SECRET]);
  await until(() => lines.includes("exit 0"));

  expect(lines).toEqual(["first", "[output past 5 MB is not kept]", "exit 0"]);
});

test("fails a job only when the provider says its machine is gone", async () => {
  for (const answer of [
    async (): Promise<SandboxJobRead> => ({
      state: "suspended",
      chunk: Buffer.alloc(0),
    }),
    async (): Promise<SandboxJobRead> => {
      throw new Error("MicroVM /exec failed (404): Not Found");
    },
  ]) {
    watch(answer);
    await Bun.sleep(1_200);
    expect(settled).toEqual([]);
    await stopJobWatcher();
  }

  watch(async (): Promise<SandboxJobRead> => {
    throw new SandboxGoneError("vm_1 is deleted");
  });
  await until(() => settled.length === 1);
  expect(settled[0]).toMatchObject({
    status: "failed",
    error: "The sandbox was gone before the background job finished",
  });
});

test("settles with the exit code when the machine pauses before the log tail is read", async () => {
  watch(async (request): Promise<SandboxJobRead> =>
    request.offset < 0
      ? { state: "suspended", chunk: Buffer.alloc(0) }
      : { state: "completed", exitCode: 0, chunk: Buffer.alloc(0) },
  );
  await until(() => settled.length === 1);

  expect(settled[0]).toMatchObject({
    status: "completed",
    response: { exitCode: 0, logs: "[output could not be read]" },
  });
});

test("reads the settled output again after one failed read", async () => {
  let failures = 1;
  watch(async (request): Promise<SandboxJobRead> => {
    if (request.offset < 0 && failures-- > 0) throw new Error("socket closed");

    return { state: "completed", exitCode: 0, chunk: Buffer.from("done\n") };
  });
  await until(() => settled.length === 1);

  expect(settled[0]?.response?.logs).toBe("done\n");
});

test("counts the CPU of a job's children, one in its own session included", async () => {
  const files = jobFiles("up\n");
  const job = Bun.spawn(
    [
      "setsid",
      "bash",
      "-c",
      "setsid timeout 10 bash -c 'while :; do :; done' & wait",
    ],
    { stdout: "ignore" },
  );
  writeFileSync(join(files, "job_1.pid"), String(job.pid));
  const request = {
    jobId: "job_1",
    reservationKey: "ws_1",
    externalId: "vm_1",
    offset: 0,
    maxBytes: 100,
  };
  const before = await readJobLocally(files, request);
  await Bun.sleep(1_000);
  const after = await readJobLocally(files, request);
  await job.exited;

  expect(before.chunk.toString()).toBe("up\n");
  expect(before.usage?.outputBytes).toBe(3);
  expect(after.usage!.cpuSeconds - before.usage!.cpuSeconds).toBeGreaterThan(
    0.2,
  );
});

test("leaves an idle job's machine alone until it is used or resumed", async () => {
  const asked: ("job" | "machine")[] = [];
  let output = "ready\n";
  let isPaused = false;
  watch(async (request): Promise<SandboxJobRead> => {
    asked.push(request.machineOnly ? "machine" : "job");
    if (isPaused) return { state: "suspended", chunk: Buffer.alloc(0) };
    if (request.machineOnly)
      return { state: "running", chunk: Buffer.alloc(0) };

    return runningRead(output, request, 0.1);
  });
  const isResting = (): boolean =>
    checkpoints.at(-1)?.watches[0]?.resting === true;
  await until(() => lines.length === 1);
  await skip(16 * 60_000);
  await skip(31_000);
  await until(isResting);
  asked.length = 0;
  await skip(14 * 60_000);
  await skip(31_000);
  expect(asked).toEqual(["machine", "machine"]);

  // A run on the machine moves its reservation.
  output += "GET /used\n";
  reservedUntil = 2;
  await skip(20_000);
  await until(() => lines.includes("GET /used"));
  expect(checkpoints.at(-1)?.watches[0]?.resting).toBe(true);

  // A status call resumes a paused machine without moving it.
  await skip(16 * 60_000);
  await skip(31_000);
  await until(isResting);
  isPaused = true;
  await skip(31_000);
  await skip(60 * 60_000);
  isPaused = false;
  await skip(31_000);
  output += "after resume\n";
  await skip(11_000);
  await until(() => lines.includes("after resume"));
});

test("two idle jobs on one machine both leave it alone", async () => {
  const execs: string[] = [];
  start(async (request): Promise<SandboxJobRead> => {
    if (request.machineOnly)
      return { state: "running", chunk: Buffer.alloc(0) };
    execs.push(request.jobId);

    return runningRead("", request, 0.1);
  });
  launch()?.start();
  await skip(8 * 60_000);
  launch({ jobId: "job_2" })?.start();
  await until(() => execs.includes("job_2"));
  await skip(16 * 60_000);
  await skip(31_000);
  await until(
    () => checkpoints.at(-1)?.watches.filter((row) => row.resting).length === 2,
  );
  execs.length = 0;
  await skip(14 * 60_000);
  await skip(31_000);

  expect(execs).toEqual([]);
});

test.each([
  ["uses CPU", (read: number) => ({ cpu: read * 10, output: "" })],
  ["prints", (read: number) => ({ cpu: 0, output: "x\n".repeat(read) })],
  ["cannot be measured", () => ({ cpu: undefined, output: "" })],
])("keeps following a job that %s", async (_name, act) => {
  let reads = 0;
  watch(async (request): Promise<SandboxJobRead> => {
    reads += 1;
    const { cpu, output } = act(reads);

    return runningRead(output, request, cpu);
  });
  await until(() => reads > 0);
  for (let step = 0; step < 3; step += 1) {
    const before = reads;
    await skip(16 * 60_000);
    await until(() => reads > before);
  }

  expect(checkpoints.some((row) => row.watches[0]?.resting)).toBe(false);
});

test("hands its jobs over on shutdown with the bytes already shipped", async () => {
  const files = jobFiles("first\n");
  watch((request) => readJobLocally(files, request));
  await until(() => lines.length === 1);
  await stopJobWatcher();

  expect(checkpoints.at(-1)).toMatchObject({
    handOver: true,
    watches: [{ resultId: "job_1", shippedBytes: 6 }],
  });
});

test.each([
  ["still going", false, undefined],
  ["over", true, true],
])("a run that is %s when its pod stops", async (_name, isOver, isClean) => {
  watch(async (request) => runningRead("", request, undefined), {
    isRunOver: () => isOver,
  });
  await stopJobWatcher();

  expect(checkpoints.at(-1)?.watches[0]?.isRunClean).toBe(isClean);
});

test.each([
  ["a short outage", 1, 2, true],
  ["an outage that lasts", 3, 3, false],
])("binds the watch through %s", async (_name, failures, binds, isRead) => {
  let bound = 0;
  let launches = 0;
  let reads = 0;
  start(async (request) => {
    reads += 1;

    return runningRead("", request, undefined);
  });
  spyOn(sandboxes, "createSandboxExecutor").mockReturnValue({
    ...sandboxes.createSandboxExecutor(config),
    runBackground: async (request) => {
      launches += 1;

      return { jobId: request.jobId, externalId: "vm_1" };
    },
  } as SandboxExecutor);
  const mutateSpy = spyOn(runtime, "mutate");
  const mutate = mutateSpy.getMockImplementation()!;
  mutateSpy.mockImplementation((async (
    name: "claimJobWatches",
    args: Parameters<typeof runtime.mutate<"claimJobWatches">>[1],
  ): Promise<unknown> => {
    if ("owner" in args) return await mutate(name, args);
    if ((name as string) !== "bindAsyncToolResultSandbox") return null;
    bound += 1;
    if (bound <= failures) throw new Error("convex is away");

    return null;
  }) as unknown as typeof runtime.mutate);
  const { bash } = bashTool({
    workspaces: [
      { name: "files", namespace: "ws_1", sandbox: config },
    ] as unknown as ResolvedWorkspace[],
    background: {
      eventId: "event_1",
      conversationKey: "conversation_1",
      startedBy: () => undefined,
      isSensitive: () => false,
      isRunOver: () => true,
    },
  });
  const answer = await bash!.execute!(
    { command: "make", background: true },
    { toolCallId: "call_1", messages: [], context: undefined },
  );
  expect(answer).toContain("Started background job");
  await until(() => bound === binds);
  await Bun.sleep(1_200);

  expect(launches).toBe(1);
  expect(bound).toBe(binds);
  expect(reads > 0).toBe(isRead);
});

test("leaves a job launched while the pod stops to the next pod", async () => {
  start(async () => ({
    state: "completed",
    exitCode: 0,
    chunk: Buffer.alloc(0),
  }));
  await stopJobWatcher();
  const launched = launch();
  launched?.start();
  await Bun.sleep(600);

  expect(launched?.record.stage).toBe("development");
  expect(settled).toEqual([]);
});

test.each([
  ["continues where it stopped", [SECRET], {}, ["second", "exit 0"], "second"],
  [
    "ships nothing once a secret changed",
    ["rotated-secret"],
    {},
    [],
    "a secret changed",
  ],
  [
    "ships nothing of a run not known to be clean",
    [SECRET],
    { isRunClean: undefined },
    [],
    "second",
  ],
  [
    "skips the rest of a line left out",
    [SECRET],
    { droppingLine: true },
    ["exit 0"],
    "second",
  ],
])("a job taken over %s", async (_name, secrets, flags, expected, result) => {
  claimable = [claimedRow(6)];
  Object.assign(claimable[0]!.jobWatch!, flags);
  // A row that cannot be resumed must not hold back the ones after it.
  claimable.unshift({ ...claimable[0]!, resultId: "broken" });
  const files = jobFiles("first\nsecond\n", 0);
  start((request) => readJobLocally(files, request), secrets);
  await until(() => settled.length === 1);
  await Bun.sleep(50);

  expect(lines).toEqual(expected);
  // The byte each line starts at, whichever pod read it.
  expect(ids).toEqual(["job_1:6", "job_1:14"].slice(2 - expected.length));
  expect(settled[0]?.response?.logs).toContain(result);
});

test.each([
  ["left alone", 1, true],
  ["just used", 2, undefined],
])("hands over a machine that was %s", async (_name, expiry, resting) => {
  let jobReads = 0;
  claimable = [claimedRow(6)];
  claimable[0]!.jobWatch!.restingReservedUntil = 1;
  reservedUntil = expiry;
  let reads = 0;
  start(async (request) => {
    reads += 1;
    if (!request.machineOnly) jobReads += 1;

    return request.machineOnly
      ? { state: "running", chunk: Buffer.alloc(0) }
      : runningRead("first\n", request, 0.1);
  });
  await until(() => reads > 0);
  await skip(20_000);
  await until(() => jobReads > 0 || expiry === 1);
  await stopJobWatcher();

  expect(checkpoints.at(-1)).toMatchObject({ handOver: true });
  expect(checkpoints.at(-1)?.watches[0]?.resting).toBe(resting);
});

test("a machine used between two pods is read again at once", async () => {
  claimable = [claimedRow(6)];
  claimable[0]!.jobWatch!.restingReservedUntil = 1;
  reservedUntil = 2;
  let reads = 0;
  start(
    async (request) => {
      reads += 1;

      return request.machineOnly
        ? { state: "running", chunk: Buffer.alloc(0) }
        : runningRead("first\nsecond\n", request, 0.1);
    },
    [SECRET],
  );
  await until(() => reads > 0);
  await skip(20_000);
  await until(() => lines.includes("second"));
});

test("a job taken over while idle keeps its machine alone until it is used", async () => {
  const asked: ("job" | "machine")[] = [];
  claimable = [claimedRow(6)];
  claimable[0]!.jobWatch!.restingReservedUntil = 1;
  start(
    async (request): Promise<SandboxJobRead> => {
      asked.push(request.machineOnly ? "machine" : "job");

      return request.machineOnly
        ? { state: "running", chunk: Buffer.alloc(0) }
        : runningRead("first\nsecond\n", request, 0.1);
    },
    [SECRET],
  );
  await until(() => asked.length > 0);
  await skip(14 * 60_000);
  await skip(31_000);
  expect(new Set(asked)).toEqual(new Set(["machine"]));
  expect(checkpoints.at(-1)?.watches[0]?.resting).toBe(true);

  reservedUntil = 2;
  await skip(20_000);
  await until(() => lines.includes("second"));
});

function claimedRow(shippedBytes: number): AsyncToolResultRecord {
  return {
    resultId: "job_1",
    input: {
      kind: "sandbox_job",
      namespace: "ws_1",
      jobId: "job_1",
      command: "make",
    },
    createdAt: new Date().toISOString(),
    sandbox: machine,
    jobWatch: {
      owner: "another-pod",
      shippedBytes: shippedBytes,
      project: "shop",
      stage: "development",
      sandboxName: "files",
      isRunClean: true,
      secretsHash: hashTraceContent("acct_1", [SECRET]),
    },
  } as unknown as AsyncToolResultRecord;
}

function start(
  readJob: (request: SandboxJobReadRequest) => Promise<SandboxJobRead>,
  secretValues: string[] = [],
): void {
  spyOn(sandboxes, "createSandboxExecutor").mockReturnValue({
    run: async () => {
      throw new Error("not used");
    },
    readJob: readJob,
  } as SandboxExecutor);
  startJobWatcher({
    loadRuntime: async (row) => {
      if (row.resultId === "broken") throw new Error("agent was deleted");

      return {
        secretValues: secretValues,
        workspaces: [
          {
            namespace: "ws_1",
            sandbox: config,
          } as unknown as ResolvedWorkspace,
        ],
      };
    },
    settle: async (settlement): Promise<void> => {
      settled.push(settlement);
    },
  });
}

function runningRead(
  output: string,
  request: SandboxJobReadRequest,
  cpuSeconds: number | undefined,
): SandboxJobRead {
  const bytes = Buffer.from(output);

  return {
    state: "running",
    chunk: bytes.subarray(request.offset, request.offset + request.maxBytes),
    ...(cpuSeconds === undefined
      ? {}
      : { usage: { cpuSeconds: cpuSeconds, outputBytes: bytes.length } }),
  };
}

// The watcher ticks on real time and reads the clock for everything else.
async function skip(ms: number): Promise<void> {
  setSystemTime(new Date(Date.now() + ms));
  await Bun.sleep(1_100);
}

async function until(done: () => boolean): Promise<void> {
  const deadline = performance.now() + 15_000;
  while (!done()) {
    if (performance.now() > deadline) {
      throw new Error(
        `never happened: ${JSON.stringify({ lines: lines, settled: settled }).slice(0, 2_000)}`,
      );
    }
    await Bun.sleep(20);
  }
}

function watch(
  readJob: (request: SandboxJobReadRequest) => Promise<SandboxJobRead>,
  options: Parameters<typeof launch>[0] = {},
): void {
  start(readJob);
  launch(options)?.start();
}

function launch(
  options: {
    isSensitive?: () => boolean;
    isRunOver?: () => boolean;
    jobId?: string;
    mountRoot?: string;
  } = {},
): ReturnType<typeof watchLaunchedJob> {
  return runWithObservabilityScope(() => {
    setObservabilityContext({
      accountId: "acct_1",
      endpointId: "ep_1",
      project: "shop",
      stage: "development",
      secretValues: [SECRET],
    } as unknown as Parameters<typeof setObservabilityContext>[0]);

    return watchLaunchedJob({
      resultId: options.jobId ?? "job_1",
      jobId: options.jobId ?? "job_1",
      command: "make",
      sandboxName: "files",
      config: config,
      sandbox: machine,
      mountRoot: options.mountRoot,
      isSensitive: options.isSensitive ?? ((): boolean => false),
      isRunOver: options.isRunOver ?? ((): boolean => true),
    });
  });
}
