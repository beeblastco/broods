import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
  mock,
  setSystemTime,
  spyOn,
} from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ConflictError,
  ImageBuildTimeoutError,
  LimitExceededError,
  OverloadedError,
  QueueTimeoutError,
  RequestTimeoutError,
  SandboxTerminalStateError,
  ServiceUnavailableError,
} from "@daytona/sdk/v2";
import { parseLogStream } from "../../lambda/sandbox-log-forwarder.mjs";
import { drainInFlight } from "../src/shared/in-flight.ts";
import type { SandboxExecResponse } from "../src/shared/domain/sandbox-config.ts";
import * as fileSystemMounts from "../src/harness/sandbox/file-system-mount.ts";
import {
  tellNotice,
  withOwed,
  type WorkspaceNotice,
  WRITES_LOST_EXIT,
} from "../src/harness/sandbox/file-system-session.ts";
import * as planLimits from "../src/harness/plan-limits.ts";
import * as sandboxAuditEvents from "../src/shared/convex/sandbox-audit-events.ts";
import * as sandboxSnapshots from "../src/shared/convex/sandbox-snapshots.ts";
import * as s3 from "../src/shared/s3.ts";
import {
  guestSession,
  inMount,
  runWithoutFileSystem,
  sessionStdout,
  startFakeFileSystem,
  startScriptHost,
  type FakeFileSystem,
  type ScriptHost,
} from "./helpers/file-system.ts";
import { settleOnFakeClock } from "./helpers/fake-clock.ts";
import { requestBodyText, requestUrl } from "./helpers/http.ts";
import type { SandboxExecRequest } from "../src/shared/domain/sandbox-config.ts";
import { normalizeFilesystemNamespace } from "../src/shared/runtime-keys.ts";
import {
  agentSandboxReservationKey,
  pinnedSandboxReservationKey,
} from "../src/shared/workspaces.ts";
import type {
  ReservedMounts,
  SandboxExecutor,
  SandboxReservationRef,
  SandboxExecutorConfig,
  SandboxRunRequest,
  SandboxRunResult,
} from "../src/harness/sandbox/types.ts";
import type {
  removeSandboxInstance,
  upsertSandboxInstance,
} from "../src/shared/convex/sandbox-instances.ts";

const e2bDisconnectMock = mock(async () => {});
const e2bRunMock = mock(
  async (_command: string, options: Record<string, unknown>) => {
    if (options.background === true) {
      return {
        pid: 123,
        disconnect: e2bDisconnectMock,
      };
    }

    return {
      exitCode: 0,
      stdout: "ok\n",
      stderr: "",
    };
  },
);
const e2bKillMock = mock(async (_sandboxId: string) => {});
const E2B_INFO = { cpuCount: 2, memoryMB: 2048 };
const DAYTONA_SIZE = { cpu: 2, memory: 4, disk: 10 };
const VERCEL_SIZE = { vcpus: 2, memory: 4096 };
const e2bConnectMock = mock(async (sandboxId: string) => ({
  sandboxId: sandboxId,
  commands: {
    run: e2bRunMock,
  },
  kill: e2bKillMock,
  getInfo: async () => E2B_INFO,
}));
const e2bCreateSnapshotMock = mock(
  async (_sandboxId: string, _options?: Record<string, unknown>) => ({
    snapshotId: "team/broods-snap:default",
    names: ["team/broods-snap:default"],
  }),
);
const e2bCreateMock = mock(async (_options: Record<string, unknown>) => ({
  sandboxId: "e2b-sandbox",
  commands: {
    run: e2bRunMock,
  },
  kill: e2bKillMock,
  getInfo: async () => E2B_INFO,
}));

