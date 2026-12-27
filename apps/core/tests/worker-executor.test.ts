// The Worker itself is tested in its own workspace under Miniflare.

import { afterEach, beforeEach, expect, it, mock, spyOn } from "bun:test";
import { MAX_TIMEOUT_MS } from "../../cloudflare-worker/src/limits.ts";
import * as planLimits from "../src/harness/plan-limits.ts";
import { verifyFileSystemToken } from "../src/harness/sandbox/file-system-mount.ts";
import * as instanceStore from "../src/harness/sandbox/instance-store.ts";
import {
  WorkerSandboxExecutor,
  workerConnection,
} from "../src/harness/sandbox/worker-executor.ts";
import type { SandboxExecutorConfig } from "../src/harness/sandbox/types.ts";
import * as sandboxInstances from "../src/shared/convex/sandbox-instances.ts";
import { requestUrl } from "./helpers/http.ts";
import { WORKER_MAX_TIMEOUT_SECONDS } from "@broods/convex/model/sandboxRules";

const EXEC_OK = {
  ok: true,
  exit_code: 0,
  timed_out: false,
  duration_ms: 5,
  stdout: "ok\n",
  stderr: "",
  truncated: false,
};
const config: SandboxExecutorConfig = {
  provider: "worker",
  network: { mode: "deny-all" },
  envVars: { ACCOUNT_VAR: "a" },
  controlPlane: {
    accountId: "acct",
    name: "box",
    specs: { vcpu: 1, memoryMb: 128, storageGb: 0 },
  },
};
const request = {
  code: "true",
  reservationKey: "acct:workspace",
  timeoutSeconds: 10,
  outputLimitBytes: 1024,
};

interface WorkerCall {
  method: string;
  url: string;
  authorization: string | null;
  body: Record<string, unknown> | null;
}

const calls: WorkerCall[] = [];
const mirrored: string[] = [];
const metered: string[] = [];
let stored: string | null = null;
let claimWins = true;

beforeEach((): void => {
  process.env.CLOUDFLARE_WORKER_URL = "https://worker.example.com/";
  process.env.CLOUDFLARE_WORKER_API_KEY = "worker-key";
  stored = null;
  claimWins = true;
  calls.length = 0;
  mirrored.length = 0;
  metered.length = 0;
  spyOn(planLimits, "recordUsage").mockImplementation(
    (accountId, usage, source): void => {
      metered.push(
        `${accountId} ${JSON.stringify(usage)} ${source?.projectId ?? "-"} ${source?.agentId ?? "-"} ${source?.workspaceId ?? "-"}`,
      );
    },
  );
  mockFetch(async (input, init): Promise<Response> => {
    const headers = new Headers(init?.headers);
    calls.push({
      method: init?.method ?? "GET",
      url: requestUrl(input),
      authorization: headers.get("Authorization"),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    });
    if (requestUrl(input).endsWith("/exec")) return Response.json(EXEC_OK);
    if (init?.method === "GET") return Response.json({ exists: true });
    if (requestUrl(input).includes("/v1/disks/")) return Response.json({});

    return new Response(null, { status: 204 });
  });
  spyOn(instanceStore, "getSandboxExternalId").mockImplementation(
    async (): Promise<string | null> => stored,
  );
  // A claim is a compare-and-swap: only the first one under a key wins.
  spyOn(instanceStore, "claimSandboxInstance").mockImplementation(
    async (_provider, _key, externalId): Promise<boolean> => {
      if (stored !== null) return false;
      stored = claimWins ? externalId : "winner-id";

      return claimWins;
    },
  );
  spyOn(instanceStore, "saveSandboxInstance").mockImplementation(
    async (): Promise<void> => {},
  );
  spyOn(instanceStore, "deleteSandboxInstance").mockImplementation(
    async (_provider, key): Promise<boolean> => {
      mirrored.push(`delete ${key}`);

      return true;
    },
  );
  spyOn(sandboxInstances, "upsertSandboxInstance").mockImplementation(
    async (_plane, _provider, key, _id, _meta, options): Promise<boolean> => {
      mirrored.push(`upsert ${key} ${options?.ephemeral === true}`);

      return true;
    },
  );
});

afterEach((): void => {
  mock.restore();
  delete process.env.CLOUDFLARE_WORKER_URL;
  delete process.env.CLOUDFLARE_WORKER_API_KEY;
});

