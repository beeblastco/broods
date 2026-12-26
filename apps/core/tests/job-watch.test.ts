import {
  afterEach,
  beforeEach,
  expect,
  mock,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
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
let checkpoints: Record<string, unknown>[] = [];
let claimable: AsyncToolResultRecord[] = [];
let pushStatuses: number[] = [];

// A refused push is sent again after 4 s, close to the default limit.
setDefaultTimeout(20_000);

beforeEach((): void => {
  lines = [];
  ids = [];
  settled = [];
  checkpoints = [];
  claimable = [];
  pushStatuses = [];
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
    checkpoints.push(args);

    return (args.watches as { resultId: string }[]).map((w) => w.resultId);
  }) as unknown as typeof runtime.mutate);
});

afterEach(async (): Promise<void> => {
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
  expect(secretLines(["-----BEGIN KEY-----\nabcdefghij\n}\n"])).toEqual([
    "-----BEGIN KEY-----\nabcdefghij\n}\n",
    "-----BEGIN KEY-----",
    "abcdefghij",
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

test("a sensitive run ships nothing and is still settled", async () => {
  const asked: number[] = [];
  const files = jobFiles("balance 42\n", 0);
  watch(
    async (request) => {
      asked.push(request.maxBytes);

      return await readJobLocally(files, request);
    },
    { isSensitive: true },
  );
  await until(() => settled.length === 1);

  expect(settled[0]?.status).toBe("completed");
  // No output for the logs; the second read is the result's own tail.
  expect(asked).toEqual([0, 32 * 1024]);
  expect(lines).toEqual([]);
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
    response: { exitCode: 0, logs: "" },
  });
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
  ["continues where it stopped", [SECRET], ["second", "exit 0"]],
  ["ships nothing once a secret changed", ["rotated-secret"], []],
])("a job taken over %s", async (_name, secrets, expected) => {
  claimable = [claimedRow(6)];
  // A row that cannot be resumed must not hold back the ones after it.
  claimable.unshift({ ...claimable[0]!, resultId: "broken" });
  const files = jobFiles("first\nsecond\n", 0);
  start((request) => readJobLocally(files, request), secrets);
  await until(() => settled.length === 1);
  await Bun.sleep(50);

  expect(lines).toEqual(expected);
  // The byte each line starts at, whichever pod read it.
  expect(ids).toEqual(expected.length > 0 ? ["job_1:6", "job_1:14"] : []);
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

async function until(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!done()) {
    if (Date.now() > deadline) {
      throw new Error(
        `never happened: ${JSON.stringify({ lines: lines, settled: settled }).slice(0, 2_000)}`,
      );
    }
    await Bun.sleep(20);
  }
}

function watch(
  readJob: (request: SandboxJobReadRequest) => Promise<SandboxJobRead>,
  options: { isSensitive?: boolean } = {},
): void {
  start(readJob);
  launch(options)?.start();
}

function launch(
  options: { isSensitive?: boolean } = {},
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
      resultId: "job_1",
      jobId: "job_1",
      command: "make",
      sandboxName: "files",
      config: config,
      sandbox: machine,
      isSensitive: options.isSensitive ?? false,
    });
  });
}