const daytonaAnswer = async (
  command: string,
  _options?: Record<string, unknown>,
) => ({
  reason: "exited",
  exitCode: 0,
  stdout: sessionStdout(command) || "ok\n",
  stderr: "",
  output: "ok\n",
});
const daytonaRunMock = mock(daytonaAnswer);
const daytonaDeleteMock = mock(async (_id?: string) => {});
const daytonaCaptureImageMock = mock(
  async (_id: string, _options?: { name?: string }) => ({ id: "img_1" }),
);
const daytonaStartMock = mock(async (_options?: Record<string, unknown>) => {});
const daytonaResumeMock = mock(
  async (_options?: Record<string, unknown>) => {},
);
const daytonaPullMock = mock(
  async (
    _ref: string,
    _options: {
      name: string;
      createTimeoutSeconds?: number;
      timeoutSeconds?: number;
    },
  ) => ({ id: "img_pulled" }),
);
const daytonaImageDeleteMock = mock(async (_id: string) => {});
let daytonaWaitError: Error | undefined;
let daytonaImageGetError: Error | undefined;
let daytonaGetError: Error | undefined;
const daytonaUpdateLifecycleMock = mock(
  async (_policy: Record<string, unknown>) => ({}),
);
let daytonaState = "started";
let daytonaImageStatus = "ready";
let daytonaTimeoutAt: string | undefined;
let daytonaIdleExpiry: number | undefined = 900;
let daytonaClientOptionsSeen: Record<string, unknown>[] = [];
const daytonaCreateMock = mock(
  async (_image: string | undefined, _options: Record<string, unknown>) => ({
    id: "daytona-sandbox",
    state: "started",
    ...DAYTONA_SIZE,
    process: { run: daytonaRunMock },
    updateLifecyclePolicy: (policy: Record<string, unknown>) =>
      daytonaUpdateLifecycleMock(policy),
    delete: daytonaDeleteMock,
  }),
);
const vercelAnswer = async (params: Record<string, unknown>) => ({
  exitCode: 0,
  stdout: async () =>
    sessionStdout((params.args as string[])[1] ?? "") || "vercel ok\n",
  stderr: async () => "",
});
const vercelRunCommandMock = mock(vercelAnswer);
const vercelStopMock = mock(async () => {});
const vercelDeleteMock = mock(async () => {});
const vercelExtendTimeoutMock = mock(async (_duration: number) => {});
const vercelUpdateMock = mock(async (_params: Record<string, unknown>) => {});
const vercelSnapshotDeleteMock = mock(async (): Promise<void> => {});
const vercelSnapshotMock = mock(async (_options?: { expiration?: number }) => ({
  snapshotId: "snap_captured",
  status: "created",
  delete: vercelSnapshotDeleteMock,
}));
let vercelSession: {
  createdAt: Date;
  expiresAt?: Date;
  networkId?: string;
  status?: string;
} = {
  createdAt: new Date(),
};
function vercelSandbox(name = "vercel-sandbox") {
  return {
    name: name,
    ...VERCEL_SIZE,
    ...vercelSession,
    extendTimeout: vercelExtendTimeoutMock,
    runCommand: vercelRunCommandMock,
    stop: vercelStopMock,
    delete: vercelDeleteMock,
    snapshot: vercelSnapshotMock,
    update: vercelUpdateMock,
  };
}
const vercelCreateMock = mock(
  async (options: Record<string, unknown> & { name?: string }) =>
    vercelSandbox(options.name ?? "ephemeral"),
);
const vercelGetMock = mock(
  async (options: Record<string, unknown> & { name?: string }) => {
    const sandbox = vercelSandbox(options.name ?? "stored");
    if (typeof options.onResume === "function") await options.onResume(sandbox);

    return sandbox;
  },
);
function vercelCommandIncludes(text: string): boolean {
  return vercelRunCommandMock.mock.calls.some((call) => {
    const params = call[0] as { args?: string[] } | undefined;

    return params?.args?.[1]?.includes(text) === true;
  });
}
let storedSandboxExternalId: string | null = null;
// A stored reservation was made for a workspace, unless a test says otherwise.
const WORKSPACE_MOUNTS: ReservedMounts = {
  mountRoot: "/mnt/workspaces",
  mountSub: "session-1",
};
let storedMounts: ReservedMounts = WORKSPACE_MOUNTS;
const getSandboxExternalIdMock = mock(
  async (_provider: string, _key: string) => storedSandboxExternalId,
);
const getSandboxReservationRecordMock = mock(
  async (
    _provider: string,
    _key: string,
  ): Promise<{
    externalId: string;
    claimedAt: number;
    mountRoot?: string;
    mountSub?: string;
  } | null> =>
    storedSandboxExternalId === null
      ? null
      : {
          externalId: storedSandboxExternalId,
          claimedAt: Date.now(),
          ...storedMounts,
        },
);
const claimSandboxInstanceMock = mock(
  async (
    _provider: string,
    _key: string,
    externalId: string,
    _accountId?: string,
    _ttlSeconds?: number,
    mounts: ReservedMounts = {},
  ) => {
    storedSandboxExternalId = externalId;
    storedMounts = mounts;

    return true;
  },
);
const saveSandboxInstanceMock = mock(
  async (_provider: string, _key: string, _externalId: string) => {},
);
const deleteSandboxInstanceMock = mock(
  async (
    _provider: string,
    _key: string,
    _accountId?: string,
    externalId = storedSandboxExternalId,
  ) => {
    if (externalId === storedSandboxExternalId) storedSandboxExternalId = null;
  },
);
let resolveSandboxInstanceUpsert: (() => void) | undefined;
let waitForSandboxInstanceUpsert = false;
const removeSandboxInstanceMock = mock(
  async (
    ..._args: Parameters<typeof removeSandboxInstance>
  ): Promise<void> => {},
);
const recordSandboxBurstMock = mock(
  async (
    _accountId: string,
    _externalId: string,
    _totals: { vcpuSeconds: number; gbSeconds: number },
  ) => true,
);
const setSandboxInstanceSpecsMock = mock(
  async (
    _accountId: string,
    _reservationKey: string,
    _externalId: string,
    _specs: unknown,
  ): Promise<void> => {},
);
const upsertSandboxInstanceMock = mock(
  async (..._args: Parameters<typeof upsertSandboxInstance>): Promise<void> => {
    if (!waitForSandboxInstanceUpsert) return;
    await new Promise<void>((resolve) => {
      resolveSandboxInstanceUpsert = resolve;
    });
  },
);
const stsSendMock = mock(async (_command: unknown) => ({
  Credentials: {
    AccessKeyId: "scoped-access-key",
    SecretAccessKey: "scoped-secret-key",
    SessionToken: "scoped-session-token",
  },
}));
let microvmExecPayload: SandboxExecResponse = {
  ok: true,
  runtime: "bash",
  exit_code: 0,
  timed_out: false,
  duration_ms: 5,
  stdout: "shell ok\n",
  stderr: "",
  truncated: false,
};
let microvmGetResponses: Array<Record<string, unknown> | Error> = [];
let microvmImageVersion: Record<string, unknown> = {};
let microvmImageState: Record<string, unknown> = {};
let microvmBootedImage = "";
const microvmSendMock = mock(
  async (command: { _type?: string; input?: { imageIdentifier?: string } }) => {
    switch (command?._type) {
      case "RunMicrovm":
        microvmBootedImage = command.input?.imageIdentifier ?? "";

        return {
          microvmId: "microvm-1",
          endpoint: "microvm-1.lambda-microvm.us-east-1.on.aws",
          state: "PENDING",
        };
      case "CreateMicrovmAuthToken":
        return { authToken: { "X-aws-proxy-auth": "proxy-token" } };
      case "GetMicrovmImageVersion":
        return microvmImageVersion;
      case "GetMicrovmImage":
        return microvmImageState;
      case "CreateMicrovmImage":
        return {
          imageArn:
            "arn:aws:lambda:us-east-1:123456789012:microvm-image:broods-snapshot-x",
        };
      case "CreateMicrovmShellAuthToken":
        return { authToken: { "X-aws-proxy-auth": "shell-jwe-token" } };
      case "GetMicrovm":
        if (microvmGetResponses.length > 0) {
          const next = microvmGetResponses.shift();
          if (next instanceof Error) throw next;

          return { imageArn: microvmBootedImage, ...next };
        }

        return {
          imageArn: microvmBootedImage,
          microvmId: "microvm-1",
          endpoint: "microvm-1.lambda-microvm.us-east-1.on.aws",
          state: "RUNNING",
        };
      default:
        return {};
    }
  },
);
const originalFetch = globalThis.fetch;
let fileSystem: FakeFileSystem & { url: string };
let microvmMountLive = true;
let microvmDrainExit = 0;
// Mount checks that answer "not mounted" first, as from a VM still running its `/run` hook.
let microvmMountPendingChecks = 0;
const microvmFetchMock = mock(
  async (url: string, init?: RequestInit & { body?: string }) => {
    if (url.startsWith(fileSystem.url)) return await originalFetch(url, init);
    // The create-time mount assertion answers "mounted", so tests assert on their own payload.
    const body = init?.body;
    const mounted = typeof body === "string" && body.includes("mountpoint -q ");
    let live = microvmMountLive;
    if (mounted && microvmMountPendingChecks > 0) {
      microvmMountPendingChecks -= 1;
      live = false;
    }

    const session = guestSession(url, body);
    const answer = (exitCode: number, stdout: string): object => ({
      ...microvmExecPayload,
      ok: exitCode === 0,
      exit_code: exitCode,
      stdout: stdout,
    });

    return new Response(
      JSON.stringify(
        session
          ? answer(
              microvmDrainExit,
              sessionStdout(session, {
                error: microvmExecPayload.stderr,
              }),
            )
          : mounted
            ? answer(live ? 0 : 1, "")
            : microvmExecPayload,
      ),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  },
);
function microvmCommand(type: string) {
  return class {
    input: unknown;
    _type = type;
    constructor(input: unknown) {
      this.input = input;
    }
  };
}
const microvmPosts = (): Partial<SandboxExecRequest>[] =>
  microvmFetchMock.mock.calls.map((call): Partial<SandboxExecRequest> =>
    JSON.parse(call[1]?.body ?? "{}"),
  );
const execBodies = (): string[] =>
  microvmPosts()
    .map((post): string | undefined => post.code)
    .filter((code): code is string => typeof code === "string");
const execEnv = (marker: string): Record<string, string> | undefined =>
  microvmPosts().find((post): boolean => post.code?.includes(marker) === true)
    ?.env;
const microvmRunInput = (): Record<string, unknown> => {
  const call = microvmSendMock.mock.calls.find(
    (c) => (c[0] as { _type?: string })?._type === "RunMicrovm",
  );

  return (call![0] as { input: Record<string, unknown> }).input;
};
// `<accountId>/<project>/<stage>/<uuid>/<mac>`; the mac needs an OTLP client secret to sign.
const logStreamPattern = (
  accountId: string,
  project: string,
  stage: string,
): RegExp =>
  new RegExp(
    `^${accountId}/${project}/${stage}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(/[0-9a-f]{16})?$`,
  );
class E2BCommandExitError extends Error {
  constructor(
    readonly exitCode: number,
    readonly stdout: string,
    readonly stderr: string,
  ) {
    super(`exit status ${exitCode}`);
  }
}
await mock.module("e2b", () => ({
  CommandExitError: E2BCommandExitError,
  Sandbox: {
    create: e2bCreateMock,
    connect: e2bConnectMock,
    kill: e2bKillMock,
    createSnapshot: e2bCreateSnapshotMock,
  },
}));

await mock.module("@daytona/sdk", () => ({
  Daytona: class {
    constructor(options: Record<string, unknown>) {
      daytonaClientOptionsSeen.push(options);
    }

    v2 = {
      create: daytonaCreateMock,
      delete: daytonaDeleteMock,
      get: async (id: string) => {
        if (daytonaGetError) throw daytonaGetError;

        return {
          id: id,
          state: daytonaState,
          ...DAYTONA_SIZE,
          start: daytonaStartMock,
          resume: daytonaResumeMock,
          lifecyclePolicy: {
            timeoutAt: daytonaTimeoutAt,
            idleExpirySeconds: daytonaIdleExpiry,
          },
          wait: async () => {
            if (daytonaWaitError) throw daytonaWaitError;
          },
          updateLifecyclePolicy: daytonaUpdateLifecycleMock,
          process: { run: daytonaRunMock },
          captureImage: (options?: { name?: string }) =>
            daytonaCaptureImageMock(id, options),
        };
      },
      images: {
        get: async (id: string) => {
          if (daytonaImageGetError) throw daytonaImageGetError;

          return { id: id, status: daytonaImageStatus };
        },
        pull: daytonaPullMock,
        delete: daytonaImageDeleteMock,
      },
    };
  },
}));

await mock.module("@vercel/sandbox", () => ({
  Sandbox: {
    create: vercelCreateMock,
    get: vercelGetMock,
  },
}));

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

await mock.module("../src/shared/convex/sandbox-instances.ts", () => ({
  listRunningSandboxKeys: async (): Promise<string[]> => [],
  setSandboxInstanceSpecs: setSandboxInstanceSpecsMock,
  setSandboxInstanceStatus: async (): Promise<boolean> => true,
  recordSandboxBurst: recordSandboxBurstMock,
  removeSandboxInstance: removeSandboxInstanceMock,
  upsertSandboxInstance: upsertSandboxInstanceMock,
}));

await mock.module("@aws-sdk/client-lambda-microvms", () => ({
  LambdaMicrovms: class {
    send = microvmSendMock;
  },
  RunMicrovmCommand: microvmCommand("RunMicrovm"),
  CreateMicrovmAuthTokenCommand: microvmCommand("CreateMicrovmAuthToken"),
  CreateMicrovmImageCommand: microvmCommand("CreateMicrovmImage"),
  GetMicrovmImageCommand: microvmCommand("GetMicrovmImage"),
  GetMicrovmImageVersionCommand: microvmCommand("GetMicrovmImageVersion"),
  CreateMicrovmShellAuthTokenCommand: microvmCommand(
    "CreateMicrovmShellAuthToken",
  ),
  TerminateMicrovmCommand: microvmCommand("TerminateMicrovm"),
  GetMicrovmCommand: microvmCommand("GetMicrovm"),
  SuspendMicrovmCommand: microvmCommand("SuspendMicrovm"),
  ResumeMicrovmCommand: microvmCommand("ResumeMicrovm"),
}));

await mock.module("@aws-sdk/client-sts", () => ({
  STSClient: class {
    send = stsSendMock;
  },
  AssumeRoleCommand: class {
    input: unknown;
    constructor(input: unknown) {
      this.input = input;
    }
  },
}));

// After the mocks, and outside a test: loading every harness takes seconds of its time limit.
const { openAiSdkHarnessSession } =
  await import("../src/harness/ai-sdk-harness/session.ts");

// Null by default: an unregistered provider image, which every provider boots.
// file-system-mount.test.ts covers the target itself; here it only has to reach the VM.
const MOUNT_TARGET = {
  server: "127.0.0.1:7001",
  tls: false,
  disk: "fs-disk",
  token: "v1.mount-token",
};
let mountTargetSpy: ReturnType<
  typeof spyOn<typeof fileSystemMounts, "fileSystemMountTarget">
>;
let revokeSpy: ReturnType<
  typeof spyOn<typeof fileSystemMounts, "revokeSandboxTokens">
>;
let findSnapshotSpy: ReturnType<
  typeof spyOn<typeof sandboxSnapshots, "findSandboxSnapshot">
>;

beforeEach(() => {
  fileSystem = { ...startFakeFileSystem(), url: "" };
  fileSystem.url = process.env.FILE_SYSTEM_URL ?? "";
  mountTargetSpy = spyOn(
    fileSystemMounts,
    "fileSystemMountTarget",
  ).mockResolvedValue(MOUNT_TARGET);
  revokeSpy = spyOn(
    fileSystemMounts,
    "revokeSandboxTokens",
  ).mockResolvedValue();
  findSnapshotSpy = spyOn(
    sandboxSnapshots,
    "findSandboxSnapshot",
  ).mockResolvedValue(null);
  setSandboxInstanceSpecsMock.mockClear();
  process.env.AWS_ACCESS_KEY_ID = "test-access-key";
  process.env.AWS_SECRET_ACCESS_KEY = "test-secret-key";
  process.env.AWS_SESSION_TOKEN = "test-session-token";
  process.env.AWS_REGION = "us-east-1";
  process.env.SANDBOX_MOUNT_ROLE_ARN =
    "arn:aws:iam::123456789012:role/sandbox-s3mount";
  process.env.FILESYSTEM_BUCKET_NAME = "workspace-bucket";
  process.env.SKILLS_BUCKET_NAME = "skills-bucket";
  process.env.MICROVM_IMAGE_IDENTIFIER =
    "arn:aws:lambda:us-east-1:123456789012:microvm-image:sandbox";
  process.env.MICROVM_EXECUTION_ROLE_ARN =
    "arn:aws:iam::123456789012:role/microvm-execution";
  process.env.MICROVM_LOG_GROUP_NAME = "/broods/dev/microvms";
  process.env.MICROVM_EGRESS_NETWORK_CONNECTOR_ARN =
    "arn:aws:lambda:us-east-1:123456789012:network-connector:vpc-egress";
  globalThis.fetch = microvmFetchMock as unknown as typeof fetch;
  e2bRunMock.mockClear();
  e2bDisconnectMock.mockClear();
  e2bKillMock.mockClear();
  e2bCreateMock.mockClear();
  e2bConnectMock.mockClear();
  e2bCreateSnapshotMock.mockClear();
  daytonaRunMock.mockClear();
  daytonaDeleteMock.mockClear();
  daytonaCaptureImageMock.mockClear();
  daytonaStartMock.mockClear();
  daytonaResumeMock.mockClear();
  daytonaState = "started";
  daytonaImageStatus = "ready";
  daytonaTimeoutAt = undefined;
  daytonaIdleExpiry = 900;
  daytonaPullMock.mockClear();
  daytonaImageDeleteMock.mockClear();
  daytonaWaitError = undefined;
  daytonaImageGetError = undefined;
  daytonaGetError = undefined;
  daytonaUpdateLifecycleMock.mockClear();
  vercelSnapshotMock.mockClear();
  vercelSnapshotDeleteMock.mockClear();
  daytonaCreateMock.mockClear();
  daytonaClientOptionsSeen = [];
  vercelRunCommandMock.mockClear();
  vercelStopMock.mockClear();
  vercelDeleteMock.mockClear();
  vercelExtendTimeoutMock.mockClear();
  vercelSession = { createdAt: new Date() };
  vercelUpdateMock.mockClear();
  vercelCreateMock.mockClear();
  vercelGetMock.mockClear();
  storedMounts = WORKSPACE_MOUNTS;
  storedSandboxExternalId = null;
  getSandboxExternalIdMock.mockClear();
  getSandboxReservationRecordMock.mockClear();
  claimSandboxInstanceMock.mockClear();
  saveSandboxInstanceMock.mockClear();
  deleteSandboxInstanceMock.mockClear();
  removeSandboxInstanceMock.mockClear();
  upsertSandboxInstanceMock.mockClear();
  resolveSandboxInstanceUpsert = undefined;
  waitForSandboxInstanceUpsert = false;
  microvmSendMock.mockClear();
  microvmFetchMock.mockClear();
  microvmGetResponses = [];
  microvmImageVersion = {};
  microvmImageState = {};
  microvmBootedImage = process.env.MICROVM_IMAGE_IDENTIFIER ?? "";
  microvmMountLive = true;
  microvmDrainExit = 0;
  microvmMountPendingChecks = 0;
  microvmExecPayload = {
    ok: true,
    runtime: "bash",
    exit_code: 0,
    timed_out: false,
    duration_ms: 5,
    stdout: "shell ok\n",
    stderr: "",
    truncated: false,
  };
});

afterEach(() => {
  fileSystem.stop();
  jest.useRealTimers();
  globalThis.fetch = originalFetch;
  findSnapshotSpy.mockRestore();
  mountTargetSpy.mockRestore();
  revokeSpy.mockRestore();
});

const NS = "fs-0123456789abcdef0123456789abcdef01234567";
const CHILD_NS = `${NS}/issues/fs-76543210fedcba9876543210fedcba9876543210`;

function persistentVercelConfig(): SandboxExecutorConfig {
  return {
    provider: "vercel",
    persistent: true,
    network: { mode: "allow-all" },
    options: { token: "tok", teamId: "team_1", projectId: "prj_1" },
  };
}

function persistentVercelRun(): SandboxRunRequest {
  return {
    code: "echo hi",
    namespace: NS,
    workspaceRoot: "/mnt/workspaces",
    timeoutSeconds: 30,
    outputLimitBytes: 4096,
  };
}

// The MicroVM endpoint and token caches are process-wide (an executor is built per request),
// so every reserved-VM test takes a namespace of its own.
let microvmNamespaceSeq = 0;
function stubFetch(
  respond: (
    url: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>,
): typeof fetch {
  return Object.assign(respond, { preconnect: originalFetch.preconnect });
}

function guestFetch(
  respond: (
    url: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>,
): typeof fetch {
  return stubFetch(async (url, init) =>
    requestUrl(url).endsWith("/healthz")
      ? new Response("ok")
      : respond(url, init),
  );
}

function microvmNamespace(): string {
  microvmNamespaceSeq += 1;

  return `fs-${String(microvmNamespaceSeq).padStart(40, "a")}`;
}

describe("createSandboxExecutor", () => {
  it("requires an explicit provider and never silently defaults", () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    expect(() => createSandboxExecutor({})).toThrow(/provider/);
    expect(createSandboxExecutor({ provider: "lambda" }).constructor.name).toBe(
      "MicrovmSandboxExecutor",
    );
  });

  it("throws on a stored provider this build does not know", () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    expect(() => createSandboxExecutor({ provider: "nope" })).toThrow(
      "sandbox provider nope is not supported",
    );
    expect(() => createSandboxExecutor({ provider: "constructor" })).toThrow(
      "sandbox provider constructor is not supported",
    );
  });

  it("runs a MicroVM and mounts the workspace via the run-hook payload when a namespace is present", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({ provider: "lambda" });

    const result = await executor.run({
      code: "echo ok",
      namespace: NS,
      workspaceRoot: "/mnt/workspaces",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    expect(result).toMatchObject({
      ok: true,
      provider: "lambda",
      stdout: "shell ok\n",
    });
    const runInput = microvmRunInput();
    expect(runInput.imageIdentifier).toBe(
      "arn:aws:lambda:us-east-1:123456789012:microvm-image:sandbox",
    );
    expect(runInput.executionRoleArn).toBe(
      "arn:aws:iam::123456789012:role/microvm-execution",
    );
    // The stream name carries the tenant, so the log forwarder labels lines without a lookup.
    expect(runInput.logging).toEqual({
      cloudWatch: {
        logGroup: "/broods/dev/microvms",
        logStream: expect.stringMatching(logStreamPattern("-", "-", "-")),
      },
    });
    const payload = JSON.parse(runInput.runHookPayload as string);
    expect(payload.workspace).toMatchObject({
      namespace: NS,
      root: "/mnt/workspaces",
    });
    expect(payload.workspace.fileSystem).toEqual(MOUNT_TARGET);
    expect(mountTargetSpy.mock.calls[0]?.[1]).toBe(NS);
    // The run-hook mount must be live before user code runs, or its writes land on local disk.
    const calls = microvmFetchMock.mock.calls;
    expect(JSON.parse((calls[0]![1] as { body: string }).body).code).toBe(
      `mountpoint -q '/mnt/workspaces/${NS}'`,
    );
    const [url, init] = calls.at(-2)! as [
      string,
      { headers: Record<string, string>; body: string },
    ];
    expect(url).toBe("https://microvm-1.lambda-microvm.us-east-1.on.aws/exec");
    expect(init.headers["X-aws-proxy-auth"]).toBe("proxy-token");
    expect(init.headers["X-aws-proxy-port"]).toBe("8080");
    expect(JSON.parse(init.body)).toMatchObject({
      runtime: "bash",
      code: "echo ok",
      namespace: NS,
      workspace_root: "/mnt/workspaces",
      timeout_ms: 30000,
    });
    // Before the VM is terminated, the mount's writes reach the file server, or the run fails.
    expect(calls.at(-1)![0]).toEndWith("/workspace/end");
    // The boot token names a fresh session, revoked once the VM is gone.
    const sub = mountTargetSpy.mock.calls[0]?.[3];
    expect(sub).toMatch(/^[0-9a-f-]{36}$/);
    await drainInFlight();
    expect(revokeSpy.mock.calls).toEqual([[NS, sub!]]);
  });

  it("waits for an ephemeral workspace mount before executing user code", async () => {
    jest.useFakeTimers();
    microvmMountPendingChecks = 3;
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({ provider: "lambda" });

    const result = await settleOnFakeClock(
      executor.run({
        code: "echo persisted",
        // Its own namespace: what it caches is stamped with the fake clock.
        namespace: microvmNamespace(),
        workspaceRoot: "/mnt/workspaces",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      }),
    );

    expect(result).toMatchObject({ ok: true, provider: "lambda" });
    expect(microvmMountPendingChecks).toBe(0);
    const bodies = execBodies();
    expect(
      bodies.filter((code) => code.includes("mountpoint -q ")),
    ).toHaveLength(4);
    expect(bodies.at(-1)).toBe("echo persisted");
  });

  it("reports a MicroVM's burst totals only when they grow", async () => {
    const original = microvmExecPayload;
    recordSandboxBurstMock.mockClear();
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({
      provider: "lambda",
      controlPlane: {
        accountId: "account-burst",
        name: "burst",
        specs: { vcpu: 1, memoryMb: 2048, storageGb: 8 },
      },
    });
    const run = async (vcpuSeconds: number): Promise<void> => {
      microvmExecPayload = {
        ...original,
        burst: { vcpu_seconds: vcpuSeconds, gb_seconds: 0 },
      } as typeof original;
      await executor.run({
        code: "echo ok",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      });
    };

    try {
      await run(4);
      await run(4);
      await run(6);
    } finally {
      microvmExecPayload = original;
    }

    expect(recordSandboxBurstMock.mock.calls).toEqual([
      ["account-burst", "microvm-1", { vcpuSeconds: 4, gbSeconds: 0 }],
      ["account-burst", "microvm-1", { vcpuSeconds: 6, gbSeconds: 0 }],
    ]);
  });

  it("signs the log stream with the key the forwarder trims", async () => {
    const key = "Authorization=Basic dXNlcjpwYXNz";
    const previous = process.env.OTEL_EXPORTER_OTLP_HEADERS;
    process.env.OTEL_EXPORTER_OTLP_HEADERS = `${key}\n`;
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");

    try {
      await createSandboxExecutor({
        provider: "lambda",
        controlPlane: { accountId: "account-1", name: "ephemeral" },
      }).run({ code: "echo ok", timeoutSeconds: 30, outputLimitBytes: 4096 });
    } finally {
      if (previous === undefined) delete process.env.OTEL_EXPORTER_OTLP_HEADERS;
      else process.env.OTEL_EXPORTER_OTLP_HEADERS = previous;
    }

    const stream = upsertSandboxInstanceMock.mock.calls[0]?.[5]?.logStream;
    expect(parseLogStream(String(stream), key)).toMatchObject({
      accountId: "account-1",
    });
  });

  it("removes an ephemeral mirror only after its non-blocking upsert settles", async () => {
    waitForSandboxInstanceUpsert = true;
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({
      provider: "lambda",
      controlPlane: {
        accountId: "account-1",
        name: "ephemeral",
        specs: { vcpu: 0.5, memoryMb: 1024, storageGb: 8 },
      },
    });

    const result = await executor.run({
      code: "echo ok",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    expect(result.ok).toBe(true);
    expect(upsertSandboxInstanceMock).toHaveBeenCalledTimes(1);
    expect(upsertSandboxInstanceMock.mock.calls[0]?.[5]).toEqual({
      ephemeral: true,
      logStream: expect.stringMatching(logStreamPattern("account-1", "-", "-")),
      specs: { vcpu: 0.5, memoryMb: 1024, storageGb: 8 },
    });
    expect(removeSandboxInstanceMock).not.toHaveBeenCalled();

    resolveSandboxInstanceUpsert?.();
    await Bun.sleep(0);

    expect(removeSandboxInstanceMock).toHaveBeenCalledWith(
      "account-1",
      "microvm-1",
      "microvm-1",
    );
  });

  // e2b's and daytona's size need a read, so the row is written without one and patched later.
  it.each([
    [
      "daytona",
      "daytona-sandbox",
      { vcpu: 4, memoryMb: 4096, storageGb: 10 },
      true,
    ],
    ["e2b", "e2b-sandbox", { vcpu: 2, memoryMb: 2048 }, true],
    ["vercel", "ephemeral", { vcpu: 2, memoryMb: 4096 }, false],
  ] as const)(
    "meters an ephemeral %s sandbox on platform keys with a row for the call",
    async (provider, sandboxId, specs, patched) => {
      const {
        createSandboxExecutor,
      } = require("../src/harness/sandbox/index.ts");
      const controlPlane = {
        accountId: "account-1",
        name: "ephemeral",
        specs: { vcpu: 0.5, memoryMb: 1024, storageGb: 8 },
      };
      process.env.VERCEL_TOKEN = "platform-token";
      process.env.VERCEL_TEAM_ID = "team_1";
      process.env.VERCEL_PROJECT_ID = "prj_1";

      await createSandboxExecutor({
        provider: provider,
        controlPlane: controlPlane,
      }).run({ code: "echo ok", timeoutSeconds: 30, outputLimitBytes: 4096 });
      await Bun.sleep(5);

      expect(upsertSandboxInstanceMock.mock.calls).toEqual([
        [
          controlPlane,
          provider,
          sandboxId,
          sandboxId,
          undefined,
          { ephemeral: true, specs: patched ? undefined : specs },
        ],
      ]);
      expect(setSandboxInstanceSpecsMock.mock.calls).toEqual(
        patched ? [["account-1", sandboxId, sandboxId, specs]] : [],
      );
      expect(removeSandboxInstanceMock.mock.calls).toEqual([
        ["account-1", sandboxId, sandboxId],
      ]);

      // The account's own key pays for it, so it gets no row.
      upsertSandboxInstanceMock.mockClear();
      removeSandboxInstanceMock.mockClear();
      await createSandboxExecutor({
        provider: provider,
        controlPlane: { ...controlPlane, ownCredentials: true },
      }).run({ code: "echo ok", timeoutSeconds: 30, outputLimitBytes: 4096 });
      await Bun.sleep(0);

      expect(upsertSandboxInstanceMock).not.toHaveBeenCalled();
      expect(removeSandboxInstanceMock).not.toHaveBeenCalled();
      delete process.env.VERCEL_TOKEN;
      delete process.env.VERCEL_TEAM_ID;
      delete process.env.VERCEL_PROJECT_ID;
    },
  );

  it("keeps billing an ephemeral sandbox whose teardown failed", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    process.env.VERCEL_TOKEN = "platform-token";
    process.env.VERCEL_TEAM_ID = "team_1";
    process.env.VERCEL_PROJECT_ID = "prj_1";
    vercelStopMock.mockImplementationOnce(async () => {
      throw new Error("stop failed");
    });

    await createSandboxExecutor({
      provider: "vercel",
      controlPlane: {
        accountId: "account-1",
        name: "ephemeral",
        specs: { vcpu: 0.5, memoryMb: 1024, storageGb: 8 },
      },
    }).run({ code: "echo ok", timeoutSeconds: 30, outputLimitBytes: 4096 });
    await Bun.sleep(0);

    expect(upsertSandboxInstanceMock).toHaveBeenCalledTimes(1);
    expect(removeSandboxInstanceMock).not.toHaveBeenCalled();
    delete process.env.VERCEL_TOKEN;
    delete process.env.VERCEL_TEAM_ID;
    delete process.env.VERCEL_PROJECT_ID;
  });

  it("uses a flat MicroVM local namespace while mounting the hierarchical storage prefix", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({
      provider: "lambda",
      persistent: true,
    });

    await executor.run({
      code: "pwd",
      namespace: CHILD_NS,
      workspaceRoot: "/mnt/workspaces",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    expect(claimSandboxInstanceMock.mock.calls[0]?.[1]).toBe(CHILD_NS);
    const runInput = microvmRunInput();
    // A reserved VM attaches shell ingress at launch so the dashboard terminal can mint tokens.
    expect(runInput.ingressNetworkConnectors).toEqual([
      "arn:aws:lambda:us-east-1:aws:network-connector:aws-network-connector:HTTP_INGRESS",
      "arn:aws:lambda:us-east-1:aws:network-connector:aws-network-connector:SHELL_INGRESS",
    ]);
    const payload = JSON.parse(runInput.runHookPayload as string);
    expect(payload.workspace).toMatchObject({
      namespace: NS,
      root: "/mnt/workspaces",
    });
    // The VM mounts the child's own disk at the base namespace's path.
    expect(mountTargetSpy.mock.calls[0]?.[1]).toBe(CHILD_NS);
    const calls = microvmFetchMock.mock.calls;
    const assertion = calls[0]![1] as { body: string };
    expect(JSON.parse(assertion.body).code).toBe(
      `mountpoint -q '/mnt/workspaces/${NS}'`,
    );
    const init = calls[calls.length - 1]![1] as { body: string };
    expect(JSON.parse(init.body)).toMatchObject({
      namespace: NS,
      workspace_root: "/mnt/workspaces",
    });
  });

  it("launches from the config snapshot pin, overriding the MICROVM_IMAGE_IDENTIFIER default", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({
      provider: "lambda",
      snapshot: "arn:aws:lambda:us-east-1:123456789012:microvm-image:curated",
    });

    await executor.run({
      code: "echo ok",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    expect(microvmRunInput().imageIdentifier).toBe(
      "arn:aws:lambda:us-east-1:123456789012:microvm-image:curated",
    );
  });

  it("boots an image variant as the default image's sibling at its latest version", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    process.env.MICROVM_IMAGE_VERSION = "3";
    try {
      await createSandboxExecutor({ provider: "lambda", image: "obscura" }).run(
        {
          code: "echo ok",
          timeoutSeconds: 30,
          outputLimitBytes: 4096,
        },
      );
    } finally {
      delete process.env.MICROVM_IMAGE_VERSION;
    }

    expect(microvmRunInput().imageIdentifier).toBe(
      "arn:aws:lambda:us-east-1:123456789012:microvm-image:sandbox-obscura",
    );
    expect(microvmRunInput()).not.toHaveProperty("imageVersion");
  });

  it("refuses a snapshot pin outside the platform image account and ignores image options", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    for (const snapshot of [
      "arn:aws:lambda:us-east-1:999999999999:microvm-image:foreign",
      "arn:aws:lambda:eu-west-1:123456789012:microvm-image:curated",
      "img_curated_python",
    ]) {
      await expect(
        createSandboxExecutor({
          provider: "lambda",
          snapshot: snapshot,
        }).run({ code: "echo ok", timeoutSeconds: 30, outputLimitBytes: 4096 }),
      ).rejects.toThrow("config.snapshot must name a platform MicroVM image");
    }

    await createSandboxExecutor({
      provider: "lambda",
      options: {
        imageIdentifier:
          "arn:aws:lambda:us-east-1:999999999999:microvm-image:foreign",
        imageVersion: "7",
      },
    }).run({ code: "echo ok", timeoutSeconds: 30, outputLimitBytes: 4096 });

    expect(microvmRunInput()).toMatchObject({
      imageIdentifier: process.env.MICROVM_IMAGE_IDENTIFIER,
    });
    expect(microvmRunInput()).not.toHaveProperty("imageVersion");
  });

  it("runs a stateless MicroVM with default internet egress and no workspace mount", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({
      provider: "lambda",
      network: { mode: "allow-all" },
    });

    await executor.run({
      code: "echo ok",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });
    const runInput = microvmRunInput();
    expect(runInput.runHookPayload).toBeUndefined();
    expect(runInput.egressNetworkConnectors).toBeUndefined();
    expect(runInput.ingressNetworkConnectors).toBeUndefined();
    const init = microvmFetchMock.mock.calls[0]![1] as { body: string };
    expect(JSON.parse(init.body).namespace).toBeUndefined();
  });

  it("mints a native shell connection target for a reserved MicroVM", async () => {
    const {
      microvmShellConnection,
      MICROVM_SHELL_AUTH_HEADER,
    } = require("../src/harness/sandbox/microvm-executor.ts");

    const shell = await microvmShellConnection("microvm-1");

    expect(MICROVM_SHELL_AUTH_HEADER).toBe("X-aws-proxy-auth");
    expect(shell).toEqual({
      url: "wss://microvm-1.lambda-microvm.us-east-1.on.aws",
      authorization: "shell-jwe-token",
    });
  });

  it("fails a Harness command whose output the MicroVM cut", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({
      provider: "lambda",
      persistent: true,
    });
    const created = await executor.acquireHarnessReservation({
      reservationKey: "acct:agent:harness",
    });
    microvmExecPayload = { ...microvmExecPayload, truncated: true };

    await expect(
      executor.runHarnessCommand({
        microvmId: created.microvmId,
        endpoint: created.endpoint,
        reservationKey: "acct:agent:harness",
        code: "base64 < large.bin",
      }),
    ).rejects.toThrow("passed the exec cap");
  });

  it("exposes persistent MicroVM reservations and port-scoped auth to the Harness driver", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({
      provider: "lambda",
      persistent: true,
      envVars: { CONFIGURED: "base" },
      onCreate: ["mkdir -p /workspace"],
    });

    const created = await executor.acquireHarnessReservation({
      reservationKey: "acct:agent:harness",
    });
    expect(created).toEqual({
      microvmId: "microvm-1",
      endpoint: "microvm-1.lambda-microvm.us-east-1.on.aws",
      isFirstCreate: true,
    });
    expect(claimSandboxInstanceMock).toHaveBeenCalledWith(
      "lambda",
      "acct:agent:harness",
      "microvm-1",
      undefined,
      undefined,
      {},
    );

    microvmExecPayload = {
      ...microvmExecPayload,
      stdout: "harness command\n",
    };
    expect(
      await executor.runHarnessCommand({
        microvmId: created.microvmId,
        endpoint: created.endpoint,
        reservationKey: "acct:agent:harness",
        code: "echo harness command",
        env: { COMMAND_ONLY: "value" },
        timeoutSeconds: 45,
      }),
    ).toEqual({
      exitCode: 0,
      stdout: "harness command\n",
      stderr: "",
    });
    const commandRequest = JSON.parse(
      (microvmFetchMock.mock.calls.at(-1)?.[1] as { body: string }).body,
    );
    expect(commandRequest).toMatchObject({
      runtime: "bash",
      code: "echo harness command",
      timeout_ms: 45_000,
      env: {
        CONFIGURED: "base",
        COMMAND_ONLY: "value",
        HOME: "/mnt/workspaces/acct:agent:harness",
        TMPDIR: "/tmp",
      },
    });

    expect(await executor.createHarnessAuthToken("microvm-1", 4_321)).toBe(
      "proxy-token",
    );
    const authInput = (
      microvmSendMock.mock.calls.findLast(
        (call) =>
          (call[0] as { _type?: string })._type === "CreateMicrovmAuthToken",
      )?.[0] as { input: Record<string, unknown> }
    ).input;
    expect(authInput).toMatchObject({
      microvmIdentifier: "microvm-1",
      allowedPorts: [{ port: 4_321 }],
    });

    const resumed = await executor.resumeHarnessReservation({
      reservationKey: "acct:agent:harness",
    });
    expect(resumed).toEqual({
      microvmId: "microvm-1",
      endpoint: "microvm-1.lambda-microvm.us-east-1.on.aws",
    });
  });

  it("reconnects to a reserved MicroVM for a persistent run and never terminates it", async () => {
    const ns = microvmNamespace();
    storedSandboxExternalId = "microvm-1";
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({
      provider: "lambda",
      persistent: true,
    });

    const result = await executor.run({
      code: "echo ok",
      namespace: ns,
      workspaceRoot: "/mnt/workspaces",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    expect(result).toMatchObject({ ok: true, provider: "lambda" });
    const types = microvmSendMock.mock.calls.map(
      (c) => (c[0] as { _type?: string })?._type,
    );
    expect(types).toContain("GetMicrovm");
    expect(types).not.toContain("RunMicrovm");
    expect(types).not.toContain("TerminateMicrovm");
  });

  it("replaces a reserved MicroVM that booted another image", async () => {
    const ns = microvmNamespace();
    storedSandboxExternalId = "microvm-1";
    microvmGetResponses = [
      {
        microvmId: "microvm-1",
        endpoint: "microvm-1.lambda-microvm.us-east-1.on.aws",
        state: "RUNNING",
        imageArn:
          "arn:aws:lambda:us-east-1:123456789012:microvm-image:sandbox:4",
      },
    ];
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");

    await createSandboxExecutor({
      provider: "lambda",
      persistent: true,
      image: "obscura",
    }).run({
      code: "echo ok",
      namespace: ns,
      workspaceRoot: "/mnt/workspaces",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    const types = microvmSendMock.mock.calls.map(
      (c) => (c[0] as { _type?: string })?._type,
    );
    expect(types).toContain("TerminateMicrovm");
    expect(types).toContain("RunMicrovm");
    expect(microvmRunInput().imageIdentifier).toBe(
      "arn:aws:lambda:us-east-1:123456789012:microvm-image:sandbox-obscura",
    );
  });

  it("fails a Harness resume on another image as gone, so a fresh session starts", async () => {
    storedSandboxExternalId = "microvm-1";
    microvmGetResponses = [
      {
        microvmId: "microvm-1",
        endpoint: "microvm-1.lambda-microvm.us-east-1.on.aws",
        state: "RUNNING",
        imageArn: "arn:aws:lambda:us-east-1:123456789012:microvm-image:sandbox",
      },
    ];
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const { isSandboxGoneError } = require("../src/harness/sandbox/utils.ts");

    const error = await createSandboxExecutor({
      provider: "lambda",
      persistent: true,
      image: "obscura",
    })
      .resumeHarnessReservation({ reservationKey: "acct:agent:harness" })
      .catch((caught: unknown): unknown => caught);

    expect(isSandboxGoneError(error)).toBe(true);
  });

  it.each(["run", "harness resume"])(
    "keeps a MicroVM on another image when AWS refuses to stop it: %s",
    async (path) => {
      storedSandboxExternalId = "microvm-1";
      microvmGetResponses = [
        {
          microvmId: "microvm-1",
          endpoint: "microvm-1.lambda-microvm.us-east-1.on.aws",
          state: "RUNNING",
          imageArn:
            "arn:aws:lambda:us-east-1:123456789012:microvm-image:sandbox:4",
        },
      ];
      const send = microvmSendMock.getMockImplementation()!;
      microvmSendMock.mockImplementation(async (command) => {
        if ((command as { _type?: string })._type === "TerminateMicrovm") {
          throw Object.assign(new Error("Rate exceeded"), {
            name: "ThrottlingException",
          });
        }

        return send(command);
      });
      const {
        createSandboxExecutor,
      } = require("../src/harness/sandbox/index.ts");
      const { isSandboxGoneError } = require("../src/harness/sandbox/utils.ts");
      const executor = createSandboxExecutor({
        provider: "lambda",
        persistent: true,
        image: "obscura",
      });

      const error = await (
        path === "run"
          ? executor.run({
              code: "echo ok",
              namespace: microvmNamespace(),
              workspaceRoot: "/mnt/workspaces",
              timeoutSeconds: 30,
              outputLimitBytes: 4096,
            })
          : executor.resumeHarnessReservation({
              reservationKey: "acct:agent:harness",
            })
      ).catch((caught: unknown): unknown => caught);

      microvmSendMock.mockImplementation(send);
      expect(String(error)).toContain(
        "failed to terminate MicroVM microvm-1 (ThrottlingException)",
      );
      expect(isSandboxGoneError(error)).toBe(false);
      expect(deleteSandboxInstanceMock).not.toHaveBeenCalled();
      expect(
        microvmSendMock.mock.calls.map(
          (c) => (c[0] as { _type?: string })?._type,
        ),
      ).not.toContain("RunMicrovm");
    },
  );

  it("skips a cached endpoint once the sandbox image changes", async () => {
    const ns = microvmNamespace();
    storedSandboxExternalId = "microvm-1";
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const request = {
      code: "echo ok",
      namespace: ns,
      workspaceRoot: "/mnt/workspaces",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    };

    await createSandboxExecutor({ provider: "lambda", persistent: true }).run(
      request,
    );
    const lookups = getSandboxReservationRecordMock.mock.calls.length;
    await createSandboxExecutor({
      provider: "lambda",
      persistent: true,
      image: "obscura",
    }).run(request);

    // The cached VM booted the default image: reconnect stops it before the new launch.
    expect(getSandboxReservationRecordMock.mock.calls.length).toBe(lookups + 1);
    const types = microvmSendMock.mock.calls.map(
      (c) => (c[0] as { _type?: string })?._type,
    );
    expect(types.lastIndexOf("TerminateMicrovm")).toBeLessThan(
      types.lastIndexOf("RunMicrovm"),
    );
    expect(microvmRunInput().imageIdentifier).toBe(
      "arn:aws:lambda:us-east-1:123456789012:microvm-image:sandbox-obscura",
    );
  });

  it.each([
    ["ends", true],
    ["does not end in time", false],
  ])(
    "an image change waits for a running command, which %s",
    async (_name, ends) => {
      jest.useFakeTimers();
      const ns = microvmNamespace();
      storedSandboxExternalId = "microvm-1";
      storedMounts = { ...WORKSPACE_MOUNTS };
      const {
        createSandboxExecutor,
      } = require("../src/harness/sandbox/index.ts");
      const events: string[] = [];
      const answer = microvmFetchMock.getMockImplementation()!;
      const started = Promise.withResolvers<void>();
      const command = Promise.withResolvers<void>();
      microvmFetchMock.mockImplementation(async (url, init) => {
        if (url.endsWith("/workspace/end")) events.push("end");
        if (init?.body?.includes("echo long")) {
          started.resolve();
          await command.promise;
          events.push("command ended");
        }

        return await answer(url, init);
      });
      const run = (code: string, image?: string): Promise<SandboxRunResult> =>
        createSandboxExecutor({
          provider: "lambda",
          persistent: true,
          image: image,
        }).run({
          code: code,
          namespace: ns,
          timeoutSeconds: 600,
          outputLimitBytes: 4096,
        });
      try {
        const long = run("echo long");
        await started.promise;
        if (ends) setTimeout(() => command.resolve(), 5_000);
        const next = await settleOnFakeClock(run("echo next", "obscura"));
        command.resolve();

        expect([(await long).ok, next.ok]).toEqual([true, true]);
      } finally {
        microvmFetchMock.mockImplementation(answer);
      }

      expect(events).toEqual(
        ends ? ["command ended", "end"] : ["command ended"],
      );
      const types = microvmSendMock.mock.calls.map(([sent]) => sent._type);
      expect(types.includes("TerminateMicrovm")).toBe(ends);
    },
  );

  it("stops a suspended MicroVM on another image without resuming it", async () => {
    const ns = microvmNamespace();
    storedSandboxExternalId = "microvm-1";
    microvmGetResponses = [
      {
        microvmId: "microvm-1",
        state: "SUSPENDED",
        imageArn:
          "arn:aws:lambda:us-east-1:123456789012:microvm-image:sandbox:4",
      },
    ];
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");

    await createSandboxExecutor({
      provider: "lambda",
      persistent: true,
      image: "obscura",
    }).run({
      code: "echo ok",
      namespace: ns,
      workspaceRoot: "/mnt/workspaces",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    const types = microvmSendMock.mock.calls.map(
      (c) => (c[0] as { _type?: string })?._type,
    );
    expect(types).not.toContain("ResumeMicrovm");
    expect(types.indexOf("TerminateMicrovm")).toBeLessThan(
      types.indexOf("RunMicrovm"),
    );
    expect(microvmRunInput().imageIdentifier).toBe(
      "arn:aws:lambda:us-east-1:123456789012:microvm-image:sandbox-obscura",
    );
  });

  it("keeps a reserved MicroVM that reports no image", async () => {
    storedSandboxExternalId = "microvm-1";
    microvmGetResponses = [
      {
        microvmId: "microvm-1",
        endpoint: "microvm-1.lambda-microvm.us-east-1.on.aws",
        state: "RUNNING",
        imageArn: undefined,
      },
    ];
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");

    await createSandboxExecutor({ provider: "lambda", persistent: true }).run({
      code: "echo ok",
      namespace: microvmNamespace(),
      workspaceRoot: "/mnt/workspaces",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    const types = microvmSendMock.mock.calls.map(
      (c) => (c[0] as { _type?: string })?._type,
    );
    expect(types).not.toContain("TerminateMicrovm");
    expect(types).not.toContain("RunMicrovm");
  });

  describe("lambda snapshots", () => {
    const SOURCE_VERSION = {
      baseImageArn: "arn:aws:lambda:us-east-1:aws:microvm-image:al2023",
      baseImageVersion: "1.0",
      buildRoleArn: "arn:aws:iam::123456789012:role/microvm-build",
      codeArtifact: { uri: "s3://artifacts/microvm-images/sandbox/abc.zip" },
      hooks: { port: 9000 },
      additionalOsCapabilities: ["ALL"],
    };
    const STARTED_AT = new Date("2026-10-07T08:00:00.000Z");

    function stubS3(): {
      copies: string[][];
      deletes: string[];
      restore: () => void;
    } {
      const copies: string[][] = [];
      const deletes: string[] = [];
      const spies = [
        spyOn(s3, "copyS3Object").mockImplementation(
          async (from, fromKey, to, toKey): Promise<void> => {
            copies.push([from, fromKey, to, toKey]);
          },
        ),
        spyOn(s3, "deleteS3Object").mockImplementation(
          async (bucket, key): Promise<void> => {
            deletes.push(`${bucket}/${key}`);
          },
        ),
        spyOn(s3, "getS3ObjectUrl").mockImplementation(
          async (): Promise<string> => "https://s3.example/source.zip",
        ),
        spyOn(s3, "putS3ObjectUrl").mockImplementation(
          async (): Promise<string> => "https://s3.example/image.zip",
        ),
      ];

      return {
        copies: copies,
        deletes: deletes,
        restore: (): void => {
          for (const spy of spies) spy.mockRestore();
        },
      };
    }

    function reservedVm(): void {
      storedSandboxExternalId = "microvm-1";
      const vm = {
        microvmId: "microvm-1",
        endpoint: "microvm-1.lambda-microvm.us-east-1.on.aws",
        state: "RUNNING",
        imageArn: "arn:aws:lambda:us-east-1:123456789012:microvm-image:sandbox",
        imageVersion: "3",
        startedAt: STARTED_AT,
      };
      microvmGetResponses = [vm, vm];
      microvmImageVersion = SOURCE_VERSION;
    }

    it("builds an image from the image the VM runs plus what it changed", async () => {
      reservedVm();
      const storage = stubS3();
      const {
        MicrovmSandboxExecutor,
      } = require("../src/harness/sandbox/microvm-executor.ts");

      try {
        const result = await new MicrovmSandboxExecutor({
          provider: "lambda",
          persistent: true,
        }).snapshot({ reservationKey: microvmNamespace() });

        expect(result).toMatchObject({
          externalImageId:
            "arn:aws:lambda:us-east-1:123456789012:microvm-image:broods-snapshot-x",
          status: "building",
        });
        const id = String(result.snapshotId);
        expect(storage.copies).toEqual([
          [
            "artifacts",
            "microvm-images/sandbox/abc.zip",
            "workspace-bucket",
            `sandbox-snapshots/${id}/source.zip`,
          ],
          [
            "workspace-bucket",
            `sandbox-snapshots/${id}/image.zip`,
            "artifacts",
            `microvm-images/broods-snapshots/${id}.zip`,
          ],
        ]);
        expect(storage.deletes.sort()).toEqual([
          `workspace-bucket/sandbox-snapshots/${id}/image.zip`,
          `workspace-bucket/sandbox-snapshots/${id}/source.zip`,
        ]);
        const execBody = microvmFetchMock.mock.calls
          .map((call) => JSON.stringify(call[1] ?? null))
          .find((body) => body.includes("BROODS_STARTED_AT"));
        expect(execBody).toContain(String(STARTED_AT.getTime() / 1000));
        const create = microvmSendMock.mock.calls
          .map((call) => call[0])
          .find((command) => command?._type === "CreateMicrovmImage");
        expect(create?.input).toMatchObject({
          name: `broods-snapshot-${id}`,
          baseImageArn: SOURCE_VERSION.baseImageArn,
          baseImageVersion: "1",
          buildRoleArn: SOURCE_VERSION.buildRoleArn,
          hooks: SOURCE_VERSION.hooks,
          additionalOsCapabilities: ["ALL"],
          codeArtifact: {
            uri: `s3://artifacts/microvm-images/broods-snapshots/${id}.zip`,
          },
        });
      } finally {
        storage.restore();
      }
    });

    it("starts no build and clears its staging when the capture fails", async () => {
      reservedVm();
      microvmExecPayload = {
        ...microvmExecPayload,
        ok: false,
        exit_code: 1,
        stderr: "the changes pass 4294967296 bytes, too large to snapshot",
      };
      const storage = stubS3();
      const {
        MicrovmSandboxExecutor,
      } = require("../src/harness/sandbox/microvm-executor.ts");

      try {
        const failure = await new MicrovmSandboxExecutor({
          provider: "lambda",
          persistent: true,
        })
          .snapshot({ reservationKey: microvmNamespace() })
          .then(
            (): string => "resolved",
            (error: unknown): string => String(error),
          );

        expect(failure).toContain("too large to snapshot");
        expect(storage.deletes).toHaveLength(2);
        const types = microvmSendMock.mock.calls.map((c) => c[0]?._type);
        expect(types).not.toContain("CreateMicrovmImage");
      } finally {
        storage.restore();
      }
    });

    it.each([
      [{ state: "CREATING" }, "building"],
      [{ state: "CREATED", latestActiveImageVersion: "1" }, "active"],
      [{ state: "CREATE_FAILED" }, "build_failed"],
      [{ state: "UPDATED", latestFailedImageVersion: "1" }, "build_failed"],
    ])(
      "reads a snapshot build from its image: %o is %s",
      async (image, state) => {
        microvmImageState = image;
        const {
          MicrovmSandboxExecutor,
        } = require("../src/harness/sandbox/microvm-executor.ts");

        expect(
          await new MicrovmSandboxExecutor({
            provider: "lambda",
          }).snapshotStatus(
            "arn:aws:lambda:us-east-1:123456789012:microvm-image:broods-snapshot-x",
          ),
        ).toBe(state);
      },
    );

    it("boots a pinned snapshot even when image names the variant it came from", async () => {
      const snapshot =
        "arn:aws:lambda:us-east-1:123456789012:microvm-image:broods-snapshot-x";
      findSnapshotSpy.mockImplementation(async () => ({
        accountId: "account-owner",
        scope: "account",
        baseImage: "obscura",
        status: "active",
      }));
      const {
        createSandboxExecutor,
      } = require("../src/harness/sandbox/index.ts");

      await createSandboxExecutor({
        provider: "lambda",
        image: "obscura",
        snapshot: snapshot,
        controlPlane: {
          accountId: "account-owner",
          name: "owner",
          specs: { vcpu: 1, memoryMb: 2048, storageGb: 8 },
        },
      }).run({
        code: "echo ok",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      });

      expect(microvmRunInput().imageIdentifier).toBe(snapshot);
      expect(findSnapshotSpy).toHaveBeenCalledWith("account-owner", snapshot);
    });

    it("refuses to boot a snapshot image no account registered", async () => {
      const {
        createSandboxExecutor,
      } = require("../src/harness/sandbox/index.ts");

      const outcome = await createSandboxExecutor({
        provider: "lambda",
        snapshot:
          "arn:aws:lambda:us-east-1:123456789012:microvm-image:broods-snapshot-y",
        controlPlane: {
          accountId: "account-other",
          name: "other",
          specs: { vcpu: 1, memoryMb: 2048, storageGb: 8 },
        },
      })
        .run({ code: "echo ok", timeoutSeconds: 30, outputLimitBytes: 4096 })
        .then(
          (result: unknown): string => JSON.stringify(result),
          (error: unknown): string => String(error),
        );

      expect(outcome).toContain("snapshot of another account");
      const types = microvmSendMock.mock.calls.map((c) => c[0]?._type);
      expect(types).not.toContain("RunMicrovm");
    });
  });

  describe("snapshot stage lock", () => {
    const devPlane = {
      accountId: "account-owner",
      projectId: "project-1",
      stageId: "stage-dev",
      name: "dev-box",
      specs: { vcpu: 1, memoryMb: 2048, storageGb: 8 },
    };
    const prodSnapshot = {
      accountId: "account-owner",
      scope: { projectId: "project-1", stageId: "stage-prod" },
      baseImage: "default",
      status: "active" as const,
    };
    const lambdaSnapshot =
      "arn:aws:lambda:us-east-1:123456789012:microvm-image:broods-snapshot-prod";
    const cases: Array<[string, SandboxExecutorConfig, () => number]> = [
      [
        "lambda",
        { provider: "lambda", snapshot: lambdaSnapshot },
        (): number =>
          microvmSendMock.mock.calls.filter((c) => c[0]?._type === "RunMicrovm")
            .length,
      ],
      [
        "e2b",
        { provider: "e2b", snapshot: "snap-prod" },
        (): number => e2bCreateMock.mock.calls.length,
      ],
      [
        "daytona",
        { provider: "daytona", snapshot: "broods-prod" },
        (): number => daytonaCreateMock.mock.calls.length,
      ],
      [
        "vercel",
        {
          provider: "vercel",
          snapshot: "snap_prod",
          options: { token: "tok", teamId: "team_1", projectId: "prj_1" },
        },
        (): number => vercelCreateMock.mock.calls.length,
      ],
    ];

    it.each(cases)(
      "%s refuses to boot another stage's snapshot, whoever asks",
      async (_provider, config, creates) => {
        findSnapshotSpy.mockImplementation(async () => prodSnapshot);
        const {
          createSandboxExecutor,
        } = require("../src/harness/sandbox/index.ts");

        const outcome = await createSandboxExecutor({
          ...config,
          controlPlane: devPlane,
        })
          .run({ code: "echo ok", timeoutSeconds: 30, outputLimitBytes: 4096 })
          .then(
            (result: unknown): string => JSON.stringify(result),
            (error: unknown): string => String(error),
          );

        expect(outcome).toContain("snapshot taken on another stage");
        expect(creates()).toBe(0);
      },
    );

    it.each(cases)(
      "%s refuses a snapshot taken before snapshots had a stage",
      async (_provider, config, creates) => {
        findSnapshotSpy.mockImplementation(async () => ({
          accountId: "account-owner",
          baseImage: "default",
          status: "active",
        }));
        const {
          createSandboxExecutor,
        } = require("../src/harness/sandbox/index.ts");

        const outcome = await createSandboxExecutor({
          ...config,
          controlPlane: devPlane,
        })
          .run({ code: "echo ok", timeoutSeconds: 30, outputLimitBytes: 4096 })
          .then(
            (result: unknown): string => JSON.stringify(result),
            (error: unknown): string => String(error),
          );

        expect(outcome).toContain("take it again");
        expect(creates()).toBe(0);
      },
    );

    it.each(cases)(
      "%s boots its own stage's snapshot",
      async (_provider, config, creates) => {
        findSnapshotSpy.mockImplementation(async () => ({
          ...prodSnapshot,
          scope: { projectId: "project-1", stageId: "stage-dev" },
        }));
        const {
          createSandboxExecutor,
        } = require("../src/harness/sandbox/index.ts");

        await createSandboxExecutor({ ...config, controlPlane: devPlane }).run({
          code: "echo ok",
          timeoutSeconds: 30,
          outputLimitBytes: 4096,
        });

        expect(creates()).toBe(1);
      },
    );
  });

  it("resumes a suspended reserved MicroVM before using its endpoint", async () => {
    const ns = microvmNamespace();
    storedSandboxExternalId = "microvm-1";
    microvmGetResponses = [
      { microvmId: "microvm-1", state: "SUSPENDED" },
      {
        microvmId: "microvm-1",
        endpoint: "microvm-1.lambda-microvm.us-east-1.on.aws",
        state: "RUNNING",
      },
    ];
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({
      provider: "lambda",
      persistent: true,
    });

    await executor.run({
      code: "echo ok",
      namespace: ns,
      workspaceRoot: "/mnt/workspaces",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    const types = microvmSendMock.mock.calls.map(
      (c) => (c[0] as { _type?: string })?._type,
    );
    expect(types.filter((type) => type === "GetMicrovm")).toHaveLength(2);
    expect(types).toContain("ResumeMicrovm");
    expect(microvmFetchMock).toHaveBeenCalled();
  });

  it("resumes without waiting for RUNNING when the suspended record has an endpoint", async () => {
    const ns = microvmNamespace();
    storedSandboxExternalId = "microvm-1";
    microvmGetResponses = [
      {
        microvmId: "microvm-1",
        endpoint: "microvm-1.lambda-microvm.us-east-1.on.aws",
        state: "SUSPENDED",
      },
    ];
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({
      provider: "lambda",
      persistent: true,
    });

    await executor.run({
      code: "echo ok",
      namespace: ns,
      workspaceRoot: "/mnt/workspaces",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    const types = microvmSendMock.mock.calls.map(
      (c) => (c[0] as { _type?: string })?._type,
    );
    // #exec retries the proxy's 502/503 while the snapshot restores: no second status poll.
    expect(types).toContain("ResumeMicrovm");
    expect(types.filter((type) => type === "GetMicrovm")).toHaveLength(1);
  });

  it("reuses one auth token across execs on the same MicroVM", async () => {
    const ns = microvmNamespace();
    storedSandboxExternalId = "microvm-token";
    storedMounts = { ...WORKSPACE_MOUNTS, mountSub: "session-token" };
    microvmGetResponses = [
      {
        microvmId: "microvm-token",
        endpoint: "microvm-token.lambda-microvm.us-east-1.on.aws",
        state: "RUNNING",
      },
      {
        microvmId: "microvm-token",
        endpoint: "microvm-token.lambda-microvm.us-east-1.on.aws",
        state: "RUNNING",
      },
    ];
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({
      provider: "lambda",
      persistent: true,
    });
    const request = {
      code: "echo ok",
      namespace: ns,
      workspaceRoot: "/mnt/workspaces",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    };

    await executor.run(request);
    await executor.run(request);

    const types = microvmSendMock.mock.calls.map(
      (c) => (c[0] as { _type?: string })?._type,
    );
    // Two execs plus the mount token the reconnect pushed.
    expect(microvmFetchMock).toHaveBeenCalledTimes(3);
    expect(
      types.filter((type) => type === "CreateMicrovmAuthToken"),
    ).toHaveLength(1);
  });

  it("evicts a live auth token before the cache exceeds its cap", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({
      provider: "lambda",
      persistent: true,
    });
    const run = (externalId: string) => {
      storedSandboxExternalId = externalId;

      return executor.run({
        code: "echo ok",
        namespace: microvmNamespace(),
        workspaceRoot: "/mnt/workspaces",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      });
    };
    const tokenCalls = (): number =>
      microvmSendMock.mock.calls.filter(
        (call) =>
          (call[0] as { _type?: string })?._type === "CreateMicrovmAuthToken",
      ).length;
    const before = tokenCalls();

    for (let index = 0; index <= 512; index += 1) {
      await run(`microvm-cache-cap-${index}`);
    }

    expect(tokenCalls() - before).toBe(513);
    // The 513th insert evicted the oldest live entry, so its VM mints a fresh token.
    await run("microvm-cache-cap-0");
    expect(tokenCalls() - before).toBe(514);
  });

  it("execs a warm reservation straight through the cached endpoint", async () => {
    const ns = microvmNamespace();
    storedSandboxExternalId = "microvm-cache";
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const request = {
      code: "echo ok",
      namespace: ns,
      workspaceRoot: "/mnt/workspaces",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    };

    await createSandboxExecutor({ provider: "lambda", persistent: true }).run(
      request,
    );
    const controlPlaneCalls = microvmSendMock.mock.calls.length;
    const lookups = getSandboxReservationRecordMock.mock.calls.length;
    const posts = microvmFetchMock.mock.calls.length;
    await createSandboxExecutor({ provider: "lambda", persistent: true }).run(
      request,
    );

    // The cached call's only network operation is the POST that runs the code.
    expect(microvmFetchMock.mock.calls.length - posts).toBe(1);
    expect(microvmSendMock.mock.calls.length).toBe(controlPlaneCalls);
    expect(getSandboxReservationRecordMock.mock.calls.length).toBe(lookups);
    expect(lookups).toBe(1);
    expect(
      microvmSendMock.mock.calls.map(
        (c) => (c[0] as { _type?: string })?._type,
      ),
    ).toEqual(["GetMicrovm", "CreateMicrovmAuthToken"]);
  });

  it("falls back to the reservation when the cached endpoint is dead", async () => {
    jest.useFakeTimers();
    const ns = microvmNamespace();
    storedSandboxExternalId = "microvm-stale";
    microvmGetResponses = [
      {
        microvmId: "microvm-stale",
        endpoint: "microvm-stale.lambda-microvm.us-east-1.on.aws",
        state: "RUNNING",
      },
    ];
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({
      provider: "lambda",
      persistent: true,
    });
    const request = {
      code: "echo ok",
      namespace: ns,
      workspaceRoot: "/mnt/workspaces",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    };

    await settleOnFakeClock(executor.run(request));
    // The stale VM 503s until its short budget runs out without running the code, so
    // re-exec on the live VM the reservation now names is safe.
    storedSandboxExternalId = "microvm-1";
    const posted: string[] = [];
    globalThis.fetch = (async (url: string) => {
      posted.push(String(url));
      if (String(url).includes("microvm-stale"))
        return new Response("", { status: 503 });

      return new Response(JSON.stringify(microvmExecPayload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const result = await settleOnFakeClock(executor.run(request));

    expect(result).toMatchObject({ ok: true, provider: "lambda" });
    expect(getSandboxReservationRecordMock).toHaveBeenCalledTimes(2);
    expect(posted.at(-1)).toContain("microvm-1");
  });

  it("mounts the workspace when a guest POST is the first to reach the VM", async () => {
    const ns = microvmNamespace();
    storedSandboxExternalId = null;
    const {
      MicrovmSandboxExecutor,
    } = require("../src/harness/sandbox/microvm-executor.ts");

    await new MicrovmSandboxExecutor({
      provider: "lambda",
      persistent: true,
    }).postReserved({
      namespace: ns,
      workspaceRoot: "/mnt/workspaces",
      path: "/mcp",
      body: {},
      timeoutMs: 1_000,
    });

    // The VM bash reaches next must already carry the mount, or bash writes to local disk.
    const payload = JSON.parse(String(microvmRunInput().runHookPayload));
    expect(payload.workspace).toMatchObject({
      namespace: ns,
      root: "/mnt/workspaces",
    });
  });

  it("posts a guest route on the reserved VM, then through its cached endpoint", async () => {
    storedSandboxExternalId = "microvm-1";
    const posts: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = guestFetch(async (url, init) => {
      posts.push({
        url: url instanceof Request ? url.url : url.toString(),
        init: init,
      });

      return Response.json({ jsonrpc: "2.0", id: "1", result: {} });
    });
    const {
      MicrovmSandboxExecutor,
    } = require("../src/harness/sandbox/microvm-executor.ts");
    const executor = new MicrovmSandboxExecutor({
      provider: "lambda",
      persistent: true,
    });
    const request = {
      reservationKey: microvmNamespace(),
      path: "/mcp",
      body: { server: "obscura" },
      timeoutMs: 1_000,
    };

    expect(await executor.postReserved(request)).toEqual({
      jsonrpc: "2.0",
      id: "1",
      result: {},
    });
    await executor.postReserved(request);

    expect(getSandboxReservationRecordMock).toHaveBeenCalledTimes(1);
    expect(posts.map((post) => post.url)).toEqual([
      "https://microvm-1.lambda-microvm.us-east-1.on.aws/mcp",
      "https://microvm-1.lambda-microvm.us-east-1.on.aws/mcp",
    ]);
    expect(posts[0]!.init?.headers).toEqual({
      "content-type": "application/json",
      "X-aws-proxy-auth": "proxy-token",
      "X-aws-proxy-port": "8080",
    });
    expect(posts[0]!.init?.body).toBe(JSON.stringify({ server: "obscura" }));
  });

  it.each([500, 504])(
    "never resends a guest POST the VM answered with %i",
    async (status) => {
      storedSandboxExternalId = "microvm-1";
      let posts = 0;
      globalThis.fetch = guestFetch(async () => {
        posts += 1;

        return new Response("boom", { status: status });
      });
      const {
        MicrovmSandboxExecutor,
      } = require("../src/harness/sandbox/microvm-executor.ts");

      const failure = await new MicrovmSandboxExecutor({
        provider: "lambda",
        persistent: true,
      })
        .postReserved({
          reservationKey: microvmNamespace(),
          path: "/mcp",
          body: {},
          timeoutMs: 1_000,
        })
        .then(
          (): string => "resolved",
          (error: unknown): string => String(error),
        );

      expect(failure).toContain(`MicroVM /mcp failed (${status}): boom`);
      expect(posts).toBe(1);
    },
  );

  it("sends a command again when the endpoint refused it with 429", async () => {
    storedSandboxExternalId = "microvm-1";
    let commands = 0;
    globalThis.fetch = guestFetch(async () => {
      commands += 1;

      return commands === 1
        ? new Response("Rate limit exceeded", { status: 429 })
        : Response.json(microvmExecPayload);
    });
    const {
      MicrovmSandboxExecutor,
    } = require("../src/harness/sandbox/microvm-executor.ts");

    const result = await new MicrovmSandboxExecutor({
      provider: "lambda",
    }).runHarnessCommand({
      microvmId: "microvm-1",
      endpoint: "microvm-1.lambda-microvm.us-east-1.on.aws",
      reservationKey: microvmNamespace(),
      code: "echo hi",
    });

    expect(result.stdout).toBe("shell ok\n");
    expect(commands).toBe(2);
  });

  it.each(["command", "file write"])(
    "never sends a refused harness %s again once the run is stopped",
    async (kind) => {
      storedSandboxExternalId = "microvm-1";
      const {
        MicrovmHarnessDriver,
      } = require("../src/harness/sandbox/microvm-harness-driver.ts");
      const {
        MicrovmSandboxExecutor,
      } = require("../src/harness/sandbox/microvm-executor.ts");
      const session = await new MicrovmHarnessDriver(
        {
          config: { provider: "lambda", persistent: true },
          reservationKey: microvmNamespace(),
        },
        new MicrovmSandboxExecutor({ provider: "lambda", persistent: true }),
      ).resumeSession({});
      const run = new AbortController();
      // What the stop must not send again; looks, kills and cleanup still go out.
      const wanted = {
        command: "setsid",
        "file write": "/tmp/x",
      }[kind]!;
      let calls = 0;
      globalThis.fetch = guestFetch(async (_url, init) => {
        if (!JSON.parse(requestBodyText(init?.body)).code.includes(wanted)) {
          return Response.json(microvmExecPayload);
        }
        calls += 1;
        run.abort(new Error("run stopped"));

        return calls === 1
          ? new Response("Rate limit exceeded", { status: 429 })
          : Response.json(microvmExecPayload);
      });
      const send = async (): Promise<unknown> => {
        if (kind === "command") {
          return session.runCommand({ command: "x", abortSignal: run.signal });
        }

        return session.writeFile({
          path: "/tmp/x",
          content: new Uint8Array(1),
          abortSignal: run.signal,
        });
      };

      await expect(send()).rejects.toThrow("run stopped");
      expect(calls).toBe(1);
    },
  );

  it.each(["acquireHarnessReservation", "resumeHarnessReservation"])(
    "never sends a refused setup command again once the run is stopped (%s)",
    async (reserve) => {
      storedSandboxExternalId = "microvm-1";
      const run = new AbortController();
      let calls = 0;
      globalThis.fetch = guestFetch(async (_url, init) => {
        if (!requestBodyText(init?.body).includes("uv sync")) {
          return Response.json(microvmExecPayload);
        }
        calls += 1;
        run.abort(new Error("run stopped"));

        return calls === 1
          ? new Response("Rate limit exceeded", { status: 429 })
          : Response.json(microvmExecPayload);
      });
      const {
        MicrovmSandboxExecutor,
      } = require("../src/harness/sandbox/microvm-executor.ts");
      const executor = new MicrovmSandboxExecutor({
        provider: "lambda",
        persistent: true,
        onResume: ["uv sync"],
      });

      await expect(
        executor[reserve]({
          reservationKey: microvmNamespace(),
          abortSignal: run.signal,
        }),
      ).rejects.toThrow("run stopped");
      expect(calls).toBe(1);
    },
  );

  it("never sends a harness command whose run stopped while its token was fetched", async () => {
    const run = new AbortController();
    const send = microvmSendMock.getMockImplementation()!;
    microvmSendMock.mockImplementationOnce(async (command) => {
      run.abort(new Error("run stopped"));

      return send(command);
    });
    let calls = 0;
    globalThis.fetch = guestFetch(async () => {
      calls += 1;

      return Response.json(microvmExecPayload);
    });
    const {
      MicrovmSandboxExecutor,
    } = require("../src/harness/sandbox/microvm-executor.ts");

    await expect(
      new MicrovmSandboxExecutor({ provider: "lambda" }).runHarnessCommand({
        microvmId: "microvm-token",
        endpoint: "microvm-token.lambda-microvm.us-east-1.on.aws",
        reservationKey: microvmNamespace(),
        code: "echo hi",
        sendSignal: run.signal,
      }),
    ).rejects.toThrow("run stopped");
    expect(calls).toBe(0);
  });

  it("starts no try after the time for sending a refused command again", async () => {
    let calls = 0;
    globalThis.fetch = guestFetch(async () => {
      calls += 1;
      // The wait before the next try is 150 ms, so that one would start too late.
      setSystemTime(Date.now() + 29_900);

      return new Response("Rate limit exceeded", { status: 429 });
    });
    const {
      MicrovmSandboxExecutor,
    } = require("../src/harness/sandbox/microvm-executor.ts");

    try {
      await expect(
        new MicrovmSandboxExecutor({ provider: "lambda" }).runHarnessCommand({
          microvmId: "microvm-1",
          endpoint: "microvm-1.lambda-microvm.us-east-1.on.aws",
          reservationKey: microvmNamespace(),
          code: "echo hi",
        }),
      ).rejects.toThrow("did not become ready within 30000ms");
    } finally {
      setSystemTime();
    }
    expect(calls).toBe(1);
  });

  it.each([502, 503])(
    "never resends an MCP call the proxy answered with %i once the VM was ready",
    async (status) => {
      storedSandboxExternalId = "microvm-1";
      let calls = 0;
      globalThis.fetch = guestFetch(async () => {
        calls += 1;

        return calls === 1
          ? new Response("bad gateway", { status: status })
          : Response.json({ jsonrpc: "2.0", id: "1", result: {} });
      });
      const {
        MicrovmSandboxExecutor,
      } = require("../src/harness/sandbox/microvm-executor.ts");

      const failure = await new MicrovmSandboxExecutor({
        provider: "lambda",
        persistent: true,
      })
        .postReserved({
          reservationKey: microvmNamespace(),
          path: "/mcp",
          body: {},
          timeoutMs: 1_000,
        })
        .then(
          (): string => "resolved",
          (error: unknown): string => String(error),
        );

      // The guest answers its own errors with 200, so a late 502/503 may hide a call that ran.
      expect(failure).toContain(`MicroVM /mcp failed (${status})`);
      expect(calls).toBe(1);
    },
  );

  it("stops reading a guest answer past its byte limit", async () => {
    storedSandboxExternalId = "microvm-1";
    globalThis.fetch = guestFetch(
      async () => new Response("x".repeat(16 * 1024 * 1024 + 1)),
    );
    const {
      MicrovmSandboxExecutor,
    } = require("../src/harness/sandbox/microvm-executor.ts");

    const failure = await new MicrovmSandboxExecutor({
      provider: "lambda",
      persistent: true,
    })
      .postReserved({
        reservationKey: microvmNamespace(),
        path: "/mcp",
        body: {},
        timeoutMs: 1_000,
      })
      .then(
        (): string => "resolved",
        (error: unknown): string => String(error),
      );

    expect(failure).toContain("MicroVM /mcp answered more than 16777216 bytes");
  });

  it("waits for a warming VM before it sends the MCP call once", async () => {
    storedSandboxExternalId = "microvm-1";
    const posted: string[] = [];
    let probes = 0;
    globalThis.fetch = stubFetch(async (url, init) => {
      posted.push(
        `${init?.method ?? "GET"} ${new URL(requestUrl(url)).pathname}`,
      );
      if (requestUrl(url).endsWith("/healthz")) {
        probes += 1;

        return probes < 3
          ? new Response("", { status: 503 })
          : new Response("ok");
      }

      return Response.json({ jsonrpc: "2.0", id: "1", result: {} });
    });
    const {
      MicrovmSandboxExecutor,
    } = require("../src/harness/sandbox/microvm-executor.ts");

    const reply = await new MicrovmSandboxExecutor({
      provider: "lambda",
      persistent: true,
    }).postReserved({
      reservationKey: microvmNamespace(),
      path: "/mcp",
      body: {},
      timeoutMs: 1_000,
    });

    expect(reply).toEqual({ jsonrpc: "2.0", id: "1", result: {} });
    expect(posted).toEqual([
      "GET /healthz",
      "GET /healthz",
      "GET /healthz",
      "POST /mcp",
    ]);
  });

  it("resends a guest POST whose connection was refused, then takes the answer", async () => {
    storedSandboxExternalId = "microvm-1";
    let posts = 0;
    globalThis.fetch = guestFetch(async () => {
      posts += 1;
      if (posts === 1) {
        throw Object.assign(new TypeError("connection refused"), {
          code: "ECONNREFUSED",
        });
      }

      return Response.json({ jsonrpc: "2.0", id: "1", result: { tools: [] } });
    });
    const {
      MicrovmSandboxExecutor,
    } = require("../src/harness/sandbox/microvm-executor.ts");

    const reply = await new MicrovmSandboxExecutor({
      provider: "lambda",
      persistent: true,
    }).postReserved({
      reservationKey: microvmNamespace(),
      path: "/mcp",
      body: {},
      timeoutMs: 1_000,
    });

    expect(reply).toEqual({ jsonrpc: "2.0", id: "1", result: { tools: [] } });
    expect(posts).toBe(2);
  });

  it("answers a guest POST whose burst header is malformed", async () => {
    storedSandboxExternalId = "microvm-1";
    globalThis.fetch = guestFetch(async () =>
      Response.json(
        { jsonrpc: "2.0", id: "1", result: {} },
        { headers: { "x-sandbox-burst": "{not json" } },
      ),
    );
    const {
      MicrovmSandboxExecutor,
    } = require("../src/harness/sandbox/microvm-executor.ts");

    const reply = await new MicrovmSandboxExecutor({
      provider: "lambda",
      persistent: true,
      controlPlane: {
        accountId: "acct_burst",
        name: "mcp-host",
        specs: { vcpu: 1, memoryMb: 2048, storageGb: 8 },
        ownCredentials: true,
      },
    }).postReserved({
      reservationKey: microvmNamespace(),
      path: "/mcp",
      body: {},
      timeoutMs: 1_000,
    });

    expect(reply).toEqual({ jsonrpc: "2.0", id: "1", result: {} });
  });

  it("checks the account's budget before a guest POST on platform credentials", async () => {
    storedSandboxExternalId = "microvm-1";
    let posts = 0;
    globalThis.fetch = guestFetch(async () => {
      posts += 1;

      return Response.json({ jsonrpc: "2.0", id: "1", result: {} });
    });
    const budget = spyOn(planLimits, "assertSandboxBudget").mockImplementation(
      async (): Promise<void> => {
        throw new Error("sandbox budget exhausted");
      },
    );
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");

    try {
      const executor = createSandboxExecutor({
        provider: "lambda",
        persistent: true,
        controlPlane: {
          accountId: "acct_budget",
          name: "mcp-host",
          specs: { vcpu: 1, memoryMb: 2048, storageGb: 8 },
        },
      });

      const failure = await executor
        .postReserved({
          reservationKey: microvmNamespace(),
          path: "/mcp",
          body: {},
          timeoutMs: 1_000,
        })
        .then(
          (): string => "resolved",
          (error: unknown): string => String(error),
        );

      expect(failure).toContain("sandbox budget exhausted");
      expect(budget).toHaveBeenCalledWith("acct_budget");
      expect(posts).toBe(0);
    } finally {
      budget.mockRestore();
    }
  });

  it("checks the account's budget before a harness session starts or runs a command", async () => {
    let calls = 0;
    globalThis.fetch = guestFetch(async () => {
      calls += 1;

      return Response.json({ ok: true });
    });
    const budget = spyOn(planLimits, "assertSandboxBudget").mockImplementation(
      async (): Promise<void> => {
        throw new Error("sandbox budget exhausted");
      },
    );
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");

    try {
      const executor = createSandboxExecutor({
        provider: "lambda",
        persistent: true,
        controlPlane: {
          accountId: "acct_budget",
          name: "harness",
          specs: { vcpu: 1, memoryMb: 2048, storageGb: 8 },
        },
      });
      const reservationKey = microvmNamespace();
      const failures = await Promise.all(
        [
          executor.acquireHarnessReservation({
            reservationKey: reservationKey,
          }),
          executor.resumeHarnessReservation({ reservationKey: reservationKey }),
          executor.runHarnessCommand({
            microvmId: "microvm-1",
            endpoint: "https://microvm-1.example.com",
            reservationKey: reservationKey,
            code: "echo hi",
          }),
        ].map((call: Promise<unknown>) =>
          call.then(
            (): string => "resolved",
            (error: unknown): string => String(error),
          ),
        ),
      );

      expect(failures).toEqual([
        "Error: sandbox budget exhausted",
        "Error: sandbox budget exhausted",
        "Error: sandbox budget exhausted",
      ]);
      expect(calls).toBe(0);
    } finally {
      budget.mockRestore();
    }
  });

  it("never resends a guest POST whose connection dropped mid-request", async () => {
    storedSandboxExternalId = "microvm-1";
    let posts = 0;
    globalThis.fetch = guestFetch(async () => {
      posts += 1;

      throw Object.assign(new TypeError("socket closed"), {
        code: "ECONNRESET",
      });
    });
    const {
      MicrovmSandboxExecutor,
    } = require("../src/harness/sandbox/microvm-executor.ts");

    const failure = await new MicrovmSandboxExecutor({
      provider: "lambda",
      persistent: true,
    })
      .postReserved({
        reservationKey: microvmNamespace(),
        path: "/mcp",
        body: {},
        timeoutMs: 1_000,
      })
      .then(
        (): string => "resolved",
        (error: unknown): string => String(error),
      );

    expect(failure).toContain("socket closed");
    expect(posts).toBe(1);
  });

  it("surfaces an exec that outlived its deadline instead of posting it again", async () => {
    const ns = microvmNamespace();
    storedSandboxExternalId = "microvm-1";
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({
      provider: "lambda",
      persistent: true,
    });
    const request = {
      code: "sleep infinity",
      namespace: ns,
      workspaceRoot: "/mnt/workspaces",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    };

    await executor.run({ ...request, code: "echo ok" });
    const posted: string[] = [];
    globalThis.fetch = (async (
      _url: string,
      init?: RequestInit,
    ): Promise<Response> => {
      posted.push(requestBodyText(init?.body));
      throw new DOMException("", "TimeoutError");
    }) as unknown as typeof fetch;

    await expect(executor.run(request)).rejects.toThrow(DOMException);
    expect(
      posted.filter((body): boolean => body.includes("sleep infinity")),
    ).toHaveLength(1);
  });

  it("fails on a proxy 504 instead of posting the command again", async () => {
    const ns = microvmNamespace();
    storedSandboxExternalId = "microvm-1";
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({
      provider: "lambda",
      persistent: true,
    });
    const request = {
      code: "sleep 900",
      namespace: ns,
      workspaceRoot: "/mnt/workspaces",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    };

    await executor.run({ ...request, code: "echo ok" });
    const posted: string[] = [];
    globalThis.fetch = (async (
      _url: string,
      init?: RequestInit,
    ): Promise<Response> => {
      posted.push(requestBodyText(init?.body));

      return new Response("", { status: 504 });
    }) as unknown as typeof fetch;

    await expect(executor.run(request)).rejects.toThrow(
      "MicroVM /exec failed (504)",
    );
    expect(
      posted.filter((body): boolean => body.includes("sleep 900")),
    ).toHaveLength(1);
  });

  it("recreates the reserved MicroVM only when the provider says it is gone", async () => {
    const ns = microvmNamespace();
    storedSandboxExternalId = "microvm-gone";
    microvmGetResponses = [
      Object.assign(new Error("MicroVM does not exist"), {
        name: "ResourceNotFoundException",
      }),
    ];
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({
      provider: "lambda",
      persistent: true,
    });

    const result = await executor.run({
      code: "echo ok",
      namespace: ns,
      workspaceRoot: "/mnt/workspaces",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    expect(result).toMatchObject({ ok: true, provider: "lambda" });
    const types = microvmSendMock.mock.calls.map(
      (c) => (c[0] as { _type?: string })?._type,
    );
    expect(types).toContain("RunMicrovm");
    // Dropped only on the dead id, so a concurrent re-claim with a fresh VM survives.
    expect(deleteSandboxInstanceMock).toHaveBeenCalledWith(
      "lambda",
      ns,
      undefined,
      "microvm-gone",
    );
  });

  it("waits for a mount the /run hook is still establishing", async () => {
    jest.useFakeTimers();
    const ns = microvmNamespace();
    storedSandboxExternalId = null;
    microvmMountPendingChecks = 3;
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({
      provider: "lambda",
      persistent: true,
    });

    const result = await settleOnFakeClock(
      executor.run({
        code: "echo ok",
        namespace: ns,
        workspaceRoot: "/mnt/workspaces",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      }),
    );

    expect(result).toMatchObject({ ok: true, provider: "lambda" });
    expect(microvmMountPendingChecks).toBe(0);
    const types = microvmSendMock.mock.calls.map(
      (c) => (c[0] as { _type?: string })?._type,
    );
    expect(types).not.toContain("TerminateMicrovm");
  });

  it("releases the reservation when the create-time mount check fails", async () => {
    jest.useFakeTimers();
    const ns = microvmNamespace();
    storedSandboxExternalId = null;
    microvmMountLive = false;
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({
      provider: "lambda",
      persistent: true,
    });
    const startedAt = Date.now();

    const failure = await settleOnFakeClock(
      executor.run({
        code: "echo ok",
        namespace: ns,
        workspaceRoot: "/mnt/workspaces",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      }),
    ).then(
      (): string => "resolved",
      (error: Error): string => error.message,
    );
    expect(failure).toContain("mount is not live");
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(30_000);

    // A VM that never mounted must not stay reserved, or the next call writes to its disk.
    const types = microvmSendMock.mock.calls.map(
      (c) => (c[0] as { _type?: string })?._type,
    );
    expect(types).toContain("TerminateMicrovm");
    expect(deleteSandboxInstanceMock).toHaveBeenCalled();
    expect(storedSandboxExternalId).toBeNull();
    expect(revokeSpy.mock.calls).toEqual([
      [ns, mountTargetSpy.mock.calls[0]![3]!],
    ]);
  });

  const CLOSED_ROUTE = {
    MICROVM_FILE_SYSTEM_NETWORK_CONNECTOR_ARN:
      "arn:aws:lambda:us-east-1:123456789012:network-connector:file-system",
    FILE_SYSTEM_CLOSED_MOUNT_ADDRESS: "tls://file-system-closed.test:7070",
  };

  it.each([
    { network: undefined, named: "network (deny-all)" },
    {
      network: undefined,
      named: "network (deny-all) reaches the workspace file server only over",
      route: true,
    },
    { network: { mode: "restricted" }, named: "network (restricted)" },
    { network: { mode: "allow-all" }, named: undefined },
  ])(
    "names a closed network when the workspace does not mount: $network, own route $route",
    async ({ network, named, route }) => {
      if (route) Object.assign(process.env, CLOSED_ROUTE);
      jest.useFakeTimers();
      storedSandboxExternalId = null;
      microvmMountLive = false;
      const {
        createSandboxExecutor,
      } = require("../src/harness/sandbox/index.ts");
      const executor = createSandboxExecutor({
        provider: "lambda",
        persistent: true,
        network: network,
      });

      const failure = await settleOnFakeClock(
        executor.run({
          code: "echo ok",
          namespace: microvmNamespace(),
          workspaceRoot: "/mnt/workspaces",
          timeoutSeconds: 30,
          outputLimitBytes: 4096,
        }),
      ).then(
        (): string => "resolved",
        (error: Error): string => error.message,
      );
      for (const name of Object.keys(CLOSED_ROUTE)) delete process.env[name];

      expect(failure).toContain("mount is not live");
      expect(failure.includes('network: { mode: "allow-all" }')).toBe(!!named);
      if (named) expect(failure).toContain(named);
    },
  );

  it("recreates the reserved MicroVM when its reservation points at a terminated one", async () => {
    const ns = microvmNamespace();
    storedSandboxExternalId = "microvm-dead";
    // GetMicrovm still answers for a TERMINATED VM, so "not found" never fires.
    microvmGetResponses = [{ microvmId: "microvm-dead", state: "TERMINATED" }];
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({
      provider: "lambda",
      persistent: true,
    });

    const result = await executor.run({
      code: "echo ok",
      namespace: ns,
      workspaceRoot: "/mnt/workspaces",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    expect(result).toMatchObject({ ok: true, provider: "lambda" });
    const types = microvmSendMock.mock.calls.map(
      (c) => (c[0] as { _type?: string })?._type,
    );
    expect(types).toContain("RunMicrovm");
    expect(deleteSandboxInstanceMock).toHaveBeenCalledWith(
      "lambda",
      ns,
      undefined,
      "microvm-dead",
    );
  });

  it.each([
    { name: "ThrottlingException", message: "Rate exceeded" },
    { name: "AccessDeniedException", message: "Role not found" },
  ])(
    "keeps the reserved MicroVM when its lookup fails with $name",
    async ({ name, message }) => {
      const ns = microvmNamespace();
      storedSandboxExternalId = "microvm-1";
      microvmGetResponses = [Object.assign(new Error(message), { name: name })];
      const {
        createSandboxExecutor,
      } = require("../src/harness/sandbox/index.ts");
      const executor = createSandboxExecutor({
        provider: "lambda",
        persistent: true,
      });

      await expect(
        executor.run({
          code: "echo ok",
          namespace: ns,
          workspaceRoot: "/mnt/workspaces",
          timeoutSeconds: 30,
          outputLimitBytes: 4096,
        }),
      ).rejects.toThrow(message);

      const types = microvmSendMock.mock.calls.map(
        (c) => (c[0] as { _type?: string })?._type,
      );
      expect(types).not.toContain("RunMicrovm");
      expect(deleteSandboxInstanceMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    { name: "ResourceNotFoundException", message: "MicroVM does not exist" },
    { name: "AccessDeniedException", message: "Role not found" },
  ])(
    "starts a new conversation only when AWS says the machine is gone: $name",
    async ({ name, message }): Promise<void> => {
      const { createSandboxExecutor } =
        await import("../src/harness/sandbox/index.ts");
      storedSandboxExternalId = "microvm-gone";
      microvmGetResponses = [Object.assign(new Error(message), { name: name })];
      const executor = createSandboxExecutor({
        provider: "lambda",
        persistent: true,
      }) as import("../src/harness/sandbox/microvm-executor.ts").MicrovmSandboxExecutor;
      const fresh = mock(async (): Promise<unknown> => ({}));

      const opened = openAiSdkHarnessSession({
        abortSignal: new AbortController().signal,
        machine: "lambda:machine",
        agent: { createSession: async (): Promise<unknown> => ({}) } as never,
        sandbox: {
          createSession: fresh,
          resumeSession: (): Promise<unknown> =>
            executor.resumeHarnessReservation({
              reservationKey: "acct:agent:harness",
            }),
        } as never,
        stored: {
          harnessType: "opencode",
          sessionId: "native-session",
          resumeState: { type: "resume-session" } as never,
          machine: "lambda:machine",
        },
        type: "opencode",
      });

      if (name === "ResourceNotFoundException") await opened;
      else await expect(opened).rejects.toThrow(message);
      expect(fresh).toHaveBeenCalledTimes(
        name === "ResourceNotFoundException" ? 1 : 0,
      );
    },
  );

  it("neither hides nor releases a MicroVM that AWS did not let it look up", async (): Promise<void> => {
    storedSandboxExternalId = "microvm-1";
    const denied = Object.assign(new Error("Role not found"), {
      name: "AccessDeniedException",
    });
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({
      provider: "lambda",
      persistent: true,
    });
    const refuse = async (): Promise<never> => {
      throw denied;
    };

    microvmSendMock.mockImplementationOnce(refuse);
    expect(await executor.getInstanceInfo({ namespace: NS })).toEqual({
      externalId: "microvm-1",
      state: "unknown",
      errorMessage: "Role not found",
    });
    const send = microvmSendMock.getMockImplementation()!;
    microvmSendMock.mockImplementation(async (command) =>
      (command as { _type?: string })._type === "TerminateMicrovm"
        ? await refuse()
        : await send(command),
    );
    await expect(executor.release({ namespace: NS })).rejects.toThrow(
      "failed to terminate MicroVM microvm-1 (AccessDeniedException)",
    );
    microvmSendMock.mockImplementation(send);
    expect(deleteSandboxInstanceMock).not.toHaveBeenCalled();
  });

  it.each([
    ["committed, drops the record once the MicroVM is stopped", true, false],
    ["committed, keeps and shows a MicroVM AWS will not stop", true, true],
    ["never landed, leaves it to Convex to refuse the row", false, true],
  ])("after a rejected claim that %s", async (_name, landed, refused) => {
    const send = microvmSendMock.getMockImplementation()!;
    microvmSendMock.mockImplementation(async (command) => {
      if (
        refused &&
        (command as { _type?: string })._type === "TerminateMicrovm"
      ) {
        throw Object.assign(new Error("Rate exceeded"), {
          name: "ThrottlingException",
        });
      }

      return send(command);
    });
    claimSandboxInstanceMock.mockImplementationOnce(
      async (_provider, _key, externalId): Promise<boolean> => {
        if (landed) storedSandboxExternalId = externalId;
        throw new Error("claim response lost");
      },
    );
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");

    const run = createSandboxExecutor({
      provider: "lambda",
      persistent: true,
      controlPlane: { accountId: "acct_1", sandboxId: "sandbox_1" },
    }).run({
      code: "echo ok",
      namespace: microvmNamespace(),
      workspaceRoot: "/mnt/workspaces",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });
    await expect(run).rejects.toThrow("claim response lost");
    microvmSendMock.mockImplementation(send);

    expect(deleteSandboxInstanceMock).toHaveBeenCalledTimes(refused ? 0 : 1);
    expect(storedSandboxExternalId).toBe(
      landed && refused ? "microvm-1" : null,
    );
    expect(upsertSandboxInstanceMock).toHaveBeenCalledTimes(refused ? 1 : 0);
  });

  it.each([
    ["shows no MicroVM it stopped when a rejected claim's record stays", true],
    ["stops its own MicroVM after a lost claim with no readable winner", false],
  ])("%s", async (_name, rejected) => {
    claimSandboxInstanceMock.mockImplementationOnce(
      async (_provider, _key, externalId): Promise<boolean> => {
        if (rejected) {
          storedSandboxExternalId = externalId;
          throw new Error("Convex is away");
        }
        getSandboxReservationRecordMock.mockImplementationOnce(async () => {
          throw new Error("Convex is away");
        });

        return false;
      },
    );
    if (rejected) {
      deleteSandboxInstanceMock.mockImplementationOnce(async () => {
        throw new Error("Convex is away");
      });
    }
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");

    await expect(
      createSandboxExecutor({
        provider: "lambda",
        persistent: true,
        controlPlane: { accountId: "acct_1", sandboxId: "sandbox_1" },
      }).run({
        code: "echo ok",
        namespace: microvmNamespace(),
        workspaceRoot: "/mnt/workspaces",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      }),
    ).rejects.toThrow("Convex is away");

    expect(
      microvmSendMock.mock.calls.filter(
        ([command]) =>
          (command as { _type?: string })._type === "TerminateMicrovm",
      ),
    ).toHaveLength(1);
    expect(upsertSandboxInstanceMock).not.toHaveBeenCalled();
  });

  it("says why the winner of a lost claim cannot be used", async () => {
    claimSandboxInstanceMock.mockImplementationOnce(async () => {
      storedSandboxExternalId = "microvm-winner";
      microvmGetResponses = [
        Object.assign(new Error("Role not found"), {
          name: "AccessDeniedException",
        }),
      ];

      return false;
    });
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");

    await expect(
      createSandboxExecutor({ provider: "lambda", persistent: true }).run({
        code: "echo ok",
        namespace: microvmNamespace(),
        workspaceRoot: "/mnt/workspaces",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      }),
    ).rejects.toThrow("Role not found");
  });

  it("reports a missing reserved MicroVM as absent during status refresh", async () => {
    storedSandboxExternalId = "microvm-missing";
    microvmGetResponses = [
      Object.assign(new Error("MicroVM does not exist"), {
        name: "ResourceNotFoundException",
      }),
    ];
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({
      provider: "lambda",
      persistent: true,
    });

    await expect(
      executor.getInstanceInfo({ namespace: NS }),
    ).resolves.toBeNull();
  });

  it("fails persistent MicroVM runs when a lifecycle hook exits nonzero", async () => {
    const ns = microvmNamespace();
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    microvmExecPayload = {
      ...microvmExecPayload,
      ok: false,
      exit_code: 22,
      stdout: "",
      stderr: "hook failed\n",
    };
    const executor = createSandboxExecutor({
      provider: "lambda",
      persistent: true,
      onCreate: "exit 22",
    });

    await expect(
      executor.run({
        code: "echo ok",
        namespace: ns,
        workspaceRoot: "/mnt/workspaces",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      }),
    ).rejects.toThrow("hook failed");
  });

  it("pushes a fresh, bounded mount token of the reserved session to a reconnected MicroVM", async () => {
    storedSandboxExternalId = "microvm-1";
    storedMounts = WORKSPACE_MOUNTS;
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");

    await createSandboxExecutor({ provider: "lambda", persistent: true }).run({
      code: "echo ok",
      namespace: microvmNamespace(),
      workspaceRoot: "/mnt/workspaces",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    const push = microvmFetchMock.mock.calls.find((call) =>
      String(call[0]).endsWith("/workspace/token"),
    );
    expect(push?.[1]).toMatchObject({
      body: JSON.stringify({ token: MOUNT_TARGET.token }),
      signal: expect.any(AbortSignal),
    });
    expect(mountTargetSpy.mock.calls.at(-1)?.[3]).toBe("session-1");
  });

  it("keeps one mount session for a reserved MicroVM's whole life and revokes it on release", async () => {
    const ns = microvmNamespace();
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({
      provider: "lambda",
      persistent: true,
    });
    const request = {
      code: "echo ok",
      namespace: ns,
      workspaceRoot: "/mnt/workspaces",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    };

    await executor.run(request);
    // The live mount keeps its boot token: no push, and nothing of it is revoked.
    const session = mountTargetSpy.mock.calls[0]![3]!;
    expect(session).toMatch(/^[0-9a-f-]{36}$/);
    expect(storedMounts.mountSub).toBe(session);
    expect(mountTargetSpy).toHaveBeenCalledTimes(1);
    expect(revokeSpy).not.toHaveBeenCalled();

    setSystemTime(new Date(Date.now() + 13 * 60 * 60 * 1000));
    try {
      await executor.run(request);
    } finally {
      setSystemTime();
    }
    expect(mountTargetSpy.mock.calls.map((call) => call[3])).toEqual([
      session,
      session,
    ]);

    await executor.release({ namespace: ns });
    expect(revokeSpy.mock.calls).toEqual([[ns, session]]);
  });

  it("revokes the mount session of a reserved MicroVM found gone", async () => {
    const ns = microvmNamespace();
    storedSandboxExternalId = "microvm-dead";
    storedMounts = { ...WORKSPACE_MOUNTS, mountSub: "session-dead" };
    microvmGetResponses = [{ microvmId: "microvm-dead", state: "TERMINATED" }];
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");

    await createSandboxExecutor({ provider: "lambda", persistent: true }).run({
      code: "echo ok",
      namespace: ns,
      workspaceRoot: "/mnt/workspaces",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    expect(revokeSpy.mock.calls).toEqual([[ns, "session-dead"]]);
  });

  it.each([
    { name: "takes a fresh token and runs", refusals: 1, launches: 1 },
    { name: "is replaced and runs on the new one", refusals: 2, launches: 2 },
  ])(
    "a reserved MicroVM whose workspace died $name",
    async ({ refusals, launches }) => {
      const ns = microvmNamespace();
      const {
        createSandboxExecutor,
      } = require("../src/harness/sandbox/index.ts");
      const answer = microvmFetchMock.getMockImplementation()!;
      const events: string[] = [];
      let refused = 0;
      microvmFetchMock.mockImplementation(
        async (url: string, init?: RequestInit & { body?: string }) => {
          if (url.endsWith("/workspace/token")) events.push("token");
          const body = JSON.parse(init?.body ?? "{}") as {
            code?: string;
            namespace?: string;
          };
          if (body.code !== "echo ok") return await answer(url, init);
          expect(body.namespace).toBeDefined();
          if (refused++ < refusals) {
            events.push("refused");

            return Response.json(
              {
                ok: false,
                timed_out: false,
                duration_ms: 0,
                stdout: "",
                stderr: "the mount ended",
                error: "workspace_unmounted",
              },
              { status: 409 },
            );
          }
          events.push("ran");

          return await answer(url, init);
        },
      );
      const audit = spyOn(
        sandboxAuditEvents,
        "recordSandboxAuditEvent",
      ).mockResolvedValue();
      microvmDrainExit = WRITES_LOST_EXIT;
      microvmExecPayload = { ...microvmExecPayload, stderr: "a.txt is gone" };

      try {
        const result = await createSandboxExecutor({
          provider: "lambda",
          persistent: true,
          controlPlane: { accountId: "acct_1" },
        }).run({
          code: "echo ok",
          namespace: ns,
          workspaceRoot: "/mnt/workspaces",
          timeoutSeconds: 30,
          outputLimitBytes: 4096,
        });
        expect(result.ok).toBe(true);
        // What the old VM could not save is owed to the workspace, once.
        const told = tellNotice(withOwed(ns, result));
        expect(told.includes("a.txt is gone")).toBe(launches > 1);
        expect(withOwed(ns, result).notice).toBeUndefined();
        expect(audit).toHaveBeenCalledTimes(launches - 1);
      } finally {
        microvmFetchMock.mockImplementation(answer);
        audit.mockRestore();
      }

      expect(events).toEqual(
        launches === 1
          ? ["refused", "token", "ran"]
          : ["refused", "token", "refused", "ran"],
      );
      const types = microvmSendMock.mock.calls.map(
        (c) => (c[0] as { _type?: string })?._type,
      );
      expect(types.filter((type) => type === "RunMicrovm")).toHaveLength(
        launches,
      );
      expect(revokeSpy).toHaveBeenCalledTimes(launches - 1);
    },
  );

  it.each([
    ["cannot mount its workspace", WORKSPACE_MOUNTS],
    ["was made without the workspace", {}],
  ])(
    "two commands that find a MicroVM which %s end it, never the one that replaced it",
    async (_name, mounts) => {
      const ns = microvmNamespace();
      storedSandboxExternalId = "microvm-old";
      storedMounts = mounts;
      const {
        createSandboxExecutor,
      } = require("../src/harness/sandbox/index.ts");
      const answer = microvmFetchMock.getMockImplementation()!;
      const send = microvmSendMock.getMockImplementation()!;
      const terminated: string[] = [];
      const replaced = Promise.withResolvers<void>();
      microvmSendMock.mockImplementation(async (command) => {
        const id = (command.input as { microvmIdentifier?: string })
          ?.microvmIdentifier;
        if (command._type === "TerminateMicrovm") terminated.push(id ?? "");
        const sent = await send(command);

        return command._type === "GetMicrovm"
          ? { ...sent, microvmId: id, endpoint: `${id}.test` }
          : sent;
      });
      microvmFetchMock.mockImplementation(async (url, init) =>
        url.includes("microvm-old.") && init?.body?.includes("echo")
          ? Response.json(
              {
                ...microvmExecPayload,
                ok: false,
                error: "workspace_unmounted",
              },
              { status: 409 },
            )
          : await answer(url, init),
      );
      // The second command reads the old row, and goes on once the first has the new VM.
      getSandboxReservationRecordMock.mockImplementationOnce(async () => {
        await replaced.promise;

        return {
          externalId: "microvm-old",
          claimedAt: Date.now(),
          ...mounts,
        };
      });
      const run = (): Promise<SandboxRunResult> =>
        createSandboxExecutor({ provider: "lambda", persistent: true }).run({
          code: "echo ok",
          namespace: ns,
          timeoutSeconds: 30,
          outputLimitBytes: 4096,
        });
      try {
        const second = run();
        const first = await run();
        replaced.resolve();

        expect([first.ok, (await second).ok]).toEqual([true, true]);
      } finally {
        microvmFetchMock.mockImplementation(answer);
        microvmSendMock.mockImplementation(send);
      }

      expect(new Set(terminated)).toEqual(new Set(["microvm-old"]));
    },
  );

  it("keeps a reserved MicroVM whose mount may still save its writes, and runs nothing", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const answer = microvmFetchMock.getMockImplementation()!;
    let sent = 0;
    microvmFetchMock.mockImplementation(async (url, init) => {
      if (!init?.body?.includes("echo ok")) return await answer(url, init);
      sent += 1;

      return Response.json(
        {
          ok: false,
          timed_out: false,
          duration_ms: 0,
          stdout: "",
          stderr: "the mount does not answer",
          error: "workspace_unavailable",
        },
        { status: 409 },
      );
    });
    try {
      await expect(
        createSandboxExecutor({ provider: "lambda", persistent: true }).run({
          code: "echo ok",
          namespace: microvmNamespace(),
          workspaceRoot: "/mnt/workspaces",
          timeoutSeconds: 30,
          outputLimitBytes: 4096,
        }),
      ).rejects.toThrow("nothing was run: the mount does not answer");
    } finally {
      microvmFetchMock.mockImplementation(answer);
    }

    expect(sent).toBe(1);
    const types = microvmSendMock.mock.calls.map(([command]) => command._type);
    expect(types).not.toContain("TerminateMicrovm");
  });

  it("carries what the guest says was lost, and acknowledges it once a reader got it", async () => {
    microvmExecPayload = {
      ...microvmExecPayload,
      notice: { id: 9, text: "killed" },
    };
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");

    const executor = createSandboxExecutor({
      provider: "lambda",
      persistent: true,
    });
    const namespace = microvmNamespace();
    storedSandboxExternalId = "microvm-notice";
    const acks = async (): Promise<unknown> => {
      const result = await executor.run({
        code: "echo ok",
        namespace: namespace,
        workspaceRoot: "/mnt/workspaces",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      });
      const { body } = microvmFetchMock.mock.calls.at(-1)![1] as {
        body: string;
      };
      if (told) expect(tellNotice(result)).toContain("killed");
      told = true;

      return (JSON.parse(body) as { ack?: number }).ack;
    };
    let told = false;

    // The first result reaches nobody, the second does.
    expect([await acks(), await acks(), await acks()]).toEqual([
      undefined,
      undefined,
      9,
    ]);
  });

  it("launches a detached background job in the persistent MicroVM and returns a jobId", async () => {
    const ns = microvmNamespace();
    storedSandboxExternalId = "microvm-1";
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({
      provider: "lambda",
      persistent: true,
      onResume: ["uv sync"],
    });

    const handle = await executor.runBackground({
      code: "uv run train.py",
      namespace: ns,
      workspaceRoot: "/mnt/workspaces",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
      jobId: "job_test",
      callback: {
        url: "https://fn.example/v1/sandbox-jobs/job_test/complete",
        token: "tok-123",
      },
    });

    expect(handle.jobId).toBe("job_test");
    // Not necessarily the first POST: a reconnect pushes a mount token first.
    const launched = execBodies().find((code) => code.includes("setsid bash"))!;
    expect(launched).toContain("setsid bash");
    expect(launched).toContain("job_test.running");
    expect(launched).toContain(`.fp-jobs/${ns}`);
    // HOME is the persistent workspace, not a throwaway dir the guest deletes on return.
    for (const marker of ["setsid bash", "uv sync"]) {
      expect(execEnv(marker)).toMatchObject({
        HOME: `/mnt/workspaces/${ns}`,
        TMPDIR: "/tmp",
      });
    }
  });

  it("runs a command and hooks nobody named the workspace for in the one the VM was made for", async () => {
    storedSandboxExternalId = "microvm-1";
    storedMounts = { mountRoot: "/data/ws", mountSub: "session-1" };
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    await createSandboxExecutor({
      provider: "lambda",
      persistent: true,
      onResume: ["echo hook"],
    }).run({
      code: "echo mine",
      reservationKey: `${microvmNamespace()}/issues/${NS}`,
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    const posts = microvmPosts().filter((post) => post.code?.includes("echo"));
    expect(posts).toHaveLength(2);
    for (const post of posts) {
      expect(post.namespace).toMatch(/^fs-[0-9a-f]{40}$/);
      expect(post.workspace_root).toBe("/data/ws");
    }
  });

  it("still runs in the workspace, and is saved, when its row is from before it kept the folder", async () => {
    storedSandboxExternalId = "microvm-1";
    storedMounts = { mountSub: "session-1" };
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({
      provider: "lambda",
      persistent: true,
      options: { workspaceRoot: "/data/ws" },
    });
    const namespace = microvmNamespace();
    await executor.run({
      code: "echo mine",
      namespace: namespace,
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });
    expect(
      microvmPosts().find((post) => post.code === "echo mine"),
    ).toMatchObject({ namespace: namespace, workspace_root: "/data/ws" });
    expect(saveSandboxInstanceMock.mock.calls.at(-1)).toContain("/data/ws");

    await executor.release({ namespace: namespace });
    expect(
      microvmFetchMock.mock.calls.some(([url]) =>
        url.endsWith("/workspace/end"),
      ),
    ).toBe(true);
  });

  it("replaces a reserved VM made without the workspace a run asks for, and says so", async () => {
    storedSandboxExternalId = "microvm-old";
    storedMounts = {};
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const namespace = microvmNamespace();
    const result = await createSandboxExecutor({
      provider: "lambda",
      persistent: true,
    }).run({
      code: "echo ok",
      namespace: namespace,
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    expect(tellNotice(withOwed(namespace, result))).toContain(
      "a sandbox without this workspace",
    );
    expect(microvmRunInput().runHookPayload).toContain('"workspace"');
  });

  it("gives a foreground run on a reserved VM with no workspace the hooks' HOME", async () => {
    const key = agentSandboxReservationKey("acct_1", "ag_1", "sb_1");
    storedSandboxExternalId = "microvm-1";
    storedMounts = {};
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({
      provider: "lambda",
      persistent: true,
    });
    const request = { timeoutSeconds: 30, outputLimitBytes: 4096 };

    await executor.run({ ...request, code: "echo own", reservationKey: key });
    storedMounts = WORKSPACE_MOUNTS;
    await executor.run({
      ...request,
      code: "echo mounted",
      namespace: microvmNamespace(),
      workspaceRoot: "/mnt/workspaces",
    });

    expect(execEnv("echo own")).toMatchObject({
      HOME: `/mnt/workspaces/${key}`,
      TMPDIR: "/tmp",
    });
    // A workspace run keeps `~` in its namespace, which the guest sets itself.
    expect(execEnv("echo mounted")?.HOME).toBeUndefined();
  });

  it("asserts the workspace mount before launching a background job on a new MicroVM", async () => {
    const ns = microvmNamespace();
    storedSandboxExternalId = null;
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({
      provider: "lambda",
      persistent: true,
    });

    await executor.runBackground({
      code: "uv run train.py",
      namespace: ns,
      workspaceRoot: "/mnt/workspaces",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
      jobId: "job_mounted",
    });

    const bodies = execBodies();
    const assertion = bodies.findIndex((code) =>
      code.includes("mountpoint -q "),
    );
    const launch = bodies.findIndex((code) => code.includes("setsid bash"));
    expect(assertion).toBeGreaterThanOrEqual(0);
    expect(assertion).toBeLessThan(launch);
  });

  it("passes the egress network connector for a restricted MicroVM network", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({
      provider: "lambda",
      network: { mode: "restricted" },
    });

    await executor.run({
      code: "echo ok",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });
    const runInput = microvmRunInput();
    expect(runInput.egressNetworkConnectors).toEqual([
      "arn:aws:lambda:us-east-1:123456789012:network-connector:vpc-egress",
    ]);
  });

  const SHARED_EGRESS =
    "arn:aws:lambda:us-east-1:123456789012:network-connector:vpc-egress";

  it.each([
    {
      name: "a closed one with a workspace takes the file server's network",
      network: undefined,
      namespace: NS,
      env: CLOSED_ROUTE,
      connectors: [CLOSED_ROUTE.MICROVM_FILE_SYSTEM_NETWORK_CONNECTOR_ARN],
      address: CLOSED_ROUTE.FILE_SYSTEM_CLOSED_MOUNT_ADDRESS,
    },
    {
      name: "a restricted one with a workspace does too",
      network: { mode: "restricted" },
      namespace: NS,
      env: CLOSED_ROUTE,
      connectors: [CLOSED_ROUTE.MICROVM_FILE_SYSTEM_NETWORK_CONNECTOR_ARN],
      address: CLOSED_ROUTE.FILE_SYSTEM_CLOSED_MOUNT_ADDRESS,
    },
    {
      name: "a closed one without a workspace stays fully closed",
      network: undefined,
      namespace: undefined,
      env: CLOSED_ROUTE,
      connectors: [SHARED_EGRESS],
      address: undefined,
    },
    {
      name: "an open one keeps the internet and the public address",
      network: { mode: "allow-all" },
      namespace: NS,
      env: CLOSED_ROUTE,
      connectors: undefined,
      address: undefined,
    },
    {
      name: "a connector without its address is no route",
      network: undefined,
      namespace: NS,
      env: { ...CLOSED_ROUTE, FILE_SYSTEM_CLOSED_MOUNT_ADDRESS: undefined },
      connectors: [SHARED_EGRESS],
      address: undefined,
    },
  ])(
    "picks the network of a MicroVM: $name",
    async ({ network, namespace, env, connectors, address }) => {
      Object.assign(process.env, env);
      for (const [name, value] of Object.entries(env))
        if (value === undefined) delete process.env[name];
      const {
        createSandboxExecutor,
      } = require("../src/harness/sandbox/index.ts");
      const executor = createSandboxExecutor({
        provider: "lambda",
        network: network,
      });

      await executor
        .run({
          code: "echo ok",
          namespace: namespace,
          workspaceRoot: "/mnt/workspaces",
          timeoutSeconds: 30,
          outputLimitBytes: 4096,
        })
        .finally((): void => {
          for (const name of Object.keys(CLOSED_ROUTE))
            delete process.env[name];
        });

      expect(microvmRunInput().egressNetworkConnectors).toEqual(connectors);
      expect(mountTargetSpy.mock.calls.map((call) => call[4]?.address)).toEqual(
        namespace ? [address] : [],
      );
    },
  );

  it("refuses a restricted allowlist instead of silently launching on the shared connector", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({
      provider: "lambda",
      network: {
        mode: "restricted",
        allowDomains: ["api.example.com"],
        allowCidrs: ["10.0.0.0/8"],
      },
    });

    await expect(
      executor.run({
        code: "echo ok",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      }),
    ).rejects.toThrow(
      "cannot enforce network.allowDomains or network.allowCidrs",
    );
    expect(microvmSendMock).not.toHaveBeenCalled();
  });

  it("fails closed when a restricted MicroVM network has no egress connector", async () => {
    delete process.env.MICROVM_EGRESS_NETWORK_CONNECTOR_ARN;
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({
      provider: "lambda",
      network: { mode: "restricted" },
    });

    await expect(
      executor.run({
        code: "echo ok",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      }),
    ).rejects.toThrow("MICROVM_EGRESS_NETWORK_CONNECTOR_ARN");
    expect(microvmSendMock).not.toHaveBeenCalled();
  });

  it("applies the harness output limit to MicroVM responses", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    microvmExecPayload = {
      ...microvmExecPayload,
      stdout: "abcdef",
      stderr: "uvwxyz",
    };
    const executor = createSandboxExecutor({ provider: "lambda" });

    const result = await executor.run({
      code: "echo ok",
      timeoutSeconds: 30,
      outputLimitBytes: 3,
    });

    expect(result.stdout).toBe("abc\n[output truncated]");
    expect(result.stderr).toBe("uvw\n[output truncated]");
    expect(result.truncated).toBe(true);
  });

  it("does not synthesize an S3 workspace cwd for E2B commands", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({
      provider: "e2b",
      envVars: { MY_API_BASE: "https://api.example.com" },
      snapshot: "mounted-template",
      options: { workspaceRoot: "/workspace" },
    });

    const result = await executor.run({
      code: "mkdir -p notes && echo hi > notes/a.txt && cat notes/a.txt",
      namespace: NS,
      workspaceRoot: "/workspace",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    expect(result).toMatchObject({ ok: true, provider: "e2b", stdout: "ok\n" });
    expect(e2bCreateMock).toHaveBeenCalledWith(
      expect.objectContaining({ template: "mounted-template" }),
    );
    expect(e2bRunMock.mock.calls[0]).toEqual([
      "mkdir -p notes && echo hi > notes/a.txt && cat notes/a.txt",
      {
        timeoutMs: 30000,
        envs: { MY_API_BASE: "https://api.example.com" },
      },
    ]);
    expect(e2bKillMock).toHaveBeenCalledTimes(1);
  });

  it("returns an E2B non-zero exit as a result with its output", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    e2bRunMock.mockImplementationOnce(async () => {
      throw new E2BCommandExitError(1, "partial\n", "no match\n");
    });

    const result = await createSandboxExecutor({ provider: "e2b" }).run({
      code: "grep foo file",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    expect(result).toMatchObject({
      ok: false,
      exitCode: 1,
      stdout: "partial\n",
      stderr: "no match\n",
    });
  });

  it("keeps a finished E2B or Daytona result when the ephemeral teardown fails", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    e2bKillMock.mockImplementationOnce(async () => {
      throw new Error("kill failed");
    });
    daytonaDeleteMock.mockImplementationOnce(async () => {
      throw new Error("delete failed");
    });
    const request = {
      code: "echo ok",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    };

    const results = [
      await createSandboxExecutor({ provider: "e2b" }).run(request),
      await createSandboxExecutor({ provider: "daytona" }).run(request),
    ];

    expect(results).toMatchObject([{ ok: true }, { ok: true }]);
  });

  it("launches persistent E2B background jobs with the native command API", async () => {
    const { E2BSandboxExecutor } =
      await import("../src/harness/sandbox/e2b-executor.ts");
    const executor = new E2BSandboxExecutor({
      provider: "e2b",
      persistent: true,
      network: { mode: "allow-all" },
      snapshot: "runtime-template",
    });

    const handle = await executor.runBackground({
      code: "node runner.js",
      reservationKey: "custom-tool:acct_1:qs78zwc4z4q5ysxm74fgrhd13s88xxt",
      jobId: "job_test",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    expect(handle).toEqual({ jobId: "job_test", externalId: "e2b-sandbox" });
    expect(e2bRunMock).toHaveBeenCalledWith("node runner.js", {
      background: true,
      timeoutMs: 30000,
      envs: {},
    });
    expect(e2bDisconnectMock).toHaveBeenCalledTimes(1);
  });

  it("runs Daytona commands as-is and mounts the workspace's file system disk in a setup command", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({
      provider: "daytona",
      envVars: { MY_API_BASE: "https://api.example.com" },
      snapshot: "fuse-file-system",
      options: { workspaceRoot: "/mnt/workspaces" },
    });

    const result = await executor.run({
      code: "echo hi && ls",
      namespace: `${NS}/agent/fs-agent`,
      workspaceRoot: "/mnt/workspaces",
      timeoutSeconds: 45,
      outputLimitBytes: 4096,
    });

    expect(result).toMatchObject({
      ok: true,
      provider: "daytona",
      stdout: "ok\n",
    });
    // Deny-all by default, yet the sandbox reaches the file server host it mounts from.
    expect(daytonaCreateMock).toHaveBeenCalledWith(
      "fuse-file-system",
      expect.objectContaining({
        env: { MY_API_BASE: "https://api.example.com" },
        networkPolicy: { blockAll: true, allowCidrs: ["127.0.0.1/32"] },
      }),
    );
    const mountPath = `'/mnt/workspaces/${NS}/agent/fs-agent'`;
    const mount = daytonaRunMock.mock.calls[0];
    expect(mount?.[0]).toBe(
      `exec file-system session up --json --server '127.0.0.1:7001' ${mountPath}`,
    );
    expect(Object.keys((mount?.[1] as { env: object }).env)).toEqual([
      "FILE_SYSTEM_TOKEN",
    ]);
    // The env reaches the command too: reconnect builds no create options to carry an edit.
    expect(daytonaRunMock).toHaveBeenCalledWith(
      inMount(`/mnt/workspaces/${NS}/agent/fs-agent`, "echo hi && ls"),
      {
        env: { MY_API_BASE: "https://api.example.com" },
        executionTimeoutSeconds: 45,
      },
    );
    // The mount ships and stops after the command, before the sandbox is deleted.
    expect(String(daytonaRunMock.mock.calls.at(-1)?.[0])).toContain(
      "exec file-system session down --stop-users 10 ",
    );
    expect(daytonaDeleteMock).toHaveBeenCalledTimes(1);
    // The deleted sandbox's tokens are revoked off the call's clock.
    await drainInFlight();
  });
  it("drains a Daytona mount when the command throws, keeping the command's error and naming a failed drain", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const runDefault = daytonaRunMock.getMockImplementation()!;
    daytonaRunMock.mockImplementation(async (command: string) => {
      if (command.includes("echo boom")) throw new Error("daytona exec lost");
      const drain = command.includes("file-system session down ");

      return {
        reason: "exited",
        exitCode: drain ? 5 : 0,
        stdout: sessionStdout(command, drain ? { error: "NOT SHIPPED" } : {}),
        stderr: "",
        output: "",
      };
    });

    const error = await createSandboxExecutor({
      provider: "daytona",
      snapshot: "fuse-file-system",
    })
      .run({
        code: "echo boom",
        namespace: NS,
        workspaceRoot: "/mnt/workspaces",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      })
      .catch((caught: unknown) => caught)
      .finally(() => daytonaRunMock.mockImplementation(runDefault));

    expect(String(error)).toContain("daytona exec lost");
    expect(String(error)).toContain(
      "the workspace's last writes may not be saved, so look before you run this again: /ws: NOT SHIPPED",
    );
    expect(daytonaDeleteMock).toHaveBeenCalledTimes(1);
    await drainInFlight();
  });

  it("mounts, ends and clears Daytona workspaces where the sandbox has them, whatever the config's root is now", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const config = { provider: "daytona", persistent: true };
    await createSandboxExecutor({
      ...config,
      options: { workspaceRoot: "/data/ws/" },
    }).run({
      code: "echo first",
      namespace: NS,
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });
    const executor = createSandboxExecutor({
      ...config,
      options: { workspaceRoot: "/moved" },
    });
    await executor.run({
      code: "echo hi",
      namespace: NS,
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });
    await executor.snapshot({ namespace: NS });
    await executor.release({ namespace: NS });

    const scripts = daytonaRunMock.mock.calls
      .map(([script]) => String(script))
      .filter((script) => script.includes("file-system"));
    expect(scripts.length).toBeGreaterThanOrEqual(3);
    for (const script of scripts) expect(script).toContain("'/data/ws");
  });

  it("drains every file system mount of a started Daytona sandbox before release deletes it", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");

    await createSandboxExecutor({
      provider: "daytona",
      persistent: true,
    }).release({
      reservationKey: "reservation-1",
      expectedExternalId: "kept-1",
    });

    const drain = daytonaRunMock.mock.calls.findIndex(([code]) =>
      String(code).includes("file-system session down "),
    );
    expect(drain).toBeGreaterThanOrEqual(0);
    expect(daytonaRunMock.mock.invocationCallOrder[drain]!).toBeLessThan(
      daytonaDeleteMock.mock.invocationCallOrder[0]!,
    );
  });

  it("enforces a restricted domain list on Daytona, with the file server's name beside a mount", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    process.env.FILE_SYSTEM_MOUNT_ADDRESS = "tls://localhost:7443";
    const executor = createSandboxExecutor({
      provider: "daytona",
      network: {
        mode: "restricted",
        allowDomains: ["api.example.com", "*.pypi.org"],
        allowCidrs: ["1.1.1.1/32"],
      },
    });
    const request = {
      code: "echo hi",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    };

    await executor.run(request);
    await executor.run({ ...request, namespace: NS });

    expect(
      daytonaCreateMock.mock.calls.map(([, options]): unknown => options),
    ).toMatchObject([
      {
        networkPolicy: {
          blockAll: true,
          allowCidrs: ["1.1.1.1/32"],
          allowDomains: ["api.example.com", "*.pypi.org"],
        },
      },
      {
        networkPolicy: {
          blockAll: true,
          allowCidrs: ["1.1.1.1/32", "127.0.0.1/32"],
          allowDomains: ["api.example.com", "*.pypi.org", "localhost"],
        },
      },
    ]);
  });

  it.each([80, 443])(
    "refuses a Daytona sandbox with a domain list and a workspace mounted on port %d before it is made",
    async (port) => {
      const {
        createSandboxExecutor,
      } = require("../src/harness/sandbox/index.ts");
      process.env.FILE_SYSTEM_MOUNT_ADDRESS = `tls://localhost:${port}`;
      const executor = createSandboxExecutor({
        provider: "daytona",
        network: { mode: "restricted", allowDomains: ["api.example.com"] },
      });
      const request = {
        code: "echo hi",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      };

      await expect(executor.run({ ...request, namespace: NS })).rejects.toThrow(
        `cannot mount a workspace on port ${port}`,
      );
      expect(daytonaCreateMock).not.toHaveBeenCalled();
      expect((await executor.run(request)).ok).toBe(true);
    },
  );

  it("turns Daytona's idle stop back on at the first call with no live job", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    storedSandboxExternalId = "daytona-1";
    daytonaIdleExpiry = undefined;
    const executor = createSandboxExecutor({
      provider: "daytona",
      persistent: true,
    });
    const ref = { jobId: "job_1", reservationKey: "reservation-1" };
    const answer = (stdout: string) => async () => ({
      reason: "exited",
      exitCode: 0,
      stdout: stdout,
      stderr: "",
      output: stdout,
    });

    daytonaRunMock
      .mockImplementationOnce(answer("1\n"))
      .mockImplementationOnce(answer("running\n"));
    await executor.jobStatus(ref);
    expect(daytonaUpdateLifecycleMock).not.toHaveBeenCalled();

    daytonaRunMock
      .mockImplementationOnce(answer("0\n"))
      .mockImplementationOnce(answer("0\n"))
      .mockImplementationOnce(answer("done 0\n"));
    expect(await executor.jobStatus(ref)).toMatchObject({
      state: "completed",
    });
    expect(daytonaUpdateLifecycleMock).toHaveBeenCalledWith({
      idleExpirySeconds: 900,
      onIdleTimeout: "stop",
    });
  });

  it("switches Daytona's idle stop off again when a job launched during the restore", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    storedSandboxExternalId = "daytona-1";
    daytonaIdleExpiry = undefined;
    const answer = (stdout: string) => async () => ({
      reason: "exited",
      exitCode: 0,
      stdout: stdout,
      stderr: "",
      output: stdout,
    });
    daytonaRunMock
      .mockImplementationOnce(answer("0\n"))
      .mockImplementationOnce(answer("1\n"));

    await createSandboxExecutor({
      provider: "daytona",
      persistent: true,
    }).run({
      code: "echo ok",
      reservationKey: "reservation-1",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    expect(daytonaUpdateLifecycleMock.mock.calls).toEqual([
      [{ idleExpirySeconds: 900, onIdleTimeout: "stop" }],
      [{ idleExpirySeconds: -1 }],
    ]);
  });

  it("still runs the command when restoring Daytona's idle stop fails", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    storedSandboxExternalId = "daytona-1";
    daytonaIdleExpiry = undefined;
    daytonaRunMock.mockImplementationOnce(async () => {
      throw new Error("sandbox transition in progress");
    });

    const result = await createSandboxExecutor({
      provider: "daytona",
      persistent: true,
    }).run({
      code: "echo ok",
      reservationKey: "reservation-1",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    expect(result).toMatchObject({ ok: true, stdout: "ok\n" });
  });

  it("gives a Daytona background job the current env, not the one from creation", async () => {
    const { DaytonaSandboxExecutor } =
      await import("../src/harness/sandbox/daytona-executor.ts");
    const executor = new DaytonaSandboxExecutor({
      provider: "daytona",
      persistent: true,
      envVars: { MY_API_BASE: "https://edited.example.com" },
    });

    await executor.runBackground({
      code: "sleep 1",
      reservationKey: "custom-tool:acct_1:qs78zwc4z4q5ysxm74fgrhd13s88xxt",
      jobId: "job_env",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
      callback: { url: "https://core.example.com/cb", token: "cb-token" },
    });

    expect(daytonaRunMock.mock.calls.at(-1)?.[1]).toEqual({
      env: {
        MY_API_BASE: "https://edited.example.com",
        __CB_TOKEN: "cb-token",
      },
    });
    // Off before the launch, and again after it in case a racing call restored it.
    expect(daytonaUpdateLifecycleMock.mock.calls).toEqual([
      [{ idleExpirySeconds: -1 }],
      [{ idleExpirySeconds: -1 }],
    ]);
  });

  it("refuses a Daytona apiUrl so its key never reaches Daytona Cloud", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({
      provider: "daytona",
      options: {
        apiUrl: "https://tenant-daytona.example.com",
        apiKey: "tenant-key",
      },
    });

    await expect(
      executor.run({
        code: "echo ok",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      }),
    ).rejects.toThrow("config.options.apiUrl was removed");
    expect(daytonaCreateMock).not.toHaveBeenCalled();
  });

  it("sends none of a saved config's removed mount options to Daytona", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const s3Endpoint = "https://s3-retired.example.com";
    await createSandboxExecutor({
      provider: "daytona",
      options: { mountAwsS3Buckets: true, s3Endpoint: s3Endpoint },
    }).run({ code: "echo ok", timeoutSeconds: 30, outputLimitBytes: 4096 });

    const sent = JSON.stringify([
      daytonaClientOptionsSeen,
      daytonaCreateMock.mock.calls,
      daytonaRunMock.mock.calls,
    ]);
    expect(daytonaCreateMock).toHaveBeenCalledTimes(1);
    expect(sent).not.toContain(s3Endpoint);
    expect(sent).not.toContain("mountAwsS3Buckets");
  });

  it("restores Daytona's idle stop when a job's callback reports it finished", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    storedSandboxExternalId = "daytona-1";
    daytonaIdleExpiry = undefined;
    const answer = (stdout: string) => async () => ({
      reason: "exited",
      exitCode: 0,
      stdout: stdout,
      stderr: "",
      output: stdout,
    });
    daytonaRunMock
      .mockImplementationOnce(answer("0\n"))
      .mockImplementationOnce(answer("0\n"));

    await createSandboxExecutor({
      provider: "daytona",
      persistent: true,
    }).jobFinished({ jobId: "job_1", reservationKey: "reservation-1" });

    expect(daytonaUpdateLifecycleMock).toHaveBeenCalledWith({
      idleExpirySeconds: 900,
      onIdleTimeout: "stop",
    });
  });

  it("refuses to forget a Daytona Cloud sandbox for a config that kept apiUrl", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");

    await expect(
      createSandboxExecutor({
        provider: "daytona",
        persistent: true,
        options: {
          apiKey: "self-hosted-key",
          apiUrl: "https://daytona.example",
        },
      }).release({
        reservationKey: "reservation-1",
        expectedExternalId: "sbx_cloud1",
      }),
    ).rejects.toThrow("cannot release a Daytona Cloud sandbox");
    expect(daytonaDeleteMock).not.toHaveBeenCalled();
  });

  it("forgets, without calling Daytona, a sandbox whose config kept apiUrl", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");

    await createSandboxExecutor({
      provider: "daytona",
      persistent: true,
      options: { apiKey: "self-hosted-key", apiUrl: "https://daytona.example" },
    }).release({
      reservationKey: "reservation-1",
      expectedExternalId: "old-1",
    });

    expect(daytonaDeleteMock).not.toHaveBeenCalled();
    expect(daytonaClientOptionsSeen).not.toContainEqual({
      apiKey: "self-hosted-key",
    });
  });

  it("recreates a Daytona reservation whose v0 sandbox id the v2 API refuses", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    storedSandboxExternalId = "3f1c2b9e-8d4a-4f6b-9c2e-1a2b3c4d5e6f";
    daytonaGetError = new ConflictError("sandbox is not archived", {
      statusCode: 409,
      code: "V0_SANDBOX_NOT_IMPORTABLE",
    });

    await createSandboxExecutor({ provider: "daytona", persistent: true }).run({
      code: "echo ok",
      reservationKey: "reservation-1",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    expect(daytonaCreateMock).toHaveBeenCalledTimes(1);
  });

  it("drops a Daytona reservation whose v0 sandbox the v2 API cannot delete", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    daytonaDeleteMock.mockImplementationOnce(async () => {
      throw new ConflictError("sandbox is not archived", {
        statusCode: 409,
        code: "V0_SANDBOX_NOT_IMPORTABLE",
      });
    });

    await expect(
      createSandboxExecutor({
        provider: "daytona",
        persistent: true,
        options: { apiKey: "v0-era-key" },
      }).release({
        reservationKey: "reservation-1",
        expectedExternalId: "3f1c2b9e-8d4a-4f6b-9c2e-1a2b3c4d5e6f",
      }),
    ).resolves.toBeUndefined();
  });

  it("still tears down a Daytona sandbox whose config kept organizationId", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");

    await createSandboxExecutor({
      provider: "daytona",
      persistent: true,
      options: { apiKey: "legacy-key", organizationId: "org-id" },
    }).release({
      reservationKey: "reservation-1",
      expectedExternalId: "old-1",
    });

    expect(daytonaDeleteMock).toHaveBeenCalledWith("old-1");
  });

  it("creates a Daytona sandbox with the config's own key and region", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");

    await createSandboxExecutor({
      provider: "daytona",
      options: { apiKey: "tenant-key", region: "eu" },
    }).run({ code: "echo ok", timeoutSeconds: 30, outputLimitBytes: 4096 });

    expect(daytonaClientOptionsSeen[0]).toEqual({ apiKey: "tenant-key" });
    expect(daytonaCreateMock.mock.calls[0]?.[1]).toMatchObject({
      region: "eu",
      networkPolicy: { blockAll: true },
      lifecyclePolicy: { timeoutSeconds: 330, onTimeout: "delete" },
    });
  });

  it("runs Vercel commands and adapts async command output", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({
      provider: "vercel",
      network: {
        mode: "restricted",
        allowDomains: ["api.example.com"],
        allowCidrs: ["10.0.0.0/8"],
      },
      options: { token: "tok", teamId: "team_1", projectId: "prj_1" },
    });

    const result = await executor.run({
      code: "echo hi",
      namespace: NS,
      workspaceRoot: "/mnt/workspaces",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    expect(result).toMatchObject({
      ok: true,
      provider: "vercel",
      stdout: "vercel ok\n",
    });
    expect(vercelCreateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        token: "tok",
        teamId: "team_1",
        projectId: "prj_1",
        persistent: false,
        // The 30 s call plus room for its setup.
        timeout: 330_000,
        // A workspace run mounts, so the file server host joins the allow list.
        networkPolicy: {
          allow: ["api.example.com"],
          subnets: { allow: ["10.0.0.0/8", "127.0.0.1/32"] },
        },
      }),
    );
    expect(vercelRunCommandMock).toHaveBeenCalledWith(
      expect.objectContaining({
        cmd: "bash",
        args: ["-lc", inMount(`/mnt/workspaces/${NS}`, "echo hi")],
        timeoutMs: 30000,
      }),
    );
    // The mount ships and stops after the command, before the session is stopped.
    expect(vercelRunCommandMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        args: ["-lc", expect.stringContaining("file-system session down ")],
      }),
    );
    expect(vercelStopMock).toHaveBeenCalledTimes(1);
  });

  it("drains a Vercel mount when the command throws, and keeps the command's error", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const runDefault = vercelRunCommandMock.getMockImplementation()!;
    vercelRunCommandMock.mockImplementation(async (params) => {
      const script = (params.args as string[])[1]!;
      if (script.includes("echo boom")) throw new Error("vercel exec lost");

      return {
        exitCode: 0,
        stdout: async () => sessionStdout(script),
        stderr: async () => "",
      };
    });

    await expect(
      createSandboxExecutor({
        provider: "vercel",
        options: { token: "tok", teamId: "team_1", projectId: "prj_1" },
      })
        .run({
          code: "echo boom",
          namespace: NS,
          workspaceRoot: "/mnt/workspaces",
          timeoutSeconds: 30,
          outputLimitBytes: 4096,
        })
        .finally(() => vercelRunCommandMock.mockImplementation(runDefault)),
    ).rejects.toThrow("vercel exec lost");
    expect(vercelCommandIncludes("file-system session down ")).toBe(true);
    expect(vercelStopMock).toHaveBeenCalledTimes(1);
  });

  it.each(["daytona", "vercel"])(
    "a %s result carries what was lost before its command",
    async (provider) => {
      const {
        createSandboxExecutor,
      } = require("../src/harness/sandbox/index.ts");
      const lost = { id: 7, text: "killed" };
      if (provider === "daytona")
        daytonaRunMock.mockImplementationOnce(async (script) => ({
          reason: "exited",
          exitCode: 0,
          stdout: sessionStdout(script, { notice: lost }),
          stderr: "",
          output: "",
        }));
      else
        vercelRunCommandMock.mockImplementationOnce(async (params) => ({
          exitCode: 0,
          stdout: async () =>
            sessionStdout((params.args as string[])[1]!, { notice: lost }),
          stderr: async () => "",
        }));
      const result = await createSandboxExecutor({
        provider: provider,
        options:
          provider === "vercel"
            ? { token: "tok", teamId: "team_1", projectId: "prj_1" }
            : {},
      }).run({
        code: "echo hi",
        namespace: NS,
        workspaceRoot: "/mnt/workspaces",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      });

      expect(result.notice).toMatchObject(lost);
    },
  );

  it("drains every file system mount of a running Vercel sandbox before release deletes it", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    vercelSession = { ...vercelSession, status: "running" };

    await createSandboxExecutor({
      provider: "vercel",
      persistent: true,
      options: { token: "tok", teamId: "team_1", projectId: "prj_1" },
    }).release({ reservationKey: "reservation-1", expectedExternalId: "kept" });

    expect(vercelCommandIncludes("file-system session down ")).toBe(true);
    expect(vercelRunCommandMock.mock.invocationCallOrder[0]!).toBeLessThan(
      vercelDeleteMock.mock.invocationCallOrder[0]!,
    );
  });

  it("drops identity names from account env on Vercel jobs and setup hooks", async () => {
    const { VercelSandboxExecutor } =
      await import("../src/harness/sandbox/vercel-executor.ts");
    const executor = new VercelSandboxExecutor({
      ...persistentVercelConfig(),
      onCreate: ["true"],
      envVars: { FOO: "bar", BROODS_RUN_TOKEN: "spoofed" },
    });

    await executor.runBackground({
      ...persistentVercelRun(),
      code: "sleep 1",
      jobId: "job_env",
    });

    const envs = vercelRunCommandMock.mock.calls
      .map((call): object | undefined => call[0].env as object | undefined)
      .filter(
        (env): boolean => env !== undefined && !("FILE_SYSTEM_TOKEN" in env),
      );
    expect(envs.length).toBeGreaterThanOrEqual(2);
    for (const env of envs) {
      expect(env).toMatchObject({ FOO: "bar" });
      expect(env).not.toHaveProperty("BROODS_RUN_TOKEN");
    }
  });

  function vercelMountConfig(): SandboxExecutorConfig {
    return {
      provider: "vercel",
      network: { mode: "deny-all" },
      options: {
        token: "tok",
        teamId: "team_1",
        projectId: "prj_1",
      },
    };
  }

  function vercelMountCommand(): Record<string, unknown> | undefined {
    return vercelRunCommandMock.mock.calls
      .map((call): Record<string, unknown> => call[0])
      .find((params): boolean =>
        JSON.stringify(params.args).includes("file-system session up "),
      );
  }

  it("mounts a Vercel workspace on a token only the mount command sees", async () => {
    const { VercelSandboxExecutor } =
      await import("../src/harness/sandbox/vercel-executor.ts");
    process.env.FILE_SYSTEM_MOUNT_ADDRESS =
      "tls://file-system.example.com:7443";
    mountTargetSpy.mockResolvedValueOnce({
      ...MOUNT_TARGET,
      server: "file-system.example.com:7443",
      tls: true,
    });
    const executor = new VercelSandboxExecutor(vercelMountConfig());

    await executor.run({
      code: "cat notes.md",
      namespace: NS,
      workspaceRoot: "/mnt/workspaces",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    const create = vercelCreateMock.mock.calls[0]?.[0];
    expect(create).toHaveProperty("networkPolicy", {
      allow: ["file-system.example.com"],
    });
    const mount = vercelMountCommand();
    expect(mount).toHaveProperty(
      ["args", 1],
      `exec file-system session up --json --server 'file-system.example.com:7443' --tls '/mnt/workspaces/${NS}'`,
    );
    expect(mount).toHaveProperty("env", {
      FILE_SYSTEM_TOKEN: MOUNT_TARGET.token,
    });
    expect(vercelRunCommandMock.mock.calls.at(-1)?.[0]).not.toHaveProperty(
      "env.FILE_SYSTEM_TOKEN",
    );
  });
  it("keeps Vercel job markers off the workspace mount", async () => {
    const { VercelSandboxExecutor } =
      await import("../src/harness/sandbox/vercel-executor.ts");
    const executor = new VercelSandboxExecutor({
      ...persistentVercelConfig(),
      onCreate: ["npm install"],
    });

    await executor.run(persistentVercelRun());

    expect(
      vercelCommandIncludes(
        `'/mnt/workspaces/.fp-jobs/${NS}/.fp-lifecycle-created'`,
      ),
    ).toBe(true);
  });

  it("boots a Vercel snapshot id as a snapshot and anything else as an image", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const auth = { token: "tok", teamId: "team_1", projectId: "prj_1" };
    for (const snapshot of ["vercel/sandbox/python:3.14", "snap_abc"]) {
      await createSandboxExecutor({
        provider: "vercel",
        snapshot: snapshot,
        options: auth,
      }).run({
        code: "python --version",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      });
    }

    const [image, fromSnapshot] = vercelCreateMock.mock.calls.map(
      (call) => call[0],
    );
    expect(image).toMatchObject({ image: "vercel/sandbox/python:3.14" });
    expect(image).not.toHaveProperty("source");
    expect(fromSnapshot).toMatchObject({
      source: { type: "snapshot", snapshotId: "snap_abc" },
    });
    expect(fromSnapshot).not.toHaveProperty("image");
  });

  it("captures a reserved Daytona, E2B or Vercel sandbox as a snapshot it can boot", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const ref = { reservationKey: "reservation-1" };

    storedSandboxExternalId = "daytona-1";
    const daytona = await createSandboxExecutor({
      provider: "daytona",
      persistent: true,
    }).snapshot(ref);
    const [daytonaId, daytonaImage] = daytonaCaptureImageMock.mock.calls[0]!;
    expect(daytonaId).toBe("daytona-1");
    expect(daytona).toEqual({ snapshotId: daytonaImage?.name });

    storedSandboxExternalId = "e2b-1";
    expect(
      await createSandboxExecutor({
        provider: "e2b",
        persistent: true,
        network: { mode: "allow-all" },
      }).snapshot(ref),
    ).toEqual({ snapshotId: "team/broods-snap:default" });
    expect(e2bCreateSnapshotMock.mock.calls[0]?.[0]).toBe("e2b-1");

    storedSandboxExternalId = "vercel-1";
    expect(
      await createSandboxExecutor({
        provider: "vercel",
        persistent: true,
        options: { token: "tok", teamId: "team_1", projectId: "prj_1" },
      }).snapshot(ref),
    ).toEqual({ snapshotId: "snap_captured" });
    expect(vercelGetMock.mock.calls.at(-1)?.[0]).toMatchObject({
      name: "vercel-1",
    });
    // A pinned snapshot must outlive Vercel's 30-day default.
    expect(vercelSnapshotMock).toHaveBeenCalledWith({ expiration: 0 });
  });

  it.each(["daytona", "vercel"] as const)(
    "takes no %s snapshot while a workspace mount cannot save what it holds",
    async (provider) => {
      const {
        createSandboxExecutor,
      } = require("../src/harness/sandbox/index.ts");
      storedSandboxExternalId = `${provider}-1`;
      const unsaved = "the workspace at /m could not be saved to its disk";
      if (provider === "daytona")
        daytonaRunMock.mockImplementationOnce(async () => ({
          reason: "exited",
          exitCode: 1,
          stdout: "",
          stderr: unsaved,
          output: unsaved,
        }));
      else
        vercelRunCommandMock.mockImplementationOnce(async () => ({
          exitCode: 1,
          stdout: async () => "",
          stderr: async () => unsaved,
        }));

      await expect(
        createSandboxExecutor({
          provider: provider,
          persistent: true,
          options: { token: "tok", teamId: "team_1", projectId: "prj_1" },
        }).snapshot({ reservationKey: "reservation-1" }),
      ).rejects.toThrow(unsaved);
      expect(vercelSnapshotMock).not.toHaveBeenCalled();
      expect(daytonaCaptureImageMock).not.toHaveBeenCalled();
    },
  );

  it("refuses a Daytona capture that did not end ready", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    storedSandboxExternalId = "daytona-1";
    daytonaImageStatus = "failed";

    await expect(
      createSandboxExecutor({ provider: "daytona", persistent: true }).snapshot(
        { reservationKey: "reservation-1" },
      ),
    ).rejects.toThrow("is failed, not ready");
    expect(daytonaImageDeleteMock).toHaveBeenCalledWith("img_1");
  });

  it("deletes a Daytona capture whose readiness read fails", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    storedSandboxExternalId = "daytona-1";
    daytonaImageGetError = new Error("read timed out");

    await expect(
      createSandboxExecutor({ provider: "daytona", persistent: true }).snapshot(
        { reservationKey: "reservation-1" },
      ),
    ).rejects.toThrow("read timed out");
    expect(daytonaImageDeleteMock).toHaveBeenCalledWith("img_1");
  });

  it("recreates a Daytona reservation whose sandbox is destroyed while starting", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    storedSandboxExternalId = "daytona-dying";
    daytonaState = "starting";
    daytonaWaitError = new SandboxTerminalStateError(
      "daytona-dying",
      "destroyed",
    );

    await createSandboxExecutor({ provider: "daytona", persistent: true }).run({
      code: "echo ok",
      reservationKey: "reservation-1",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });

    expect(daytonaCreateMock).toHaveBeenCalledTimes(1);
    expect(revokeSpy.mock.calls).toEqual([["reservation-1", "daytona-dying"]]);
  });

  it("re-arms a Daytona sandbox's wall-clock stop once half of it is spent", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    storedSandboxExternalId = "daytona-1";
    const executor = createSandboxExecutor({
      provider: "daytona",
      persistent: true,
    });

    daytonaTimeoutAt = new Date(Date.now() + 20 * 3600_000).toISOString();
    await executor.snapshot({ reservationKey: "reservation-1" });
    expect(daytonaUpdateLifecycleMock).not.toHaveBeenCalled();

    daytonaTimeoutAt = new Date(Date.now() + 3600_000).toISOString();
    await executor.snapshot({ reservationKey: "reservation-1" });
    expect(daytonaUpdateLifecycleMock).toHaveBeenCalledWith({
      timeoutSeconds: 86400,
    });
  });

  it("deletes a Daytona sandbox that never starts", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    daytonaCreateMock.mockImplementationOnce(async () => ({
      id: "daytona-stuck",
      state: "creating",
      ...DAYTONA_SIZE,
      process: { run: daytonaRunMock },
      updateLifecyclePolicy: daytonaUpdateLifecycleMock,
      delete: daytonaDeleteMock,
      wait: async () => {
        throw new Error("never started");
      },
    }));

    await expect(
      createSandboxExecutor({ provider: "daytona" }).run({
        code: "echo ok",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      }),
    ).rejects.toThrow("never started");
    expect(daytonaDeleteMock).toHaveBeenCalledTimes(1);
  });

  it("deletes a Daytona sandbox that create() made and then gave up on", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    daytonaCreateMock.mockImplementationOnce(async () => {
      throw new SandboxTerminalStateError("daytona-failed", "error");
    });

    await expect(
      createSandboxExecutor({ provider: "daytona" }).run({
        code: "echo ok",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      }),
    ).rejects.toThrow("daytona-failed");
    expect(daytonaDeleteMock).toHaveBeenCalledTimes(1);
    expect(daytonaDeleteMock).toHaveBeenCalledWith("daytona-failed");
  });

  it("pulls a Daytona options.image even when it is a bare name", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");

    await createSandboxExecutor({
      provider: "daytona",
      options: { image: "ubuntu" },
    }).run({ code: "echo ok", timeoutSeconds: 30, outputLimitBytes: 4096 });

    const [ref, pulled] = daytonaPullMock.mock.calls[0]!;
    expect(ref).toBe("ubuntu");
    expect(pulled).toMatchObject({
      createTimeoutSeconds: 60,
      timeoutSeconds: 600,
    });
    expect(daytonaCreateMock.mock.calls[0]?.[0]).toBe(pulled.name);
  });

  it("starts an auto-stopped Daytona reservation before capturing it", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    storedSandboxExternalId = "daytona-idle";
    daytonaState = "stopped";

    await createSandboxExecutor({
      provider: "daytona",
      persistent: true,
    }).snapshot({ reservationKey: "reservation-1" });

    expect(daytonaStartMock).toHaveBeenCalledWith({
      queueTimeoutSeconds: 30,
      timeoutSeconds: 60,
    });
    expect(daytonaCaptureImageMock).toHaveBeenCalledTimes(1);
  });

  it.each(["daytona", "vercel"])(
    "a %s copy leaves no token alive that could be in it",
    async (provider) => {
      const {
        createSandboxExecutor,
      } = require("../src/harness/sandbox/index.ts");
      storedSandboxExternalId = "sbx-1";
      fileSystem.disks.set(NS, new Map());
      const executor = createSandboxExecutor({
        ...persistentVercelConfig(),
        provider: provider,
        ...(provider === "vercel" ? {} : { options: {} }),
      });

      await executor.snapshot({ namespace: NS });
      expect(fileSystem.settings.get(NS)?.subBefore?.["sbx-1"]).toBeGreaterThan(
        0,
      );

      spyOn(fileSystemMounts, "endSandboxTokens").mockRejectedValueOnce(
        new Error("away"),
      );
      await expect(executor.snapshot({ namespace: NS })).rejects.toThrow(
        "Nothing was captured",
      );
      expect(
        daytonaImageDeleteMock.mock.calls.length +
          vercelSnapshotDeleteMock.mock.calls.length,
      ).toBe(1);
    },
  );

  it("bounds Daytona create and wake queue timeouts", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const waitOptions: unknown[] = [];

    daytonaCreateMock.mockImplementationOnce(async () => ({
      id: "daytona-booting",
      state: "starting",
      ...DAYTONA_SIZE,
      process: { run: daytonaRunMock },
      updateLifecyclePolicy: daytonaUpdateLifecycleMock,
      delete: daytonaDeleteMock,
      wait: async (options?: unknown) => {
        waitOptions.push(options);
      },
    }));
    await createSandboxExecutor({ provider: "daytona" }).run({
      code: "echo ok",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });
    expect(daytonaCreateMock.mock.calls[0]?.[1]).toMatchObject({
      createTimeoutSeconds: 45,
      waitSeconds: 60,
    });
    expect(waitOptions).toEqual([{ timeoutSeconds: 15 }]);

    await createSandboxExecutor({
      provider: "daytona",
      fallbackProvider: "lambda",
    }).run({
      code: "echo ok",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });
    expect(daytonaCreateMock.mock.calls[1]?.[1]).toMatchObject({
      createTimeoutSeconds: 25,
      waitSeconds: 30,
    });

    storedSandboxExternalId = "daytona-paused";
    daytonaState = "paused";
    await createSandboxExecutor({ provider: "daytona", persistent: true }).run({
      code: "echo ok",
      reservationKey: "reservation-1",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });
    expect(daytonaResumeMock).toHaveBeenCalledWith({
      queueTimeoutSeconds: 30,
      timeoutSeconds: 60,
    });
  });

  it("maps Daytona queue timeouts and queue-backlog refusals on create to SandboxCapacityError and deletes failed creates", async () => {
    const { runSandbox } =
      await import("../src/harness/tools/filesystem-utils.ts");

    daytonaCreateMock.mockImplementationOnce(async () => {
      throw new QueueTimeoutError("daytona-queued-out", "error", {
        rawState: "failed",
        reason: "queue_timed_out",
        operation: "create",
      });
    });
    const fallbackResult = await runSandbox(
      {
        provider: "daytona",
        fallbackProvider: "lambda",
        options: { apiKey: "daytona-key" },
      },
      undefined,
      "echo ok",
    );
    expect(fallbackResult.provider).toBe("lambda");
    expect(daytonaDeleteMock).toHaveBeenCalledWith("daytona-queued-out");

    daytonaCreateMock.mockImplementationOnce(async () => ({
      id: "daytona-wait-queued-out",
      state: "queued",
      ...DAYTONA_SIZE,
      process: { run: daytonaRunMock },
      updateLifecyclePolicy: daytonaUpdateLifecycleMock,
      delete: daytonaDeleteMock,
      wait: async () => {
        throw new SandboxTerminalStateError(
          "daytona-wait-queued-out",
          "error",
          {
            rawState: "failed",
            reason: "queue_timed_out",
          },
        );
      },
    }));
    const waitQueueResult = await runSandbox(
      {
        provider: "daytona",
        fallbackProvider: "lambda",
        options: { apiKey: "daytona-key" },
      },
      undefined,
      "echo ok",
    );
    expect(waitQueueResult.provider).toBe("lambda");

    daytonaDeleteMock.mockClear();
    daytonaCreateMock.mockImplementationOnce(async () => {
      const box = {
        id: "daytona-late-queued",
        state: "queued",
        ...DAYTONA_SIZE,
        process: { run: daytonaRunMock },
        updateLifecyclePolicy: daytonaUpdateLifecycleMock,
        delete: mock(async (_id?: string) => {
          box.state = "destroyed";
          await daytonaDeleteMock(box.id);
        }),
        wait: async () => {
          throw new RequestTimeoutError("wait timed out");
        },
      };

      return box;
    });
    const lateQueuedResult = await runSandbox(
      {
        provider: "daytona",
        fallbackProvider: "lambda",
        options: { apiKey: "daytona-key" },
      },
      undefined,
      "echo ok",
    );
    expect(lateQueuedResult.provider).toBe("lambda");
    expect(daytonaDeleteMock).toHaveBeenCalledWith("daytona-late-queued");

    daytonaCreateMock.mockImplementationOnce(async () => ({
      id: "daytona-slow-boot",
      state: "starting",
      ...DAYTONA_SIZE,
      process: { run: daytonaRunMock },
      updateLifecyclePolicy: daytonaUpdateLifecycleMock,
      delete: daytonaDeleteMock,
      wait: async () => {
        throw new RequestTimeoutError("boot timed out");
      },
    }));
    await expect(
      runSandbox(
        {
          provider: "daytona",
          fallbackProvider: "lambda",
          options: { apiKey: "daytona-key" },
        },
        undefined,
        "echo ok",
      ),
    ).rejects.toBeInstanceOf(RequestTimeoutError);

    daytonaPullMock.mockImplementationOnce(async () => {
      throw new ImageBuildTimeoutError("builder queue timed out", {
        reason: "queue_timed_out",
        imageId: "img_1",
      });
    });
    const pullQueueResult = await runSandbox(
      {
        provider: "daytona",
        fallbackProvider: "lambda",
        options: { apiKey: "daytona-key", image: "ubuntu" },
      },
      undefined,
      "echo ok",
    );
    expect(pullQueueResult.provider).toBe("lambda");

    daytonaCreateMock.mockImplementationOnce(async () => {
      throw new LimitExceededError("queued backlog full", {
        code: "LIMIT_EXCEEDED",
        limit: "max_queued_vms",
      });
    });
    const limitResult = await runSandbox(
      {
        provider: "daytona",
        fallbackProvider: "lambda",
        options: { apiKey: "daytona-key" },
      },
      undefined,
      "echo ok",
    );
    expect(limitResult.provider).toBe("lambda");

    daytonaCreateMock.mockImplementationOnce(async () => {
      throw new LimitExceededError("disk quota reached", {
        code: "LIMIT_EXCEEDED",
        limit: "max_disk",
      });
    });
    await expect(
      runSandbox(
        {
          provider: "daytona",
          fallbackProvider: "lambda",
          options: { apiKey: "daytona-key" },
        },
        undefined,
        "echo ok",
      ),
    ).rejects.toBeInstanceOf(LimitExceededError);

    daytonaCreateMock.mockImplementationOnce(async () => {
      throw new ServiceUnavailableError("unavailable", {
        code: "SERVICE_UNAVAILABLE",
      });
    });
    const unavailableResult = await runSandbox(
      {
        provider: "daytona",
        fallbackProvider: "lambda",
        options: { apiKey: "daytona-key" },
      },
      undefined,
      "echo ok",
    );
    expect(unavailableResult.provider).toBe("lambda");
  });

  it("keeps the Daytona reservation intact when start or resume hits a queue timeout", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    storedSandboxExternalId = "daytona-stopped";
    daytonaState = "stopped";
    daytonaStartMock.mockImplementationOnce(async () => {
      throw new QueueTimeoutError("daytona-stopped", "stopped", {
        operation: "start",
      });
    });

    await expect(
      createSandboxExecutor({ provider: "daytona", persistent: true }).run({
        code: "echo ok",
        reservationKey: "reservation-1",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      }),
    ).rejects.toBeInstanceOf(QueueTimeoutError);
    expect(deleteSandboxInstanceMock).not.toHaveBeenCalled();

    daytonaState = "paused";
    daytonaResumeMock.mockImplementationOnce(async () => {
      throw new QueueTimeoutError("daytona-stopped", "paused", {
        operation: "resume",
      });
    });

    await expect(
      createSandboxExecutor({ provider: "daytona", persistent: true }).run({
        code: "echo ok",
        reservationKey: "reservation-1",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      }),
    ).rejects.toBeInstanceOf(QueueTimeoutError);
    expect(deleteSandboxInstanceMock).not.toHaveBeenCalled();
  });

  it("lists exactly the providers whose executor can capture a snapshot", async () => {
    const { providerExecutor } = require("../src/harness/sandbox/index.ts");
    const { SANDBOX_PROVIDERS, SNAPSHOT_SANDBOX_PROVIDERS } =
      await import("@broods/convex/model/sandboxProviders");
    const capturing = SANDBOX_PROVIDERS.filter(
      (provider) =>
        typeof providerExecutor({
          provider: provider,
          // The workdir executor refuses to construct without an endpoint.
          options: { workdirUrl: "https://workdir.example.com", apiKey: "k" },
        }).snapshot === "function",
    );

    expect(capturing).toEqual(
      SANDBOX_PROVIDERS.filter((provider) =>
        SNAPSHOT_SANDBOX_PROVIDERS.has(provider),
      ),
    );
  });

  it("refuses a Vercel capture that did not come back created", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    storedSandboxExternalId = "vercel-1";
    vercelSnapshotMock.mockImplementationOnce(async () => ({
      snapshotId: "snap_failed",
      status: "failed",
      delete: vercelSnapshotDeleteMock,
    }));

    await expect(
      createSandboxExecutor({
        provider: "vercel",
        persistent: true,
        options: { token: "tok", teamId: "team_1", projectId: "prj_1" },
      }).snapshot({ reservationKey: "reservation-1" }),
    ).rejects.toThrow("Vercel snapshot snap_failed ended failed");
  });

  it("refuses a snapshot when nothing is reserved", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    await expect(
      createSandboxExecutor({ provider: "e2b", persistent: true }).snapshot({
        reservationKey: "missing",
      }),
    ).rejects.toThrow("no reserved e2b sandbox to snapshot");
  });

  it("runs Vercel lifecycle hooks explicitly for persistent sandboxes", async () => {
    const { VercelSandboxExecutor } =
      await import("../src/harness/sandbox/vercel-executor.ts");
    const executor = new VercelSandboxExecutor({
      provider: "vercel",
      persistent: true,
      network: { mode: "allow-all" },
      onCreate: ["echo create > hook.txt"],
      onResume: ["echo resume >> hook.txt"],
      options: { token: "tok", teamId: "team_1", projectId: "prj_1" },
    });

    await executor.run({
      code: "cat hook.txt",
      namespace: NS,
      workspaceRoot: "/mnt/workspaces",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });
    expect(vercelCreateMock).toHaveBeenCalled();
    expect(vercelCommandIncludes("echo create > hook.txt")).toBe(true);

    vercelRunCommandMock.mockClear();
    await executor.run({
      code: "cat hook.txt",
      namespace: NS,
      workspaceRoot: "/mnt/workspaces",
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
    });
    expect(vercelGetMock).toHaveBeenCalled();
    expect(vercelCommandIncludes("echo resume >> hook.txt")).toBe(true);
  });

  // The sweeper takes the row before deleting the machine; only a name the key cannot derive
  // keeps a run acquiring in that window off the machine being torn down.
  it("names each reserved sandbox with a generation the reservation key cannot derive", async () => {
    const { VercelSandboxExecutor } =
      await import("../src/harness/sandbox/vercel-executor.ts");
    const { sandboxNamePrefix } =
      await import("../src/harness/sandbox/utils.ts");
    const executor = new VercelSandboxExecutor(persistentVercelConfig());

    await executor.run(persistentVercelRun());
    const first = String(vercelCreateMock.mock.calls.at(-1)?.[0]?.name);

    storedSandboxExternalId = null;
    await executor.run(persistentVercelRun());
    const second = String(vercelCreateMock.mock.calls.at(-1)?.[0]?.name);

    expect(first).toStartWith(`${sandboxNamePrefix(NS)}-`);
    expect(first).not.toBe(sandboxNamePrefix(NS));
    expect(second).not.toBe(first);
  });

  it("drops its own sandbox and takes the winner's when the claim is refused", async () => {
    const { VercelSandboxExecutor } =
      await import("../src/harness/sandbox/vercel-executor.ts");
    const executor = new VercelSandboxExecutor(persistentVercelConfig());
    claimSandboxInstanceMock.mockImplementationOnce(async () => {
      storedSandboxExternalId = "fp-p-winner";

      return false;
    });

    await executor.run(persistentVercelRun());

    const created = String(vercelCreateMock.mock.calls.at(-1)?.[0]?.name);
    expect(created).not.toBe("fp-p-winner");
    expect(vercelDeleteMock).toHaveBeenCalledTimes(1);
    expect(vercelGetMock.mock.calls.at(-1)?.[0]?.name).toBe("fp-p-winner");
  });

  it("drops its own sandbox and fails when the refused claim's winner is gone", async () => {
    const { VercelSandboxExecutor } =
      await import("../src/harness/sandbox/vercel-executor.ts");
    const executor = new VercelSandboxExecutor(persistentVercelConfig());
    claimSandboxInstanceMock.mockImplementationOnce(async () => false);

    await expect(executor.run(persistentVercelRun())).rejects.toThrow(
      "lost create race",
    );

    expect(vercelDeleteMock).toHaveBeenCalledTimes(1);
    expect(upsertSandboxInstanceMock).not.toHaveBeenCalled();
  });

  // Vercel's session timeout is a hard stop, so a busy sandbox would be cut mid-command.
  it("extends the session to one idle window past each call", async () => {
    const { VercelSandboxExecutor } =
      await import("../src/harness/sandbox/vercel-executor.ts");
    const executor = new VercelSandboxExecutor(persistentVercelConfig());
    const startedAt = Date.now();
    vercelSession = {
      createdAt: new Date(startedAt),
      expiresAt: new Date(startedAt + 60_000),
    };

    await executor.run(persistentVercelRun());

    // 900 s idle + the 30 s call - the 60 s left + 60 s slack, plus the run's own time.
    const extension = Number(vercelExtendTimeoutMock.mock.calls[0]?.[0]);
    expect(extension).toBeGreaterThanOrEqual(930_000);
    expect(extension).toBeLessThanOrEqual(930_000 + Date.now() - startedAt);
  });

  // onResume runs on every call, so a slow hook could outlast a session about to expire.
  it("extends the session before the lifecycle hooks run", async () => {
    const { VercelSandboxExecutor } =
      await import("../src/harness/sandbox/vercel-executor.ts");
    const executor = new VercelSandboxExecutor({
      ...persistentVercelConfig(),
      onResume: ["sleep 1"],
    });
    const startedAt = Date.now();
    vercelSession = {
      createdAt: new Date(startedAt),
      expiresAt: new Date(startedAt + 60_000),
    };

    await executor.run(persistentVercelRun());

    const hookCall = vercelRunCommandMock.mock.calls.findIndex(
      ([params]): boolean => JSON.stringify(params).includes("sleep 1"),
    );
    expect(hookCall).toBeGreaterThanOrEqual(0);
    expect(vercelExtendTimeoutMock.mock.invocationCallOrder[0]).toBeLessThan(
      vercelRunCommandMock.mock.invocationCallOrder[hookCall]!,
    );
  });

  it("leaves a session alone when it outlasts the idle window", async () => {
    const { VercelSandboxExecutor } =
      await import("../src/harness/sandbox/vercel-executor.ts");
    const executor = new VercelSandboxExecutor(persistentVercelConfig());
    vercelSession = {
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 3_600_000),
    };

    await executor.run(persistentVercelRun());

    expect(vercelExtendTimeoutMock).not.toHaveBeenCalled();
  });

  it("still runs when Vercel refuses an extension past the plan cap", async () => {
    const { VercelSandboxExecutor } =
      await import("../src/harness/sandbox/vercel-executor.ts");
    const executor = new VercelSandboxExecutor(persistentVercelConfig());
    vercelSession = { createdAt: new Date(), expiresAt: new Date() };
    vercelExtendTimeoutMock.mockImplementationOnce(async () => {
      throw new Error("Status code 400 is not ok");
    });

    const result = await executor.run(persistentVercelRun());

    expect(result.ok).toBe(true);
  });

  it("retires a reserved sandbox past maxLifetimeSeconds and boots a fresh one", async () => {
    const { VercelSandboxExecutor } =
      await import("../src/harness/sandbox/vercel-executor.ts");
    const executor = new VercelSandboxExecutor({
      ...persistentVercelConfig(),
      lifecycle: { maxLifetimeSeconds: 3600 },
    });
    storedSandboxExternalId = "fp-p-old-abc123";
    vercelSession = {
      createdAt: new Date(Date.now() - 7_200_000),
      status: "running",
    };
    const order: string[] = [];
    vercelRunCommandMock.mockImplementationOnce(async (params) => {
      order.push(
        JSON.stringify(params).includes("session down") ? "drain" : "?",
      );

      return { exitCode: 0, stdout: async () => "", stderr: async () => "" };
    });
    vercelDeleteMock.mockImplementationOnce(async () => {
      order.push("delete");
    });
    revokeSpy.mockImplementationOnce(async (_namespace, sub) => {
      order.push(`revoke ${sub}`);
    });

    await executor.run(persistentVercelRun());

    expect(order).toEqual(["drain", "delete", "revoke fp-p-old-abc123"]);
    expect(vercelDeleteMock).toHaveBeenCalledTimes(1);
    expect(vercelCreateMock).toHaveBeenCalledTimes(1);
    expect(String(vercelCreateMock.mock.calls[0]?.[0]?.name)).not.toBe(
      "fp-p-old-abc123",
    );
  });

  it("attaches a Vercel sandbox to its Secure Compute network", async () => {
    const { VercelSandboxExecutor } =
      await import("../src/harness/sandbox/vercel-executor.ts");
    const executor = new VercelSandboxExecutor({
      ...persistentVercelConfig(),
      options: {
        token: "tok",
        teamId: "team_1",
        projectId: "prj_1",
        networkId: "net_1",
      },
    });

    await executor.run(persistentVercelRun());

    expect(vercelCreateMock.mock.calls[0]?.[0]).toMatchObject({
      networkId: "net_1",
    });
  });

  it("moves a reserved Vercel sandbox to a changed network", async () => {
    const { VercelSandboxExecutor } =
      await import("../src/harness/sandbox/vercel-executor.ts");
    storedSandboxExternalId = "fp-p-stored-abc123";
    vercelSession = { createdAt: new Date(), networkId: "net_old" };

    await new VercelSandboxExecutor({
      ...persistentVercelConfig(),
      options: {
        token: "tok",
        teamId: "team_1",
        projectId: "prj_1",
        networkId: "net_new",
      },
    }).run(persistentVercelRun());
    await new VercelSandboxExecutor(persistentVercelConfig()).run(
      persistentVercelRun(),
    );

    expect(vercelUpdateMock.mock.calls.map((call) => call[0])).toEqual([
      { networkId: "net_new" },
      { networkId: null },
    ]);
  });

  it("releases a reserved sandbox without a workspace without resuming it", async () => {
    const { VercelSandboxExecutor } =
      await import("../src/harness/sandbox/vercel-executor.ts");
    const executor = new VercelSandboxExecutor(persistentVercelConfig());
    storedMounts = {};
    storedSandboxExternalId = "fp-p-stored-abc123";

    await executor.release({ namespace: NS });

    expect(vercelGetMock.mock.calls.at(-1)?.[0]).toMatchObject({
      name: "fp-p-stored-abc123",
      resume: false,
    });
    expect(vercelDeleteMock).toHaveBeenCalledTimes(1);
  });
});