it("runs an ephemeral command on an empty disk and keeps no row for it", async (): Promise<void> => {
  const result = await new WorkerSandboxExecutor(config).run({
    code: "echo ok",
    timeoutSeconds: 10,
    outputLimitBytes: 1024,
    principal: { accountId: "acct", agentId: "agent", runToken: "tok" },
  });
  await settled();

  expect(result).toMatchObject({
    ok: true,
    stdout: "ok\n",
    provider: "worker",
  });
  expect(calls).toHaveLength(1);
  const [exec] = calls;
  expect(exec?.url).toMatch(
    /^https:\/\/worker\.example\.com\/v1\/sandboxes\/fp-e-[0-9a-f-]+\/exec$/,
  );
  expect(exec?.authorization).toBe("Bearer worker-key");
  expect(exec?.body).toEqual({
    script: "echo ok",
    args: [],
    cwd: "/workspace",
    env: {
      ACCOUNT_VAR: "a",
      BROODS_ACCOUNT_ID: "acct",
      BROODS_AGENT_ID: "agent",
      BROODS_RUN_TOKEN: "tok",
    },
    timeoutMs: 10_000,
    outputLimitBytes: 1024,
    enableInternet: false,
    persist: false,
  });
  expect(mirrored).toEqual([]);
});

it("meters each command's time and request to the account, its project, or the run's agent or workspace", async (): Promise<void> => {
  await new WorkerSandboxExecutor({
    ...config,
    controlPlane: { ...config.controlPlane!, projectId: "proj" },
  }).run(request);
  await new WorkerSandboxExecutor(config).run({
    ...request,
    metadata: { agentId: "agent-1" },
  });
  await new WorkerSandboxExecutor(config).run({
    ...request,
    metadata: { workspaceId: "ws-1" },
  });
  await new WorkerSandboxExecutor({ ...config, controlPlane: undefined }).run(
    request,
  );

  expect(metered).toEqual([
    'acct {"workerMs":5,"workerRequests":1} proj - -',
    'acct {"workerMs":5,"workerRequests":1} - agent-1 -',
    'acct {"workerMs":5,"workerRequests":1} - - ws-1',
  ]);
});

it("meters a command the Worker refused after running it, on its own clock", async (): Promise<void> => {
  mockFetch(
    async (): Promise<Response> =>
      new Response("another command changed the files", { status: 409 }),
  );

  await new WorkerSandboxExecutor({ ...config, persistent: true })
    .run(request)
    .catch((): void => {});

  expect(metered).toHaveLength(1);
  expect(metered[0]).toMatch(
    /^acct \{"workerMs":\d+,"workerRequests":1\} - - -$/,
  );
});

it("meters nothing for a call that never reached the Worker", async (): Promise<void> => {
  mockFetch(async (): Promise<Response> => {
    throw new TypeError("fetch failed");
  });

  await new WorkerSandboxExecutor(config).run(request).catch((): void => {});

  expect(metered).toEqual([]);
});

it("meters nothing for a call the Worker refused before running anything", async (): Promise<void> => {
  for (const status of [400, 401, 404, 410]) {
    mockFetch(
      async (): Promise<Response> =>
        new Response("refused", { status: status }),
    );

    await new WorkerSandboxExecutor(config).run(request).catch((): void => {});
  }

  expect(metered).toEqual([]);
});

it("clamps the timeout to the Worker's ceiling, the one the config plane enforces, and turns internet on from the network mode", async (): Promise<void> => {
  await new WorkerSandboxExecutor({
    ...config,
    network: { mode: "allow-all" },
  }).run({ code: "true", timeoutSeconds: 600, outputLimitBytes: 1024 });

  expect(calls[0]?.body).toMatchObject({
    timeoutMs: MAX_TIMEOUT_MS,
    enableInternet: true,
  });
  expect(WORKER_MAX_TIMEOUT_SECONDS * 1000).toBe(MAX_TIMEOUT_MS);
});

it("reserves one persistent sandbox, keeps its files across runs and mirrors it", async (): Promise<void> => {
  const executor = new WorkerSandboxExecutor({ ...config, persistent: true });
  await executor.run(request);
  await executor.run(request);
  await settled();

  expect(calls.map((call): string => call.method)).toEqual(["POST", "POST"]);
  expect(calls[0]?.url).toBe(calls[1]?.url);
  expect(calls[0]?.url).toContain(`/v1/sandboxes/${stored}/exec`);
  expect(calls[0]?.body).toMatchObject({ persist: true });
  // The second run's refresh is unchanged and inside the minute, so it is not sent.
  expect(mirrored).toEqual(["upsert acct:workspace false"]);
});

it("runs commands on one reservation one at a time, so none starts from stale files", async (): Promise<void> => {
  const inFlight: string[] = [];
  let peak = 0;
  mockFetch(async (input): Promise<Response> => {
    inFlight.push(requestUrl(input));
    peak = Math.max(peak, inFlight.length);
    await Bun.sleep(5);
    inFlight.pop();

    return Response.json(EXEC_OK);
  });
  const executor = new WorkerSandboxExecutor({ ...config, persistent: true });

  await Promise.all([executor.run(request), executor.run(request)]);

  expect(peak).toBe(1);
});

it("surfaces the Worker's refusal of a command that lost a race as a plain error", async (): Promise<void> => {
  mockFetch(
    async (): Promise<Response> =>
      new Response("another command changed the files", { status: 409 }),
  );

  const failure = await new WorkerSandboxExecutor({
    ...config,
    persistent: true,
  })
    .run(request)
    .then(
      (): string => "ran",
      (error: unknown): string => String(error),
    );
  await settled();

  expect(failure).toContain("failed (409): another command changed the files");
  expect(mirrored).toEqual([]);
});

it("takes the winner's id when it loses the reservation race", async (): Promise<void> => {
  claimWins = false;
  await new WorkerSandboxExecutor({ ...config, persistent: true }).run(request);

  expect(calls[0]?.url).toContain("/v1/sandboxes/winner-id/exec");
});

it("runs a persistent config with no account and no reservation as ephemeral", async (): Promise<void> => {
  await new WorkerSandboxExecutor({
    ...config,
    persistent: true,
    controlPlane: undefined,
  }).run(request);

  expect(calls[0]?.url).toContain("/v1/sandboxes/fp-e-");
  expect(calls[0]?.body).toMatchObject({ persist: false });
});

it("reports stored files as a kept sandbox and drops them on release", async (): Promise<void> => {
  stored = "fp-p-existing";
  const executor = new WorkerSandboxExecutor({ ...config, persistent: true });

  expect(await executor.getInstanceInfo(request)).toEqual({
    externalId: "fp-p-existing",
    state: "suspended",
  });
  await executor.release(request);

  expect(calls.map((call): string => `${call.method} ${call.url}`)).toEqual([
    "GET https://worker.example.com/v1/sandboxes/fp-p-existing",
    "DELETE https://worker.example.com/v1/sandboxes/fp-p-existing",
  ]);
  expect(mirrored).toEqual(["delete acct:workspace"]);
});

it("refuses a command for a workspace that nobody names, as it would run without its files", async (): Promise<void> => {
  stored = "fp-p-existing";

  await expect(
    new WorkerSandboxExecutor(config).run({
      ...request,
      reservationKey: "fs-0123abcd@sb_1",
    }),
  ).rejects.toThrow("only its agent");
  expect(calls).toEqual([]);
});

it("mounts a workspace's disk through core with a token for that disk that dies with the call", async (): Promise<void> => {
  process.env.FILE_SYSTEM_URL = "http://file-system.test:7002";
  process.env.FILE_SYSTEM_ADMIN_SECRET =
    "admin-secret-0123456789abcdef0123456789";
  process.env.FILE_SYSTEM_TOKEN_SECRET =
    "token-secret-0123456789abcdef0123456789";
  process.env.PUBLIC_BASE_URL = "https://api.example.com/";
  try {
    await new WorkerSandboxExecutor(config).run({
      ...request,
      reservationKey: undefined,
      namespace: "fs-0123abcd",
    });
  } finally {
    delete process.env.FILE_SYSTEM_URL;
    delete process.env.FILE_SYSTEM_ADMIN_SECRET;
    delete process.env.FILE_SYSTEM_TOKEN_SECRET;
    delete process.env.PUBLIC_BASE_URL;
  }
  const exec = calls.find((call): boolean => call.url.endsWith("/exec"));
  const workspace = exec?.body?.workspace as Record<string, string>;

  expect(calls[0]?.url).toBe(
    "http://file-system.test:7002/v1/disks/fs-0123abcd?mode=511",
  );
  expect(exec?.body?.cwd).toBe("/workspace/fs-0123abcd");
  expect(workspace).toMatchObject({
    path: "/workspace/fs-0123abcd",
    url: "https://api.example.com/v1/file-system",
    disk: "fs-0123abcd",
  });
  const claims = verifyFileSystemToken(
    "token-secret-0123456789abcdef0123456789",
    workspace.token ?? "",
  );
  // A files token for the run's account, which core's pass-through takes and a mount never gets.
  expect(claims).toMatchObject({
    disk: "fs-0123abcd",
    write: true,
    aud: "files",
    account: "acct",
  });
  expect(claims?.sub).toBe(exec?.url.split("/").at(-2));
  expect((claims?.exp ?? 0) - Date.now() / 1000).toBeLessThanOrEqual(25);
});

it("refuses a plain-HTTP Worker outside loopback", (): void => {
  process.env.CLOUDFLARE_WORKER_URL = "http://worker.example.com";
  expect(workerConnection).toThrow("must be https outside loopback");
  process.env.CLOUDFLARE_WORKER_URL = "http://127.0.0.1:8787/";
  expect(workerConnection().baseURL).toBe("http://127.0.0.1:8787");
});

function mockFetch(
  handler: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>,
): void {
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(handler, { preconnect: (): void => {} }),
  );
}

async function settled(): Promise<void> {
  await new Promise((resolve): void => {
    setTimeout(resolve, 0);
  });
}