describe("background job scripts", () => {
  it("builds a detached launch script with markers, a job cap, and parses status output", async () => {
    const { launchScript, statusScript, parseJobStatus } =
      await import("../src/harness/sandbox/jobs.ts");
    const launch = launchScript(
      "/home/node/.jobs",
      "job_x",
      "/mnt/workspaces/ns",
      "echo hi",
      { maxConcurrentJobs: 10 },
    );
    expect(launch).toContain("/proc/sys/kernel/random/boot_id");
    expect(launch).toContain("'/home/node/.jobs/job_x.running'");
    expect(launch).toContain("background job limit reached (10 concurrent)");
    expect(launch).toContain("setsid bash -c");
    expect(launch).not.toContain("x-job-token");
    expect(statusScript("/home/node/.jobs", "job_x")).toContain("job_x.exit");
    expect(parseJobStatus("job_x", "done 0")).toEqual({
      jobId: "job_x",
      state: "completed",
      exitCode: 0,
    });
    expect(parseJobStatus("job_x", "done 137")).toEqual({
      jobId: "job_x",
      state: "failed",
      exitCode: 137,
    });
    expect(parseJobStatus("job_x", "running")).toEqual({
      jobId: "job_x",
      state: "running",
    });
    expect(parseJobStatus("job_x", "unknown")).toEqual({
      jobId: "job_x",
      state: "unknown",
    });
  });

  it("bakes a token-gated completion callback into the launch wrapper, token in env only", async () => {
    const { callbackEnv, launchScript } =
      await import("../src/harness/sandbox/jobs.ts");
    const launch = launchScript(
      "/home/node/.jobs",
      "job_y",
      "/mnt/workspaces/ns",
      "echo hi",
      {
        maxConcurrentJobs: 10,
        callback: {
          url: "https://fn.example/v1/sandbox-jobs/async_tool_1/complete",
          token: "tok-123",
        },
      },
    );
    // The wrapper is base64-encoded so user code passes the shell untouched.
    const encoded = launch.match(/printf %s '([A-Za-z0-9+/=]+)'/)?.[1];
    expect(encoded).toBeTruthy();
    const wrapper = Buffer.from(encoded!, "base64").toString("utf8");
    expect(wrapper).toContain("x-job-token");
    expect(wrapper).toContain(
      "https://fn.example/v1/sandbox-jobs/async_tool_1/complete",
    );
    expect(launch).not.toContain("tok-123");
    expect(wrapper).not.toContain("tok-123");
    expect(wrapper).toContain('os.environ["__CB_TOKEN"]');
    expect(
      callbackEnv({ url: "https://fn.example/c", token: "tok-123" }),
    ).toEqual({ __CB_TOKEN: "tok-123" });
    expect(callbackEnv(undefined)).toEqual({});
  });

  it("keeps the callback token out of the job's own env and still reports with it", async () => {
    const { launchScript } = await import("../src/harness/sandbox/jobs.ts");
    const dir = await mkdtemp(join(tmpdir(), "job-env-"));
    try {
      await writeFile(
        join(dir, "python3"),
        `#!/bin/sh\nprintf %s "$__CB_TOKEN" > ${dir}/part && mv ${dir}/part ${dir}/sent\n`,
        { mode: 0o755 },
      );
      const launch = launchScript(dir, "job_z", dir, "env", {
        maxConcurrentJobs: 10,
        callback: { url: "https://fn.example/c", token: "tok-123" },
      });
      Bun.spawnSync(["bash", "-c", launch], {
        env: { PATH: `${dir}:${process.env.PATH}`, __CB_TOKEN: "tok-123" },
      });
      const sent = join(dir, "sent");
      for (let i = 0; i < 100 && !existsSync(sent); i += 1) {
        await Bun.sleep(50);
      }

      expect(await Bun.file(sent).text()).toBe("tok-123");
      const log = await Bun.file(join(dir, "job_z.log")).text();
      expect(log).toContain("PATH=");
      expect(log).not.toContain("tok-123");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("launches a MicroVM background job with the callback token in the exec env, not the script", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    const executor = createSandboxExecutor({
      provider: "lambda",
      persistent: true,
      envVars: { FOO: "bar" },
    });

    await executor.runBackground({
      code: "sleep 1",
      namespace: NS,
      timeoutSeconds: 30,
      outputLimitBytes: 4096,
      jobId: "job_cb",
      callback: { url: "https://fn.example/c", token: "tok-real" },
    });

    const calls = microvmFetchMock.mock.calls;
    const launch = JSON.parse(
      (calls[calls.length - 1]![1] as { body: string }).body,
    );
    expect(launch.code).not.toContain("tok-real");
    expect(launch.env).toMatchObject({ FOO: "bar", __CB_TOKEN: "tok-real" });
  });

  it("reports a job killed by sandbox recreation as failed, not running forever", async () => {
    const { statusScript } = await import("../src/harness/sandbox/jobs.ts");
    const status = statusScript("/home/node/.jobs", "job_x");
    expect(status).toContain("boot_id");
    expect(status).toContain("done 137");
    expect(status).toContain("kill -0");
  });

  it.each([
    ["calls exit", "exit 3", "done 3"],
    ["signals itself", "kill -9 $$; sleep 9", "done 137"],
    ["was killed and never reaped", "kill -9 $PPID", "done 137"],
  ])("reports a job that %s as ended", async (_name, code, status) => {
    const { launchScript, liveJobCountScript, statusScript } =
      await import("../src/harness/sandbox/jobs.ts");
    const dir = await mkdtemp(join(tmpdir(), "job-exit-"));
    try {
      const launch = launchScript(dir, "job_x", dir, code, {
        maxConcurrentJobs: 10,
      });
      // `exec sleep` keeps the job's parent alive without ever reaping it.
      const parent = Bun.spawn([
        "bash",
        "-c",
        `${launch.replace("setsid bash", "bash")}\nexec sleep 20`,
      ]);
      await Bun.sleep(1_000);
      const check = (script: string): Promise<string> =>
        Bun.$`bash -c ${script}`.text();

      expect((await check(statusScript(dir, "job_x"))).trim()).toBe(status);
      expect((await check(liveJobCountScript(dir))).trim()).toBe("0");
      parent.kill();
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it("reports the exit code of a job checked while it is ending", async (): Promise<void> => {
    const { parseJobStatus, statusScript } =
      await import("../src/harness/sandbox/jobs.ts");
    const dir = await mkdtemp(join(tmpdir(), "job-status-"));
    try {
      const file = (ext: string): string => join(dir, `job_x.${ext}`);
      const check = async (setup: string): Promise<unknown> =>
        parseJobStatus(
          "job_x",
          await Bun.$`bash -c ${`${setup}\n${statusScript(dir, "job_x")}`}`.text(),
        );
      await writeFile(file("running"), "");
      await writeFile(file("exit"), "");
      await writeFile(file("pid"), `${process.pid}`);
      const running = { jobId: "job_x", state: "running" };

      expect(await check("")).toEqual(running);

      // An empty pid file gets a moment to fill; one that stays empty is a dead job.
      await rm(file("exit"));
      await writeFile(file("pid"), "");
      const fills = `sleep() { echo ${process.pid} > ${file("pid")}; }`;
      expect(await check(fills)).toEqual(running);
      await writeFile(file("pid"), "");
      expect(await check("sleep() { :; }")).toEqual({
        jobId: "job_x",
        state: "failed",
        exitCode: 137,
      });

      // The job writes its code and is gone by the time the check looks for its process.
      await writeFile(file("pid"), "1");
      const ends = `kill() { echo 0 > ${file("exit")}; rm ${file("running")}; return 1; }`;
      expect(await check(ends)).toEqual({
        jobId: "job_x",
        state: "completed",
        exitCode: 0,
      });
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});

describe("lifecycle script", () => {
  it("runs onCreate once on every machine, also when a mounted workspace is shared", async (): Promise<void> => {
    const { lifecycleScript } = await import("../src/harness/sandbox/jobs.ts");
    const root = await mkdtemp(join(tmpdir(), "lifecycle-"));
    try {
      const shared = join(root, "mounts", "fs-shared");
      const local = join(root, "mounts", "local");
      await writeFile(
        join(root, "mountpoint"),
        `#!/bin/sh\n[ "$1" = '${shared}' ]\n`,
        { mode: 0o755 },
      );
      const setUp = async (machine: string, workDir: string): Promise<void> => {
        const made = join(root, `${machine}-made`);
        const script = lifecycleScript(workDir, [`echo made >> ${made}`], [])!;
        // Each machine has a /var/tmp of its own.
        const own = script.replaceAll("/var/tmp", join(root, machine));
        const env = { ...process.env, PATH: `${root}:${process.env.PATH}` };
        await Bun.$`bash -c ${own}`.env(env).quiet();
      };

      await setUp("one", shared);
      await setUp("one", shared);
      await setUp("two", shared);
      await setUp("three", local);
      await setUp("three", local);

      for (const machine of ["one", "two", "three"])
        expect(await Bun.file(join(root, `${machine}-made`)).text()).toBe(
          "made\n",
        );
      expect(await readdir(shared)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("isSandboxGoneError", () => {
  it("takes only what a provider's API says for gone", async () => {
    const { isSandboxGoneError } =
      await import("../src/harness/sandbox/utils.ts");
    const named = (name: string): Error =>
      Object.assign(new Error("away"), { name: name });
    const vercel = Object.assign(new Error("Status code 404 is not ok"), {
      response: { status: 404 },
    });

    expect(isSandboxGoneError({ statusCode: 404 })).toBe(true);
    expect(isSandboxGoneError({ status: 410 })).toBe(true);
    expect(isSandboxGoneError(vercel)).toBe(true);
    expect(isSandboxGoneError(named("SandboxNotFoundError"))).toBe(true);
    expect(isSandboxGoneError(named("ResourceNotFoundException"))).toBe(true);
  });

  it.each([
    "exec: file-system: not found",
    "ls: cannot access '/x': No such file or directory",
    "Status code 401 is not ok: The network was not found",
    "MicroVM /workspace/end failed (404): not found",
    "sandbox already deleted",
    "getaddrinfo ENOTFOUND not-found.test",
  ])("does not read a text as gone: %s", async (text) => {
    const { isSandboxGoneError } =
      await import("../src/harness/sandbox/utils.ts");

    expect(isSandboxGoneError(new Error(text))).toBe(false);
    expect(isSandboxGoneError(text)).toBe(false);
  });

  it("treats auth / transient errors as non-terminal (keep the row, try next config)", async () => {
    const { isSandboxGoneError } =
      await import("../src/harness/sandbox/utils.ts");
    expect(isSandboxGoneError({ statusCode: 401 })).toBe(false);
    expect(isSandboxGoneError({ statusCode: 403 })).toBe(false);
    expect(isSandboxGoneError(new Error("connection reset"))).toBe(false);
    for (const lookup of [
      "getaddrinfo ENOTFOUND api.e2b.app",
      "getaddrinfo ENOTFOUND notfound.internal",
    ]) {
      expect(isSandboxGoneError(new TypeError(lookup))).toBe(false);
      expect(isSandboxGoneError(lookup)).toBe(false);
    }
    expect(isSandboxGoneError(undefined)).toBe(false);
  });
});

describe("MicroVM capacity refusal", () => {
  it("types a quota or throttle refusal of the create as SandboxCapacityError", async () => {
    const { SandboxCapacityError } =
      await import("../src/harness/sandbox/utils.ts");
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    microvmSendMock.mockImplementationOnce(async () => {
      throw Object.assign(new Error("maximum allocated memory limit"), {
        name: "ServiceQuotaExceededException",
      });
    });

    await expect(
      createSandboxExecutor({ provider: "lambda" }).run({
        code: "echo ok",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      }),
    ).rejects.toBeInstanceOf(SandboxCapacityError);
  });

  it("passes every other refusal through untyped", async () => {
    const { SandboxCapacityError } =
      await import("../src/harness/sandbox/utils.ts");
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    microvmSendMock.mockImplementationOnce(async () => {
      throw Object.assign(new Error("denied"), {
        name: "AccessDeniedException",
      });
    });

    await expect(
      createSandboxExecutor({ provider: "lambda" }).run({
        code: "echo ok",
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      }),
    ).rejects.not.toBeInstanceOf(SandboxCapacityError);
  });

  it("moves a capacity-refused run to the fallback on that provider's own defaults", async () => {
    const { runSandbox } =
      await import("../src/harness/tools/filesystem-utils.ts");
    daytonaCreateMock.mockImplementationOnce(async () => {
      throw new OverloadedError("overloaded", { code: "OVERLOADED" });
    });

    const result = await runSandbox(
      {
        provider: "daytona",
        fallbackProvider: "lambda",
        snapshot: "daytona-snapshot",
        options: {
          apiKey: "daytona-key",
          imageIdentifier: "arn:aws:lambda:us-east-1:1:microvm-image:alias",
        },
      },
      undefined,
      "echo ok",
    );

    expect(result.provider).toBe("lambda");
    // A Daytona snapshot name is no image ARN, so the MicroVM boots the harness default.
    expect(microvmRunInput().imageIdentifier).toBe(
      process.env.MICROVM_IMAGE_IDENTIFIER,
    );
  });

  it("meters a capacity fallback on the platform with the specs it creates", async () => {
    const { runSandbox } =
      await import("../src/harness/tools/filesystem-utils.ts");
    daytonaCreateMock.mockImplementationOnce(async () => {
      throw new OverloadedError("overloaded", { code: "OVERLOADED" });
    });

    await runSandbox(
      {
        provider: "daytona",
        fallbackProvider: "lambda",
        size: "large",
        options: { apiKey: "daytona-key", cpu: 1 },
        controlPlane: {
          accountId: "acct_1",
          name: "own-daytona",
          specs: { vcpu: 1, memoryMb: 8192, storageGb: 32 },
          ownCredentials: true,
        },
      },
      undefined,
      "echo ok",
    );

    const [controlPlane, provider] =
      upsertSandboxInstanceMock.mock.calls[0] ?? [];
    expect(provider).toBe("lambda");
    expect(controlPlane).toMatchObject({
      accountId: "acct_1",
      ownCredentials: undefined,
      // A lambda MicroVM is one fixed size, whatever the primary config asked for.
      specs: { vcpu: 4, memoryMb: 8192, storageGb: 8 },
    });
  });

  it("holds the fallback to the budget when the primary ran on the account's own key", async () => {
    const { runSandbox } =
      await import("../src/harness/tools/filesystem-utils.ts");
    const { BudgetExhaustedError, resetPlanLimitsForTests } =
      await import("../src/harness/plan-limits.ts");
    const { resetStorageForTests, setStorageForTests } =
      await import("../src/shared/storage.ts");
    resetPlanLimitsForTests();
    setStorageForTests({
      budgets: {
        get: async () => ({
          enforced: true,
          extraUsage: "off",
          plan: "free",
          month: "2026-09",
          usedPercent: 100,
          shares: {
            sandboxHours: 0,
            hostedMcpHours: 0,
            storageGb: 0,
            egressGb: 0,
          },
          runsPerMinute: 600,
          warned: true,
        }),
      },
    } as never);
    daytonaCreateMock.mockImplementationOnce(async () => {
      throw new OverloadedError("overloaded", { code: "OVERLOADED" });
    });

    try {
      // Own Daytona key skips the budget; the MicroVM fallback runs on the platform's AWS.
      await expect(
        runSandbox(
          {
            provider: "daytona",
            fallbackProvider: "lambda",
            options: { apiKey: "daytona-key" },
            controlPlane: {
              accountId: "acct_1",
              name: "own-daytona",
              specs: { vcpu: 1, memoryMb: 2048, storageGb: 8 },
              ownCredentials: true,
            },
          },
          undefined,
          "echo ok",
        ),
      ).rejects.toBeInstanceOf(BudgetExhaustedError);
    } finally {
      resetStorageForTests();
      resetPlanLimitsForTests();
    }
  });
});

it("keeps a Vercel sandbox whose configured network is what is not found", async () => {
  storedSandboxExternalId = "vercel-1";
  const { createSandboxExecutor } = require("../src/harness/sandbox/index.ts");
  vercelUpdateMock.mockImplementationOnce(async () => {
    throw Object.assign(new Error("Status code 404 is not ok: no such net"), {
      response: { status: 404 },
    });
  });
  const config = persistentVercelConfig();

  await expect(
    createSandboxExecutor({
      ...config,
      options: { ...config.options, networkId: "net_gone" },
    }).run(persistentVercelRun()),
  ).rejects.toThrow("no such net");
  expect(vercelDeleteMock).not.toHaveBeenCalled();
  expect(vercelCreateMock).not.toHaveBeenCalled();
});

describe("classifyVercelError", () => {
  it("turns 401/403 auth failures into an actionable VERCEL_TOKEN message", async () => {
    const { classifyVercelError } =
      await import("../src/harness/sandbox/vercel-executor.ts");
    // The SDK's documented bare-string form.
    expect(
      classifyVercelError(new Error("Status code 403 is not ok")).message,
    ).toContain("HTTP 403");
    expect(
      classifyVercelError(new Error("Status code 403 is not ok")).message,
    ).toContain("VERCEL_TOKEN");
    expect(classifyVercelError({ statusCode: 401 }).message).toContain(
      "HTTP 401",
    );
  });

  it("keeps the reason Vercel gives beside what to check", async () => {
    const { classifyVercelError } =
      await import("../src/harness/sandbox/vercel-executor.ts");
    const network = classifyVercelError(
      new Error(
        "Status code 401 is not ok: The network was not found or is not accessible to this team. Secure Compute requires an Enterprise plan with a configured network.",
      ),
    );
    // A bad token answers with a bare reason, so the hint stays either way.
    const token = classifyVercelError(
      new Error("Status code 403 is not ok: Not authorized"),
    );

    expect(network.message).toContain(
      "(HTTP 401): The network was not found or is not accessible to this team.",
    );
    expect(token.message).toContain("(HTTP 403): Not authorized");
    expect(token.message).toContain("Verify VERCEL_TOKEN");
  });

  it("passes through unrelated errors without misclassifying stray 401/403 numbers", async () => {
    const { classifyVercelError } =
      await import("../src/harness/sandbox/vercel-executor.ts");
    const stray = classifyVercelError(
      new Error("operation failed after 403 attempts"),
    );
    expect(stray.message).toBe("operation failed after 403 attempts");
    expect(stray.message).not.toContain("VERCEL_TOKEN");
    expect(classifyVercelError(new Error("connection reset")).message).toBe(
      "connection reset",
    );
  });
});

describe("persistent acquire teardown", () => {
  // A refused claim must tear down the new sandbox, or it lives on with no row to reach it.
  const cases = [
    {
      provider: "e2b",
      destroy: e2bKillMock,
      snapshot: "mounted-template",
      options: { workspaceRoot: "/workspace" },
    },
    {
      provider: "daytona",
      destroy: daytonaDeleteMock,
      options: { workspaceRoot: "/mnt/workspaces" },
    },
    {
      provider: "vercel",
      destroy: vercelDeleteMock,
      options: { token: "tok", teamId: "team_1", projectId: "prj_1" },
    },
  ];

  it.each(cases)(
    "destroys the $provider sandbox it just created when the claim fails",
    async ({ provider, destroy, options }) => {
      claimSandboxInstanceMock.mockImplementationOnce(
        async (_provider, _key, externalId): Promise<boolean> => {
          storedSandboxExternalId = externalId;
          throw new Error("claim response lost");
        },
      );
      const {
        createSandboxExecutor,
      } = require("../src/harness/sandbox/index.ts");
      const executor = createSandboxExecutor({
        provider: provider,
        persistent: true,
        options: options,
      });

      await expect(
        executor.run({
          code: "echo ok",
          namespace: NS,
          timeoutSeconds: 30,
          outputLimitBytes: 4096,
        }),
      ).rejects.toThrow("claim response lost");

      expect(destroy).toHaveBeenCalled();
      expect(deleteSandboxInstanceMock.mock.calls[0]?.[0]).toBe(provider);
    },
  );
});

describe("a workspace's sandbox that ended, used by its key alone", () => {
  const gone = Object.assign(new Error("no such sandbox"), { statusCode: 404 });
  const cases = [
    {
      provider: "lambda",
      end: (): void => {
        microvmGetResponses = [{ state: "TERMINATED" }];
      },
      created: (): number =>
        microvmSendMock.mock.calls.filter(
          (call) => call[0]._type === "RunMicrovm",
        ).length,
      options: {},
    },
    {
      provider: "daytona",
      end: (): void => {
        daytonaGetError = gone;
      },
      created: (): number => daytonaCreateMock.mock.calls.length,
      options: { workspaceRoot: "/mnt/workspaces" },
    },
    {
      provider: "vercel",
      end: (): void => {
        vercelGetMock.mockImplementationOnce(async () => {
          throw gone;
        });
      },
      created: (): number => vercelCreateMock.mock.calls.length,
      options: { token: "tok", teamId: "team_1", projectId: "prj_1" },
    },
  ];
  const byKey = (): SandboxRunRequest => ({
    code: "echo kept > a.txt",
    reservationKey: `${NS}@sb_1`,
    timeoutSeconds: 30,
    outputLimitBytes: 4096,
  });

  it.each(cases)(
    "$provider makes no sandbox without the workspace",
    async ({ provider, end, created, options }) => {
      const {
        createSandboxExecutor,
      } = require("../src/harness/sandbox/index.ts");
      const sandbox: SandboxExecutor = createSandboxExecutor({
        provider: provider,
        persistent: true,
        options: options,
      });
      storedSandboxExternalId = "sbx-ended";
      end();

      await expect(sandbox.run(byKey())).rejects.toThrow("agent's next use");
      // Kept, so the sweep that ends expired reservations still finds it.
      expect(deleteSandboxInstanceMock).not.toHaveBeenCalled();
      storedSandboxExternalId = null;
      await expect(sandbox.run(byKey())).rejects.toThrow("agent's next use");
      expect(created()).toBe(0);
    },
  );

  it.each(cases.filter(({ provider }) => provider !== "lambda"))(
    "$provider starts a shared machine of no workspace, and starts it again once it ended",
    async ({ provider, end, created, options }) => {
      const {
        createSandboxExecutor,
      } = require("../src/harness/sandbox/index.ts");
      const { sharedHarnessKey } =
        await import("./helpers/reservation-keys.ts");
      const sandbox = createSandboxExecutor({
        provider: provider,
        persistent: true,
        options: options,
      });
      const request = {
        code: "echo hi",
        reservationKey: sharedHarnessKey("lambda"),
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      };

      await sandbox.run(request);
      end();
      await sandbox.run(request);
      expect(created()).toBe(2);
    },
  );

  it("lambda starts a harness machine, and starts it again once it ended", async () => {
    const { sharedHarnessKey } = await import("./helpers/reservation-keys.ts");
    const { MicrovmSandboxExecutor } =
      await import("../src/harness/sandbox/microvm-executor.ts");
    const executor = new MicrovmSandboxExecutor({
      provider: "lambda",
      persistent: true,
    });
    const reservation = { reservationKey: sharedHarnessKey("lambda") };

    expect(await executor.acquireHarnessReservation(reservation)).toMatchObject(
      { isFirstCreate: true },
    );
    microvmGetResponses = [{ state: "TERMINATED" }];
    expect(await executor.acquireHarnessReservation(reservation)).toMatchObject(
      { isFirstCreate: true },
    );
  });

  it("refuses the key of every workspace folder, and only those", async () => {
    const { sharedHarnessKey, workspaceKeys } =
      await import("./helpers/reservation-keys.ts");
    const { assertNamesWorkspace } =
      await import("../src/harness/sandbox/utils.ts");
    const { agentSandboxReservationKey } =
      await import("../src/shared/workspaces.ts");

    for (const key of workspaceKeys()) {
      expect(() => assertNamesWorkspace({ reservationKey: key }, key)).toThrow(
        "agent's next use",
      );
    }
    for (const key of [
      agentSandboxReservationKey("acct_1", "agent_1", "sb_1"),
      sharedHarnessKey("lambda"),
      sharedHarnessKey("sandbox"),
    ]) {
      assertNamesWorkspace({ reservationKey: key }, key);
    }
  });
  it("vercel refuses one past its lifetime and leaves it to the agent to retire", async () => {
    const { VercelSandboxExecutor } =
      await import("../src/harness/sandbox/vercel-executor.ts");
    storedSandboxExternalId = "vercel-old";
    vercelSession = { createdAt: new Date(Date.now() - 3600_000) };

    await expect(
      new VercelSandboxExecutor({
        ...persistentVercelConfig(),
        lifecycle: { maxLifetimeSeconds: 900 },
      }).run(byKey()),
    ).rejects.toThrow("agent's next use");
    expect(vercelDeleteMock).not.toHaveBeenCalled();
    expect(vercelCreateMock).not.toHaveBeenCalled();
  });
});

// The scripts run for real, on keys made as production makes them: both kinds look alike.
describe("a persistent sandbox's scripts", () => {
  let host: ScriptHost;
  const keys = {
    agent: agentSandboxReservationKey("acct_1", "ag_1", "sb_1"),
    pinned: pinnedSandboxReservationKey("acct_1", "sb_1", "team"),
    apply: normalizeFilesystemNamespace("apply:acct_1:st_1:lock"),
  };
  const executor = (provider: string): SandboxExecutor => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");

    return createSandboxExecutor({
      ...persistentVercelConfig(),
      provider: provider,
      onCreate: ["pwd > hook.txt"],
      options: {
        ...(provider === "vercel" ? persistentVercelConfig().options : {}),
        workspaceRoot: host.root,
      },
    });
  };
  const call = (target: SandboxReservationRef): SandboxRunRequest => ({
    ...target,
    code: "pwd",
    timeoutSeconds: 30,
    outputLimitBytes: 4096,
  });
  const within = (cwd: unknown, script: string): string =>
    typeof cwd === "string" ? `cd '${cwd}' && ${script}` : script;
  const jobLog = async (path: string): Promise<string> => {
    for (let tries = 0; tries < 50; tries += 1) {
      const text = await Bun.file(path)
        .text()
        .catch((): string => "");
      if (text) return text;
      await Bun.sleep(50);
    }

    return "";
  };

  beforeEach(() => {
    host = startScriptHost();
    daytonaRunMock.mockImplementation(async (script, options) => {
      const ran = await host.run(
        within(options?.cwd, script),
        options?.env as Record<string, string>,
      );

      return { reason: "exited", ...ran, output: ran.stdout + ran.stderr };
    });
    vercelRunCommandMock.mockImplementation(async (params) => {
      const script = (params.args as string[])[1] ?? "";
      const ran = await host.run(
        within(params.cwd, script),
        params.env as Record<string, string>,
      );

      return {
        exitCode: ran.exitCode,
        stdout: async () => ran.stdout,
        stderr: async () => ran.stderr,
      };
    });
  });
  afterEach(() => {
    daytonaRunMock.mockImplementation(daytonaAnswer);
    vercelRunCommandMock.mockImplementation(vercelAnswer);
    host.stop();
  });

  it.each(
    ["daytona", "vercel"].flatMap((provider) =>
      Object.entries(keys).map(([kind, key]) => [provider, kind, key] as const),
    ),
  )(
    "%s runs commands, hooks and jobs with no workspace, on its %s key",
    async (provider, _kind, key) => {
      const sandbox = executor(provider);
      const target = { reservationKey: key };
      const first = await sandbox.run(call(target));
      const again = await sandbox.run(call(target));
      await sandbox.runBackground!({
        ...call(target),
        jobId: "job_a",
      });

      expect([first.exitCode, again.exitCode]).toEqual([0, 0]);
      const hook = Bun.file(`${host.root}/${key}/hook.txt`);
      expect(await hook.text()).toBe(`${host.root}/${key}\n`);
      expect(await jobLog(`${host.root}/.fp-jobs/${key}/job_a.log`)).toContain(
        `${host.root}/${key}`,
      );
      expect(storedMounts.mountRoot).toBeUndefined();
    },
  );

  it.each(["daytona", "vercel"])(
    "%s runs everything of a workspace's sandbox in the workspace, or nothing, also when nobody names it",
    async (provider) => {
      const sandbox = executor(provider);
      const dir = `${host.root}/${CHILD_NS}`;
      const own = await sandbox.run(call({ namespace: CHILD_NS }));
      const byKey = await sandbox.run(call({ reservationKey: CHILD_NS }));
      expect([own.stdout, byKey.stdout]).toEqual([`${dir}\n`, `${dir}\n`]);
      expect(await Bun.file(`${dir}/hook.txt`).text()).toBe(`${dir}\n`);

      host.restart();
      await expect(
        sandbox.run(call({ reservationKey: CHILD_NS })),
      ).rejects.toThrow("is not mounted");
    },
  );
});

describe("reservation refresh on reuse", () => {
  const cases = [
    { provider: "e2b", options: { workspaceRoot: "/workspace" } },
    { provider: "daytona", options: { workspaceRoot: "/mnt/workspaces" } },
    {
      provider: "vercel",
      options: { token: "tok", teamId: "team_1", projectId: "prj_1" },
    },
  ];

  it.each(cases)(
    "runs a $provider command without waiting for the refresh",
    async ({ provider, options }) => {
      storedSandboxExternalId = `${provider}-stored`;
      const save = Promise.withResolvers<void>();
      saveSandboxInstanceMock.mockImplementationOnce(() => save.promise);
      const {
        createSandboxExecutor,
      } = require("../src/harness/sandbox/index.ts");
      const run = createSandboxExecutor({
        provider: provider,
        persistent: true,
        network: { mode: "allow-all" },
        options: options,
      }).run({
        code: "echo ok",
        namespace: NS,
        timeoutSeconds: 30,
        outputLimitBytes: 4096,
      });
      const outcome = await Promise.race([
        run.then(() => "ran"),
        Bun.sleep(1_000).then(() => "waited"),
      ]);
      save.resolve();

      expect(outcome).toBe("ran");
      expect(saveSandboxInstanceMock).toHaveBeenCalledTimes(1);
    },
  );
});

describe("conditional release", () => {
  // The release tears down the machine it was given, never the one the key names now.
  const cases = [
    {
      provider: "lambda",
      destroyed: () =>
        microvmSendMock.mock.calls
          .filter(
            (c) => (c[0] as { _type?: string })?._type === "TerminateMicrovm",
          )
          .map(
            (c) =>
              (c[0] as { input: { microvmIdentifier: string } }).input
                .microvmIdentifier,
          ),
      options: {},
    },
    {
      provider: "daytona",
      destroyed: () => daytonaDeleteMock.mock.calls.map((c) => c[0]),
      options: { workspaceRoot: "/mnt/workspaces" },
    },
    {
      provider: "e2b",
      destroyed: () => e2bKillMock.mock.calls.map((c) => c[0]),
      snapshot: "mounted-template",
      options: { workspaceRoot: "/workspace" },
    },
    {
      provider: "vercel",
      destroyed: () => vercelGetMock.mock.calls.map((c) => c[0]?.name),
      options: { token: "tok", teamId: "team_1", projectId: "prj_1" },
    },
  ];

  it.each(cases)(
    "$provider release tears down the named machine, not the key's current one",
    async ({ provider, destroyed, options }) => {
      storedSandboxExternalId = "sbx-current";
      const {
        createSandboxExecutor,
      } = require("../src/harness/sandbox/index.ts");
      const executor = createSandboxExecutor({
        provider: provider,
        persistent: true,
        options: options,
      });

      await executor.release({ namespace: NS, expectedExternalId: "sbx-old" });
      expect([...new Set(destroyed())]).toEqual(["sbx-old"]);
      expect(deleteSandboxInstanceMock.mock.calls[0]?.[3]).toBe("sbx-old");

      storedSandboxExternalId = "sbx-current";
      await executor.release({ namespace: NS });
      expect([...new Set(destroyed())]).toEqual(["sbx-old", "sbx-current"]);
      expect(deleteSandboxInstanceMock.mock.calls[1]?.[3]).toBe("sbx-current");
    },
  );

  it("lambda release keeps the row of a VM whose terminate failed, and logs no AWS text", async () => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    microvmGetResponses = [{ state: "SUSPENDED" }];
    const answer = microvmSendMock.getMockImplementation()!;
    microvmSendMock.mockImplementationOnce(answer);
    microvmSendMock.mockImplementationOnce(async () => {
      throw Object.assign(new Error("Rate exceeded"), {
        name: "ThrottlingException",
        $metadata: { requestId: "aws-request-1" },
      });
    });
    const written = spyOn(process.stdout, "write");
    const executor = createSandboxExecutor({
      provider: "lambda",
      persistent: true,
    });

    await expect(
      executor.release({ namespace: NS, expectedExternalId: "sbx-old" }),
    ).rejects.toThrow("failed to terminate MicroVM sbx-old");
    expect(deleteSandboxInstanceMock).not.toHaveBeenCalled();
    const log = written.mock.calls.map(([line]) => String(line)).join("");
    written.mockRestore();
    expect(log).toContain('"error":"ThrottlingException"');
    expect(log).toContain("aws-request-1");
    expect(log).not.toContain("Rate exceeded");
  });
});

describe("a release whose workspace cannot be saved", () => {
  const config = (provider: string): SandboxExecutorConfig => ({
    ...(persistentVercelConfig() as SandboxExecutorConfig),
    provider: provider as "vercel",
    controlPlane: { accountId: "acct_1" } as never,
    ...(provider === "vercel" ? {} : { options: {} }),
  });
  const failDrain = (provider: string, exitCode = 5): void => {
    const reason = "the server does not answer the mount";
    microvmDrainExit = exitCode;
    microvmExecPayload = { ...microvmExecPayload, stderr: reason };
    vercelSession = { ...vercelSession, status: "running" };
    if (provider === "daytona")
      daytonaRunMock.mockImplementationOnce(async (script) => ({
        reason: "exited",
        exitCode: exitCode,
        stdout: sessionStdout(script, { error: reason }),
        stderr: "",
        output: "",
      }));
    if (provider === "vercel")
      vercelRunCommandMock.mockImplementationOnce(async (params) => ({
        exitCode: exitCode,
        stdout: async () =>
          sessionStdout((params.args as string[])[1]!, { error: reason }),
        stderr: async () => "",
      }));
  };
  const terminated = (): number =>
    microvmSendMock.mock.calls.filter(
      ([command]) => command._type === "TerminateMicrovm",
    ).length;
  const deletes = (): number =>
    daytonaDeleteMock.mock.calls.length +
    vercelDeleteMock.mock.calls.length +
    terminated();
  const release = async (
    provider: string,
    extra: Record<string, unknown> = {},
  ): Promise<void> => {
    const {
      createSandboxExecutor,
    } = require("../src/harness/sandbox/index.ts");
    await createSandboxExecutor(config(provider)).release({
      namespace: NS,
      expectedExternalId: "sbx-1",
      ...WORKSPACE_MOUNTS,
      ...extra,
    });
  };
  let auditSpy: ReturnType<
    typeof spyOn<typeof sandboxAuditEvents, "recordSandboxAuditEvent">
  >;

  beforeEach(() => {
    fileSystem.disks.set(NS, new Map());
    auditSpy = spyOn(
      sandboxAuditEvents,
      "recordSandboxAuditEvent",
    ).mockResolvedValue();
  });
  afterEach(() => {
    auditSpy.mockRestore();
  });

  it.each(["daytona", "vercel", "lambda"])(
    "%s keeps the sandbox, its reservation and its mount session",
    async (provider) => {
      failDrain(provider);

      await expect(release(provider)).rejects.toThrow(
        "its workspace's last writes are not saved yet: /ws: the server does not answer",
      );
      expect(deletes()).toBe(0);
      expect(revokeSpy).not.toHaveBeenCalled();
      expect(deleteSandboxInstanceMock).not.toHaveBeenCalled();
    },
  );

  it.each(["daytona", "vercel", "lambda"])(
    "%s is deleted an hour after the first failure, and an audit event says writes were lost",
    async (provider) => {
      failDrain(provider);
      await release(provider, {
        unsavedSince: Date.now() - 60 * 60 * 1000 - 1,
      });

      expect(deletes()).toBe(1);
      expect(revokeSpy).toHaveBeenCalledTimes(1);
      expect(auditSpy.mock.calls[0]?.[0]).toMatchObject({
        accountId: "acct_1",
        action: "terminate",
        result: "error",
        errorMessage: expect.stringContaining("were not saved, which are lost"),
      });
    },
  );

  it.each(["daytona", "vercel", "lambda"])(
    "%s is deleted at once when the writes are already lost, and an audit event says so",
    async (provider) => {
      failDrain(provider, WRITES_LOST_EXIT);
      await release(provider);

      expect(deletes()).toBe(1);
      expect(auditSpy.mock.calls[0]?.[0]).toMatchObject({
        result: "error",
        errorMessage: expect.stringMatching(
          /gone before the release.*deleted with the sandbox.*: \/ws: the server/,
        ),
      });
      const { notice } = withOwed<{ notice?: WorkspaceNotice }>(NS, {});
      expect(notice?.text).toContain("moved aside are deleted with it: /ws:");
    },
  );

  it.each(["daytona", "vercel", "lambda"])(
    "%s is deleted with nothing said when file-system answers saved, whatever it says of other mounts",
    async (provider) => {
      tellNotice(withOwed(NS, {}));
      failDrain(provider, 0);
      await release(provider);

      expect(deletes()).toBe(1);
      expect(auditSpy).not.toHaveBeenCalled();
      expect(withOwed(NS, {})).toEqual({});
    },
  );

  describe("of a sandbox the provider stopped", () => {
    const stop = (provider: string): void => {
      daytonaState = "stopped";
      vercelSession = { ...vercelSession, status: "stopped" };
      if (provider === "lambda")
        microvmGetResponses = [
          {
            state: "SUSPENDED",
            endpoint: "microvm-1.lambda-microvm.us-east-1.on.aws",
          },
        ];
    };
    const starts = (): number =>
      daytonaStartMock.mock.calls.length +
      vercelGetMock.mock.calls.filter(([options]) => options.resume === true)
        .length +
      microvmSendMock.mock.calls.filter(
        ([command]) => command._type === "ResumeMicrovm",
      ).length;

    it.each(["daytona", "vercel", "lambda"])(
      "%s starts it to end its mounts, and says which writes were lost",
      async (provider) => {
        tellNotice(withOwed(NS, {}));
        failDrain(provider, WRITES_LOST_EXIT);
        stop(provider);
        await release(provider);

        expect(starts()).toBe(1);
        expect(deletes()).toBe(1);
        expect(auditSpy).toHaveBeenCalledTimes(1);
        expect(tellNotice(withOwed(NS, {}))).toContain(
          "deleted before everything was saved",
        );
      },
    );

    it.each(["daytona", "vercel", "lambda"])(
      "%s is deleted unstarted when it had no workspace or its files go too",
      async (provider) => {
        for (const extra of [
          { mountRoot: undefined, mountSub: undefined },
          { discard: true },
        ]) {
          stop(provider);
          await release(provider, extra);
        }

        expect(starts()).toBe(0);
        expect(deletes()).toBe(2);
        expect(auditSpy).not.toHaveBeenCalled();
      },
    );

    it("is kept for an hour when it does not start, then deleted with the loss told", async () => {
      tellNotice(withOwed(NS, {}));
      stop("daytona");
      daytonaStartMock.mockRejectedValue(new Error("no capacity"));
      try {
        await expect(release("daytona")).rejects.toThrow(
          "are not saved yet: no capacity",
        );
        expect(deletes()).toBe(0);

        await release("daytona", {
          unsavedSince: Date.now() - 60 * 60 * 1000 - 1,
        });
      } finally {
        daytonaStartMock.mockImplementation(async () => {});
      }

      expect(deletes()).toBe(1);
      expect(auditSpy).toHaveBeenCalledTimes(1);
      expect(tellNotice(withOwed(NS, {}))).toContain("no capacity");
    });

    it("is deleted at once with the loss told when it failed for good", async () => {
      tellNotice(withOwed(NS, {}));
      daytonaState = "error";
      await release("daytona");

      expect(starts()).toBe(0);
      expect(deletes()).toBe(1);
      expect(auditSpy).toHaveBeenCalledTimes(1);
      expect(tellNotice(withOwed(NS, {}))).toContain(
        "it failed and cannot be started",
      );
    });
  });

  it("writes an audit event for a failure no API caller sees", async () => {
    failDrain("daytona");
    await expect(release("daytona")).rejects.toThrow("are not saved yet");
    expect(auditSpy).not.toHaveBeenCalled();

    failDrain("daytona");
    await expect(release("daytona", { accountId: "acct_1" })).rejects.toThrow(
      "are not saved yet",
    );
    expect(auditSpy.mock.calls[0]?.[0]).toMatchObject({
      reservationKey: NS,
      result: "error",
      errorMessage: expect.stringContaining("The sandbox was kept"),
    });
  });

  it("goes on when the disk is gone or the session is revoked, as nothing can ship any more", async () => {
    failDrain("daytona");
    fileSystem.disks.delete(NS);
    await release("daytona");
    expect(deletes()).toBe(1);

    fileSystem.disks.set(NS, new Map());
    await fetch(`${fileSystem.url}/v1/disks/${NS}/revoke`, {
      method: "POST",
      body: JSON.stringify({ sub: "session-1" }),
    });
    failDrain("daytona");
    await release("daytona");
    expect(deletes()).toBe(2);
  });

  describe("in an image without file-system", () => {
    let root: string;
    const sandbox = (provider: string): SandboxExecutor => {
      const {
        createSandboxExecutor,
      } = require("../src/harness/sandbox/index.ts");

      return createSandboxExecutor(config(provider));
    };

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "no-file-system-"));
      vercelSession = { ...vercelSession, status: "running" };
      daytonaRunMock.mockImplementation(async (script) => ({
        reason: "exited",
        ...runWithoutFileSystem(script),
        output: "",
      }));
      vercelRunCommandMock.mockImplementation(async (params) => {
        const ran = runWithoutFileSystem((params.args as string[])[1]!);

        return {
          exitCode: ran.exitCode,
          stdout: async () => ran.stdout,
          stderr: async () => ran.stderr,
        };
      });
    });
    afterEach(() => {
      daytonaRunMock.mockImplementation(daytonaAnswer);
      vercelRunCommandMock.mockImplementation(vercelAnswer);
      rmSync(root, { recursive: true, force: true });
    });

    it.each(["daytona", "vercel"])(
      "%s has nothing to save: it is deleted at once and nothing counts as lost",
      async (provider) => {
        // What an earlier test left owed.
        tellNotice(withOwed(NS, {}));
        await release(provider, { mountRoot: root });

        expect(deletes()).toBe(1);
        expect(auditSpy).not.toHaveBeenCalled();
        expect(withOwed(NS, {})).toEqual({});
      },
    );

    it.each(["daytona", "vercel"])(
      "%s is kept, never taken for gone, once a workspace was mounted in it",
      async (provider) => {
        mkdirSync(join(root, NS, "agent", ".one.file-system"), {
          recursive: true,
        });

        await expect(release(provider, { mountRoot: root })).rejects.toThrow(
          "The sandbox was kept",
        );
        expect(deletes()).toBe(0);
        expect(deleteSandboxInstanceMock).not.toHaveBeenCalled();
      },
    );

    it.each(["daytona", "vercel"])(
      "%s can be snapshotted",
      async (provider) => {
        storedSandboxExternalId = "sbx-1";
        storedMounts = { mountRoot: root };
        const captured = await sandbox(provider).snapshot!({ namespace: NS });

        expect(captured.snapshotId).toBeTruthy();
      },
    );
  });

  it.each([
    ["ends its command", 200],
    ["is of an image without that route", 404],
  ])(
    "deletes a MicroVM without a workspace at once when it %s",
    async (_name, status) => {
      const answer = microvmFetchMock.getMockImplementation()!;
      const posts: string[] = [];
      microvmFetchMock.mockImplementation(async (url, init) => {
        if (!url.includes("microvm-1.")) return await answer(url, init);
        posts.push(`${new URL(url).pathname} ${init?.body}`);

        return status === 200
          ? await answer(url, init)
          : new Response("not found", { status: status });
      });
      try {
        await release("lambda", { mountRoot: undefined, mountSub: undefined });
      } finally {
        microvmFetchMock.mockImplementation(answer);
      }

      expect(posts).toEqual(['/workspace/end {"root":"/mnt/workspaces"}']);
      expect(deletes()).toBe(1);
      expect(auditSpy).not.toHaveBeenCalled();
    },
  );

  it("keeps a MicroVM with a workspace whose image has no such route", async () => {
    const answer = microvmFetchMock.getMockImplementation()!;
    microvmFetchMock.mockImplementation(async (url, init) =>
      url.endsWith("/workspace/end")
        ? new Response("not found", { status: 404 })
        : await answer(url, init),
    );
    try {
      await expect(release("lambda")).rejects.toThrow("The sandbox was kept");
    } finally {
      microvmFetchMock.mockImplementation(answer);
    }
    expect(deletes()).toBe(0);
  });

  it("drains nothing when the workspace's files are deleted too", async () => {
    await release("daytona", { discard: true });

    expect(daytonaRunMock).not.toHaveBeenCalled();
    expect(deletes()).toBe(1);
  });

  it("drains a running MicroVM, then terminates it, then revokes its session", async () => {
    const order: string[] = [];
    const send = microvmSendMock.getMockImplementation()!;
    const answer = microvmFetchMock.getMockImplementation()!;
    microvmSendMock.mockImplementation(async (command) => {
      if (command._type === "TerminateMicrovm") order.push("terminate");

      return await send(command);
    });
    microvmFetchMock.mockImplementation(async (url, init) => {
      if (guestSession(url, init?.body)) order.push("drain");

      return await answer(url, init);
    });
    revokeSpy.mockImplementation(async (_namespace, sub) => {
      order.push(`revoke ${sub}`);
    });
    try {
      await release("lambda");
    } finally {
      microvmSendMock.mockImplementation(send);
      microvmFetchMock.mockImplementation(answer);
    }

    expect(order).toEqual(["drain", "terminate", "revoke session-1"]);
  });
});

describe("truncateText", () => {
  it("holds back a character the byte cut splits", async () => {
    const { truncateText } = await import("../src/harness/sandbox/utils.ts");

    expect(truncateText("aé", 2)).toEqual({
      value: "a\n[output truncated]",
      truncated: true,
    });
  });
});

describe("mergeSandboxEnv", () => {
  it("layers request env over account env and drops reserved runtime keys from the request", async () => {
    const { mergeSandboxEnv, RESERVED_SANDBOX_ENV_KEYS } =
      await import("../src/harness/sandbox/utils.ts");
    expect(
      mergeSandboxEnv(
        { FOO: "account", KEEP: "yes", HOME: "/operator" },
        {
          requestEnv: {
            FOO: "request",
            PATH: "/evil",
            LD_PRELOAD: "/tmp/x.so",
            NODE_OPTIONS: "--require /tmp/x.js",
            __CB_TOKEN: "spoofed",
            NEW: "1",
          },
        },
      ),
    ).toEqual({ FOO: "request", KEEP: "yes", HOME: "/operator", NEW: "1" });
    expect(mergeSandboxEnv(undefined)).toEqual({});
    for (const key of [
      "PATH",
      "HOME",
      "LD_PRELOAD",
      "NODE_OPTIONS",
      "PYTHONPATH",
      "BASH_ENV",
      "ENV",
      "PROMPT_COMMAND",
      "__CB_TOKEN",
    ]) {
      expect(RESERVED_SANDBOX_ENV_KEYS.has(key)).toBe(true);
    }
  });
});

describe("mergeSandboxEnv with a run principal", () => {
  it("lays the BROODS_* identity over account and request env, and reserves the names", async () => {
    const { mergeSandboxEnv, RESERVED_SANDBOX_ENV_KEYS } =
      await import("../src/harness/sandbox/utils.ts");
    const principal = {
      accountId: "acct_1",
      agentId: "agent_1",
      runToken: "brt_token",
      baseUrl: "https://api.example.test",
    };
    expect(
      mergeSandboxEnv(
        { BROODS_RUN_TOKEN: "spoofed-by-account", KEEP: "yes" },
        {
          requestEnv: { BROODS_AGENT_ID: "spoofed-by-request", NEW: "1" },
          principal: principal,
        },
      ),
    ).toEqual({
      KEEP: "yes",
      NEW: "1",
      BROODS_ACCOUNT_ID: "acct_1",
      BROODS_AGENT_ID: "agent_1",
      BROODS_RUN_TOKEN: "brt_token",
      BROODS_BASE_URL: "https://api.example.test",
    });
    // Only core sets the names: neither layer plants one where core sets none.
    const planted = {
      BROODS_AGENT_ID: "spoofed",
      BROODS_BASE_URL: "https://elsewhere.example.test",
    };
    expect(
      mergeSandboxEnv({ ...planted, KEEP: "yes" }, { requestEnv: planted }),
    ).toEqual({
      KEEP: "yes",
    });
    expect(
      mergeSandboxEnv(planted, {
        principal: {
          accountId: "acct_1",
          agentId: "agent_1",
          runToken: "brt_token",
        },
      }),
    ).toEqual({
      BROODS_ACCOUNT_ID: "acct_1",
      BROODS_AGENT_ID: "agent_1",
      BROODS_RUN_TOKEN: "brt_token",
    });
    for (const key of [
      "BROODS_ACCOUNT_ID",
      "BROODS_AGENT_ID",
      "BROODS_BASE_URL",
      "BROODS_RUN_TOKEN",
    ]) {
      expect(RESERVED_SANDBOX_ENV_KEYS.has(key)).toBe(true);
    }
  });
});
