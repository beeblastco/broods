import { sessionStdout } from "./helpers/file-system.ts";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from "bun:test";
import { oweNotice } from "../src/harness/sandbox/file-system-session.ts";
import type { BudgetStatus } from "@broods/convex/model/usageMeter";
import {
  coreRequest,
  requestBodyText,
  responseJson,
  stubPublicDns,
} from "./helpers/http.ts";
import { resetPlanLimitsForTests } from "../src/harness/plan-limits.ts";
import {
  getStorage,
  resetStorageForTests,
  setStorageForTests,
} from "../src/shared/storage.ts";
import {
  normalizeCreateSandboxConfigInput,
  normalizeUpdateSandboxConfigInput,
} from "@broods/convex/model/sandboxRules";
import {
  normalizeCreateWorkspaceConfigInput,
  normalizeUpdateWorkspaceConfigInput,
} from "@broods/convex/model/workspaceRules";
import {
  type SandboxConfig,
  type SandboxConfigRecord,
} from "../src/shared/domain/sandbox-config.ts";
import { type WorkspaceConfigRecord } from "../src/shared/domain/workspace-config.ts";
import {
  openTerminalTicket,
  TERMINAL_WEBSOCKET_PATH,
} from "../src/shared/terminal-ticket.ts";
import { workspaceNamespace } from "../src/shared/workspaces.ts";
import { verifyTerminalToken } from "../../cloudflare-sandbox/src/terminal-token.ts";

const ACCOUNT_ID = "acct_test";
const FILE_SYSTEM_URL = "https://file-system.example.com";
const ORIGINAL_SERVICE_AUTH_SECRET = process.env.SERVICE_AUTH_SECRET;
const ORIGINAL_ADMIN_ACCOUNT_SECRET = process.env.ADMIN_ACCOUNT_SECRET;
const ORIGINAL_TERMINAL_TICKET_SECRET = process.env.TERMINAL_TICKET_SECRET;
const ORIGINAL_WORKDIR_URL = process.env.WORKDIR_URL;
const ORIGINAL_WORKDIR_API_KEY = process.env.WORKDIR_API_KEY;
const ORIGINAL_FILESYSTEM_BUCKET_NAME = process.env.FILESYSTEM_BUCKET_NAME;
const realFetch = globalThis.fetch;

interface FetchCall {
  method: string;
  path: string;
  body: Record<string, unknown> | undefined;
}

const PTY_TOKEN = "wtt_minted_by_the_host";
const PTY_TOKEN_EXPIRES_AT = "2099-01-01T00:00:00Z";
let ptyTokenAuthorizations: string[] = [];
let ptyTokenRedirects: RequestInit["redirect"][] = [];

let fileServerDown = false;
process.env.FILE_SYSTEM_URL = FILE_SYSTEM_URL;
process.env.FILE_SYSTEM_ADMIN_SECRET =
  "admin-secret-0123456789abcdef0123456789";
let fetchCalls: FetchCall[] = [];
const fetchMock = mock(
  async (url: string | URL, init?: RequestInit): Promise<Response> => {
    if (String(url).startsWith(FILE_SYSTEM_URL)) {
      if (fileServerDown)
        throw new TypeError(`Unable to connect to ${String(url)}`);

      return Response.json({ bytes: 1 });
    }
    const path = String(url).replace(/^https?:\/\/[^/]+/, "");
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body
      ? (JSON.parse(requestBodyText(init.body)) as Record<string, unknown>)
      : undefined;
    fetchCalls.push({ method: method, path: path, body: body });

    if (method === "GET" && path === "/v1/sandboxes/sbx_handler") {
      return fetchResponse({
        id: "sbx_handler",
        state: "running",
        image: "base",
      });
    }
    if (method === "DELETE" && path === "/v1/sandboxes/sbx_handler") {
      return fetchResponse({});
    }
    if (method === "POST" && path === "/v1/sandboxes/sbx_handler/pty-token") {
      ptyTokenAuthorizations.push(
        new Headers(init?.headers).get("authorization") ?? "",
      );
      ptyTokenRedirects.push(init?.redirect);

      return Response.json({
        token: PTY_TOKEN,
        expires_at: PTY_TOKEN_EXPIRES_AT,
      });
    }
    if (method === "POST" && path === "/v1/sandboxes") {
      return fetchResponse({ id: "sbx_new", state: "running", image: "base" });
    }
    if (method === "POST" && path === "/v1/sandboxes/sbx_new/exec") {
      return fetchResponse({ exit_code: 0, stdout: "", stderr: "" });
    }
    if (method === "POST" && path === "/v1/sandboxes/sbx_handler/exec") {
      const ended = sessionStdout(String(body?.cmd));

      return fetchResponse({
        exit_code: ended ? 0 : 7,
        stdout: ended || "stdout text",
        stderr: "stderr text",
      });
    }

    if (method === "POST" && path === "/v1/sandboxes")
      return fetchResponse({ id: "sbx_new", state: "running", image: "base" });
    if (method === "POST" && path === "/v1/sandboxes/sbx_new/exec")
      return fetchResponse({ exit_code: 0, stdout: "", stderr: "" });

    return fetchResponse({ error: { code: "not_found", message: path } }, 404);
  },
);

const getSandboxExternalIdMock = mock(
  async (_provider: string, _key: string) => "sbx_handler",
);
const RESERVED = {
  externalId: "sbx_handler",
  mountRoot: "/mnt/workspaces",
  claimedAt: Date.now(),
};
// Claimed just now, so the workdir executor's max-lifetime check never expires it.
const getSandboxReservationRecordMock = mock(
  async (
    _provider: string,
    _key: string,
  ): Promise<{
    externalId: string;
    mountRoot?: string;
    claimedAt: number;
  } | null> => RESERVED,
);
const claimSandboxInstanceMock = mock(async () => true);
const saveSandboxInstanceMock = mock(async () => {});
const deleteSandboxInstanceMock = mock(
  async (
    _provider: string,
    _key: string,
    _accountId?: string,
    _externalId?: string,
  ) => {},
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

let registryOwnsReservation = true;
let budgetUsedPercent = 0;
const removeSandboxInstanceMock = mock(
  async (
    _accountId: string,
    _key: string,
    _externalId?: string,
  ): Promise<void> => {},
);
await mock.module("../src/shared/convex/sandbox-instances.ts", () => ({
  listRunningSandboxKeys: async (): Promise<string[]> => [],
  setSandboxInstanceSpecs: mock(async (): Promise<void> => {}),
  sandboxInstanceIsControllable: mock(async () => registryOwnsReservation),
  setSandboxInstanceStatus: mock(async () => {}),
  recordSandboxBurst: mock(async (): Promise<boolean> => true),
  removeSandboxInstance: removeSandboxInstanceMock,
  upsertSandboxInstance: mock(async () => {}),
}));

// Lets a test force the shell-token failure of a MicroVM launched without SHELL_INGRESS.
let microvmShellTokenError: string | null = null;
const microvmSendMock = mock(async (command: { _type?: string }) => {
  switch (command?._type) {
    case "GetMicrovm":
      return {
        microvmId: "sbx_handler",
        endpoint: "sbx-handler.lambda-microvm.eu-west-1.on.aws",
        state: "RUNNING",
      };
    case "CreateMicrovmShellAuthToken":
      if (microvmShellTokenError) throw new Error(microvmShellTokenError);

      return { authToken: { "X-aws-proxy-auth": "jwe-shell-token" } };
    default:
      return {};
  }
});
function microvmCommand(type: string) {
  return class {
    input: unknown;
    _type = type;
    constructor(input: unknown) {
      this.input = input;
    }
  };
}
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

const { handler } = await import("../src/accounts/handler.ts");
const { WorkerSandboxExecutor } =
  await import("../src/harness/sandbox/worker-executor.ts");
const { WorkdirSandboxExecutor } =
  await import("../src/harness/sandbox/workdir-executor.ts");

let restoreDns: () => void;

beforeEach((): void => {
  restoreDns = stubPublicDns();
});

afterEach(() => {
  restoreDns();
  if (ORIGINAL_SERVICE_AUTH_SECRET === undefined)
    delete process.env.SERVICE_AUTH_SECRET;
  else process.env.SERVICE_AUTH_SECRET = ORIGINAL_SERVICE_AUTH_SECRET;
  if (ORIGINAL_TERMINAL_TICKET_SECRET === undefined)
    delete process.env.TERMINAL_TICKET_SECRET;
  else process.env.TERMINAL_TICKET_SECRET = ORIGINAL_TERMINAL_TICKET_SECRET;
  if (ORIGINAL_ADMIN_ACCOUNT_SECRET === undefined)
    delete process.env.ADMIN_ACCOUNT_SECRET;
  else process.env.ADMIN_ACCOUNT_SECRET = ORIGINAL_ADMIN_ACCOUNT_SECRET;
  if (ORIGINAL_WORKDIR_URL === undefined) delete process.env.WORKDIR_URL;
  else process.env.WORKDIR_URL = ORIGINAL_WORKDIR_URL;
  if (ORIGINAL_WORKDIR_API_KEY === undefined)
    delete process.env.WORKDIR_API_KEY;
  else process.env.WORKDIR_API_KEY = ORIGINAL_WORKDIR_API_KEY;
  if (ORIGINAL_FILESYSTEM_BUCKET_NAME === undefined)
    delete process.env.FILESYSTEM_BUCKET_NAME;
  else process.env.FILESYSTEM_BUCKET_NAME = ORIGINAL_FILESYSTEM_BUCKET_NAME;
  globalThis.fetch = realFetch;
  fileServerDown = false;
  fetchCalls = [];
  ptyTokenAuthorizations = [];
  ptyTokenRedirects = [];
  fetchMock.mockClear();
  getSandboxExternalIdMock.mockClear();
  removeSandboxInstanceMock.mockClear();
  claimSandboxInstanceMock.mockClear();
  saveSandboxInstanceMock.mockClear();
  deleteSandboxInstanceMock.mockClear();
  microvmSendMock.mockClear();
  microvmShellTokenError = null;
  registryOwnsReservation = true;
  budgetUsedPercent = 0;
  resetPlanLimitsForTests();
  setStorageForTests(null);
  resetStorageForTests();
});

describe("account-manage sandbox endpoints", () => {
  it("rejects unauthenticated sandbox requests", async () => {
    setStorageForTests(createFakeStorage());
    const response = await handler(createEvent("GET", "/v1/sandboxes"));
    expect(response.status).toBe(401);
  });

  it("rejects lifecycle actions for reservation keys with no instance registered to the account/config", async () => {
    process.env.SERVICE_AUTH_SECRET = "service-secret";
    registryOwnsReservation = false;
    const created = await seedSandbox({
      provider: "sandbox",
      persistent: true,
      options: {
        workdirUrl: "https://workdir.example.com",
        apiKey: "tenant-key",
      },
    });

    const response = await handler(
      createEvent(
        "POST",
        `/v1/sandboxes/${created.sandboxId}/terminate`,
        { authorization: "Bearer service-secret", "x-account-id": ACCOUNT_ID },
        { reservationKey: "fs-not-owned-by-this-account" },
      ),
    );

    expect(response.status).toBe(403);
    expect(await responseJson(response)).toMatchObject({
      error: {
        message:
          "reservationKey does not belong to this account or sandbox config",
      },
    });
  });

  it("keeps a registered instance controllable after its config stops being persistent", async () => {
    process.env.SERVICE_AUTH_SECRET = "service-secret";
    process.env.WORKDIR_URL = "https://workdir.example.com";
    process.env.WORKDIR_API_KEY = "tenant-key";
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    // A config without `persistent` (a CLI sync rewrite) must not strand the live instance.
    const created = await seedSandbox({
      provider: "sandbox",
      options: {
        workdirUrl: "https://workdir.example.com",
        apiKey: "tenant-key",
      },
    });

    const response = await handler(
      createEvent(
        "POST",
        `/v1/sandboxes/${created.sandboxId}/refresh`,
        { authorization: "Bearer service-secret", "x-account-id": ACCOUNT_ID },
        { reservationKey: "fs-0123456789abcdef0123456789abcdef01234567" },
      ),
    );

    expect(response.status).toBe(200);
    expect(await responseJson(response)).toEqual({
      status: "running",
      externalId: "sbx_handler",
    });
  });

  it("answers 502 when the sandbox provider cannot be reached", async () => {
    process.env.SERVICE_AUTH_SECRET = "service-secret";
    process.env.WORKDIR_URL = "https://workdir.example.com";
    process.env.WORKDIR_API_KEY = "tenant-key";
    globalThis.fetch = (async (): Promise<Response> => {
      throw Object.assign(
        new TypeError(
          "Unable to connect. Is the computer able to access the url?",
        ),
        { code: "ConnectionRefused" },
      );
    }) as unknown as typeof fetch;
    const reservationKey = "fs-0123456789abcdef0123456789abcdef01234567";
    const created = await seedSandbox({
      provider: "sandbox",
      persistent: true,
      options: { reservationKey: reservationKey },
    });

    const response = await handler(
      createEvent(
        "POST",
        `/v1/sandboxes/${created.sandboxId}/refresh`,
        { authorization: "Bearer service-secret", "x-account-id": ACCOUNT_ID },
        { reservationKey: reservationKey },
      ),
    );

    expect(response.status).toBe(502);
    expect(await responseJson(response)).toEqual({
      error: {
        message: 'Sandbox provider "sandbox" is unreachable',
        type: "api_error",
        code: "bad_gateway",
      },
    });
  });

  it("never ends the worker sandbox that holds a retired disk workspace's only files, until that is purged", async () => {
    process.env.SERVICE_AUTH_SECRET = "service-secret";
    const release = spyOn(
      WorkerSandboxExecutor.prototype,
      "release",
    ).mockResolvedValue();
    const { sandboxId } = await seedSandbox({ provider: "worker" });
    let live = [
      { workspaceId: "ws_old", config: { storage: { provider: "disk" } } },
    ];
    spyOn(getStorage().workspaceConfigs, "list").mockImplementation(
      async () => live as never,
    );
    const own = workspaceNamespace(ACCOUNT_ID, "ws_old");
    const terminate = async (key: string): Promise<[number, string]> => {
      const response = await handler(
        createEvent(
          "POST",
          `/v1/sandboxes/${sandboxId}/terminate`,
          {
            authorization: "Bearer service-secret",
            "x-account-id": ACCOUNT_ID,
          },
          { reservationKey: key },
        ),
      );

      return [response.status, JSON.stringify(await responseJson(response))];
    };

    for (const key of [
      own,
      `${own}/agent/fs-${"a".repeat(40)}`,
      `${own}@cfg_1`,
    ]) {
      const [status, body] = await terminate(key);
      expect(status).toBe(409);
      expect(body).toContain("only files");
      expect(body).toContain("purge");
    }
    expect(release).not.toHaveBeenCalled();
    expect(deleteSandboxInstanceMock).not.toHaveBeenCalled();
    expect((await terminate(`${own.slice(0, -1)}x`))[0]).toBe(200);

    // A purge has the workspace in the trash, so no longer listed, before it ends the sandbox.
    live = [];
    expect((await terminate(own))[0]).toBe(200);
    expect(release).toHaveBeenCalledTimes(2);
  });

  it("terminate drops the reservation row the config-built executor cannot", async () => {
    process.env.SERVICE_AUTH_SECRET = "service-secret";
    process.env.WORKDIR_URL = "https://workdir.example.com";
    process.env.WORKDIR_API_KEY = "tenant-key";
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const reservationKey = "fs-0123456789abcdef0123456789abcdef01234567";
    const created = await seedSandbox({
      provider: "sandbox",
      persistent: true,
      options: { reservationKey: reservationKey },
    });

    const response = await handler(
      createEvent(
        "POST",
        `/v1/sandboxes/${created.sandboxId}/terminate`,
        { authorization: "Bearer service-secret", "x-account-id": ACCOUNT_ID },
        { reservationKey: reservationKey },
      ),
    );

    expect(response.status).toBe(200);
    expect(await responseJson(response)).toEqual({ status: "terminated" });
    expect(
      fetchCalls.some(
        (c) => c.method === "DELETE" && c.path === "/v1/sandboxes/sbx_handler",
      ),
    ).toBe(true);
    expect(deleteSandboxInstanceMock.mock.calls).toContainEqual([
      "sandbox",
      reservationKey,
      ACCOUNT_ID,
    ]);
    expect(removeSandboxInstanceMock.mock.calls).toEqual([
      [ACCOUNT_ID, reservationKey, undefined],
    ]);
  });

  it("terminate that names a machine ends that one and leaves a later one of the key", async () => {
    process.env.SERVICE_AUTH_SECRET = "service-secret";
    process.env.WORKDIR_URL = "https://workdir.example.com";
    process.env.WORKDIR_API_KEY = "tenant-key";
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const reservationKey = "fs-0123456789abcdef0123456789abcdef01234567";
    const created = await seedSandbox({
      provider: "sandbox",
      persistent: true,
      options: { reservationKey: reservationKey },
    });

    const response = await handler(
      createEvent(
        "POST",
        `/v1/sandboxes/${created.sandboxId}/terminate`,
        { authorization: "Bearer service-secret", "x-account-id": ACCOUNT_ID },
        { reservationKey: reservationKey, externalId: "sbx_old" },
      ),
    );

    expect(response.status).toBe(200);
    expect(
      fetchCalls.some(
        (c) => c.method === "DELETE" && c.path === "/v1/sandboxes/sbx_handler",
      ),
    ).toBe(false);
    expect(deleteSandboxInstanceMock.mock.calls).toContainEqual([
      "sandbox",
      reservationKey,
      ACCOUNT_ID,
      "sbx_old",
    ]);
    expect(removeSandboxInstanceMock.mock.calls).toEqual([
      [ACCOUNT_ID, reservationKey, "sbx_old"],
    ]);
  });

  // A replacement reserved under the same key since keeps its row.
  it("refresh removes only the machine the provider no longer has", async () => {
    process.env.SERVICE_AUTH_SECRET = "service-secret";
    process.env.WORKDIR_URL = "https://workdir.example.com";
    process.env.WORKDIR_API_KEY = "tenant-key";
    globalThis.fetch = (async (): Promise<Response> =>
      fetchResponse(
        { error: { code: "not_found", message: "gone" } },
        404,
      )) as unknown as typeof fetch;
    const reservationKey = "fs-0123456789abcdef0123456789abcdef01234567";
    const created = await seedSandbox({
      provider: "sandbox",
      persistent: true,
      options: { reservationKey: reservationKey },
    });

    const response = await handler(
      createEvent(
        "POST",
        `/v1/sandboxes/${created.sandboxId}/refresh`,
        { authorization: "Bearer service-secret", "x-account-id": ACCOUNT_ID },
        { reservationKey: reservationKey },
      ),
    );

    expect(await responseJson(response)).toEqual({ status: "terminated" });
    expect(removeSandboxInstanceMock.mock.calls).toEqual([
      [ACCOUNT_ID, reservationKey, "sbx_handler"],
    ]);
  });

  it("runs bounded lifecycle exec commands without marking non-zero exits as sandbox errors", async () => {
    process.env.SERVICE_AUTH_SECRET = "service-secret";
    process.env.WORKDIR_URL = "https://workdir.example.com";
    process.env.WORKDIR_API_KEY = "tenant-key";
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const reservationKey = "fs-0123456789abcdef0123456789abcdef01234567";
    const created = await seedSandbox({
      provider: "sandbox",
      persistent: true,
      options: { reservationKey: reservationKey },
    });

    const response = await handler(
      createEvent(
        "POST",
        `/v1/sandboxes/${created.sandboxId}/exec`,
        { authorization: "Bearer service-secret", "x-account-id": ACCOUNT_ID },
        {
          reservationKey: reservationKey,
          code: "exit 7",
          timeoutSeconds: 9999,
          outputLimitBytes: 999999,
        },
      ),
    );

    expect(response.status).toBe(200);
    expect(await responseJson(response)).toMatchObject({
      ok: false,
      runtime: "bash",
      exitCode: 7,
      stdout: "stdout text",
      stderr: "stderr text",
      truncated: false,
      provider: "sandbox",
    });
    expect(
      fetchCalls.find((call) => call.path === "/v1/sandboxes/sbx_handler/exec")
        ?.body,
    ).toMatchObject({
      // Reserved for a workspace, so nothing runs beside it.
      cmd: expect.stringMatching(/file-system session exec .*exit 7/),
    });
  });

  it("answers 409 to an exec for a workspace whose sandbox ended, and runs one for no workspace", async () => {
    process.env.SERVICE_AUTH_SECRET = "service-secret";
    process.env.WORKDIR_URL = "https://workdir.example.com";
    process.env.WORKDIR_API_KEY = "tenant-key";
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const exec = async (
      persistent: boolean,
      reservationKey: string,
    ): Promise<Response> => {
      const { sandboxId } = await seedSandbox({
        provider: "sandbox",
        persistent: persistent,
      });

      return handler(
        createEvent(
          "POST",
          `/v1/sandboxes/${sandboxId}/exec`,
          {
            authorization: "Bearer service-secret",
            "x-account-id": ACCOUNT_ID,
          },
          { reservationKey: reservationKey, code: "echo kept > a.txt" },
        ),
      );
    };
    const folder = "fs-0123456789abcdef0123456789abcdef01234567";
    const refused = {
      error: {
        code: "conflict",
        message: expect.stringContaining("agent's next use"),
      },
    };

    getSandboxReservationRecordMock.mockResolvedValueOnce(null);
    const ended = await exec(true, `${folder}@sb_1`);
    expect(await responseJson(ended)).toMatchObject(refused);
    expect(ended.status).toBe(409);

    // The config stopped being persistent, so a command gets a sandbox of its own.
    const ephemeral = await exec(false, `${folder}@sb_1`);
    expect(await responseJson(ephemeral)).toMatchObject(refused);
    expect(ephemeral.status).toBe(409);
    expect(fetchCalls.some((call) => call.path === "/v1/sandboxes")).toBe(
      false,
    );

    // A sandbox of no workspace holds nothing a new one lacks.
    getSandboxReservationRecordMock.mockResolvedValueOnce(null);
    expect((await exec(true, folder)).status).toBe(200);
  });

  it("refuses exec and resume on the platform's machines once the budget is used", async () => {
    process.env.SERVICE_AUTH_SECRET = "service-secret";
    process.env.WORKDIR_URL = "https://workdir.example.com";
    process.env.WORKDIR_API_KEY = "tenant-key";
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    budgetUsedPercent = 100;
    const reservationKey = "fs-0123456789abcdef0123456789abcdef01234567";
    const created = await seedSandbox({
      provider: "sandbox",
      persistent: true,
      options: { reservationKey: reservationKey },
    });

    for (const action of ["exec", "resume"]) {
      const response = await handler(
        createEvent(
          "POST",
          `/v1/sandboxes/${created.sandboxId}/${action}`,
          {
            authorization: "Bearer service-secret",
            "x-account-id": ACCOUNT_ID,
          },
          { reservationKey: reservationKey, code: "echo hi" },
        ),
      );

      expect(response.status).toBe(402);
      expect(await responseJson(response)).toMatchObject({
        error: { code: "budget_exhausted" },
      });
    }
    expect(fetchCalls).toEqual([]);
  });

  it("tells an exec what its workspace lost with a sandbox that was deleted, once", async () => {
    process.env.SERVICE_AUTH_SECRET = "service-secret";
    process.env.WORKDIR_URL = "https://workdir.example.com";
    process.env.WORKDIR_API_KEY = "tenant-key";
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const reservationKey = "fs-0123456789abcdef0123456789abcdef01234567";
    const created = await seedSandbox({
      provider: "sandbox",
      persistent: true,
      options: { reservationKey: reservationKey },
    });
    const exec = async (): Promise<unknown> =>
      await responseJson(
        await handler(
          createEvent(
            "POST",
            `/v1/sandboxes/${created.sandboxId}/exec`,
            {
              authorization: "Bearer service-secret",
              "x-account-id": ACCOUNT_ID,
            },
            {
              reservationKey: `${reservationKey}@${created.sandboxId}`,
              code: "exit 7",
            },
          ),
        ),
      );
    oweNotice(reservationKey, "a.txt is gone");

    expect(await exec()).toMatchObject({
      stderr: expect.stringContaining("a.txt is gone"),
    });
    expect(await exec()).toMatchObject({ stderr: "stderr text" });
  });

  it("refuses an exec at once, as an agent's command, while the file server is down", async () => {
    const reservationKey = "fs-0123456789abcdef0123456789abcdef01234567";
    fileServerDown = true;
    const logged = spyOn(console, "error").mockImplementation(() => {});

    const response = await exec(reservationKey);
    logged.mockRestore();
    const body = JSON.stringify(await responseJson(response));

    expect(response.status).toBe(503);
    expect(body).toContain("the file server is down or cannot be reached");
    expect(body).not.toContain("file-system.example.com");
    expect(fetchCalls.some((call) => call.path.endsWith("/exec"))).toBe(false);

    // A sandbox made for no workspace needs no file server.
    getSandboxReservationRecordMock.mockResolvedValue({
      externalId: "sbx_handler",
      claimedAt: Date.now(),
    });
    try {
      expect((await exec("scratch")).status).toBe(200);
    } finally {
      getSandboxReservationRecordMock.mockResolvedValue(RESERVED);
    }
  });

  it("refuses an exec for a workspace whose sandbox ended, as a new one would not have its files", async () => {
    const workspace = "fs-0123456789abcdef0123456789abcdef01234567";
    try {
      for (const reserved of [{ ...RESERVED, externalId: "sbx_gone" }, null]) {
        getSandboxReservationRecordMock.mockResolvedValue(reserved);
        const response = await exec(`${workspace}@sb_1`);

        expect(await responseJson(response)).toMatchObject({
          error: { message: expect.stringContaining("agent's next use") },
        });
        expect(response.status).toBe(409);
      }
      // The config stopped being persistent, so a command gets a sandbox of its own.
      const ephemeral = await exec(`${workspace}@sb_1`, {}, false);
      expect(ephemeral.status).toBe(409);
      expect(
        fetchCalls.some(
          (call) => call.method === "POST" && call.path === "/v1/sandboxes",
        ),
      ).toBe(false);
      // Kept, so the sweep that ends expired reservations still finds it.
      expect(deleteSandboxInstanceMock).not.toHaveBeenCalled();

      // A sandbox of no workspace holds nothing a new one lacks.
      expect((await exec("scratch")).status).toBe(200);
    } finally {
      getSandboxReservationRecordMock.mockResolvedValue(RESERVED);
    }
  });

  it("says when an exec ran out of time", async () => {
    const run = spyOn(
      WorkdirSandboxExecutor.prototype,
      "run",
    ).mockResolvedValue({
      ok: false,
      runtime: "bash",
      exitCode: null,
      stdout: "",
      stderr: "half a line",
      durationMs: 1000,
      truncated: false,
      timedOut: true,
      provider: "sandbox",
    });
    try {
      expect(
        await responseJson(await exec("scratch", { timeoutSeconds: 1 })),
      ).toMatchObject({
        exitCode: null,
        stderr: "half a line\n[timed out after 1s]\n",
      });
    } finally {
      run.mockRestore();
    }
  });

  it("runs exec on the account's own workdir whatever the budget", async () => {
    process.env.SERVICE_AUTH_SECRET = "service-secret";
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    budgetUsedPercent = 100;
    const reservationKey = "fs-0123456789abcdef0123456789abcdef01234567";
    const created = await seedSandbox({
      provider: "sandbox",
      persistent: true,
      options: {
        reservationKey: reservationKey,
        workdirUrl: "https://workdir.example.com",
        apiKey: "own-key",
      },
    });

    const response = await handler(
      createEvent(
        "POST",
        `/v1/sandboxes/${created.sandboxId}/exec`,
        { authorization: "Bearer service-secret", "x-account-id": ACCOUNT_ID },
        { reservationKey: reservationKey, code: "exit 7" },
      ),
    );

    expect(response.status).toBe(200);
  });

  it("seals a host-minted workdir PTY token, never the API key, into the terminal ticket", async () => {
    process.env.SERVICE_AUTH_SECRET = "service-secret";
    process.env.TERMINAL_TICKET_SECRET = "terminal-secret";
    process.env.WORKDIR_URL = "https://workdir.example.com";
    process.env.WORKDIR_API_KEY = "tenant-key";
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const reservationKey = "fs-0123456789abcdef0123456789abcdef01234567";
    const created = await seedSandbox({
      provider: "sandbox",
      persistent: true,
      options: { reservationKey: reservationKey },
    });

    const response = await workdirTerminal(created.sandboxId, reservationKey);

    expect(response.status).toBe(200);
    const body = (await responseJson(response)) as {
      token: string;
      expiresAt: number;
      websocketPath: string;
    };
    expect(body.websocketPath).toBe(TERMINAL_WEBSOCKET_PATH);
    // The host answers 2099; the ticket keeps its own two minutes.
    expect(body.expiresAt).toBeGreaterThan(Date.now());
    expect(body.expiresAt).toBeLessThanOrEqual(Date.now() + 120_000);
    expect(openTerminalTicket(body.token, "service-secret")).toBeNull();
    const ticket = openTerminalTicket(body.token, "terminal-secret");
    expect(ticket).toMatchObject({
      url: "wss://workdir.example.com/v1/sandboxes/sbx_handler/pty",
      authorization: `Bearer ${PTY_TOKEN}`,
      accountId: ACCOUNT_ID,
    });
    expect(JSON.stringify(ticket)).not.toContain("tenant-key");
    expect(ptyTokenAuthorizations).toEqual(["Bearer tenant-key"]);
  });

  it("asks an account's own workdir host for the PTY token with its own key", async () => {
    process.env.SERVICE_AUTH_SECRET = "service-secret";
    process.env.TERMINAL_TICKET_SECRET = "terminal-secret";
    process.env.WORKDIR_API_KEY = "platform-key";
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const reservationKey = "fs-0123456789abcdef0123456789abcdef01234567";
    const created = await seedSandbox({
      provider: "sandbox",
      persistent: true,
      options: {
        reservationKey: reservationKey,
        workdirUrl: "https://own-workdir.example.com",
        apiKey: "own-key",
      },
    });

    const response = await workdirTerminal(created.sandboxId, reservationKey);

    expect(response.status).toBe(200);
    const { token } = (await responseJson(response)) as { token: string };
    expect(openTerminalTicket(token, "terminal-secret")).toMatchObject({
      url: "wss://own-workdir.example.com/v1/sandboxes/sbx_handler/pty",
      authorization: `Bearer ${PTY_TOKEN}`,
      customHost: true,
    });
    expect(ptyTokenAuthorizations).toEqual(["Bearer own-key"]);
    expect(ptyTokenRedirects).toEqual(["manual"]);
  });

  it("refuses the terminal when the workdir host redirects the token request", async () => {
    process.env.SERVICE_AUTH_SECRET = "service-secret";
    process.env.TERMINAL_TICKET_SECRET = "terminal-secret";
    process.env.WORKDIR_URL = "https://workdir.example.com";
    process.env.WORKDIR_API_KEY = "tenant-key";
    globalThis.fetch = (async (
      url: string | URL,
      init?: RequestInit,
    ): Promise<Response> =>
      String(url).endsWith("/pty-token")
        ? new Response(null, {
            status: 307,
            headers: { location: "http://10.0.0.1/" },
          })
        : fetchMock(url, init)) as unknown as typeof fetch;
    const reservationKey = "fs-0123456789abcdef0123456789abcdef01234567";
    const created = await seedSandbox({
      provider: "sandbox",
      persistent: true,
      options: { reservationKey: reservationKey },
    });

    const response = await workdirTerminal(created.sandboxId, reservationKey);

    expect(response.status).toBe(409);
    const text = JSON.stringify(await responseJson(response));
    expect(text).toContain(
      "answered the terminal token request with a redirect",
    );
    expect(text).not.toContain("tenant-key");
  });

  it("refuses the terminal with an update hint when the workdir host cannot mint tokens", async () => {
    process.env.SERVICE_AUTH_SECRET = "service-secret";
    process.env.TERMINAL_TICKET_SECRET = "terminal-secret";
    process.env.WORKDIR_URL = "https://workdir.example.com";
    process.env.WORKDIR_API_KEY = "tenant-key";
    globalThis.fetch = (async (
      url: string | URL,
      init?: RequestInit,
    ): Promise<Response> =>
      String(url).endsWith("/pty-token")
        ? Response.json(
            { error: { code: "not_found", message: "route not found" } },
            { status: 404 },
          )
        : fetchMock(url, init)) as unknown as typeof fetch;
    const reservationKey = "fs-0123456789abcdef0123456789abcdef01234567";
    const created = await seedSandbox({
      provider: "sandbox",
      persistent: true,
      options: { reservationKey: reservationKey },
    });

    const response = await workdirTerminal(created.sandboxId, reservationKey);

    expect(response.status).toBe(409);
    const text = JSON.stringify(await responseJson(response));
    expect(text).toContain("update the workdir host");
    expect(text).not.toContain("tenant-key");
  });

  it("answers 404 and asks for no token when the workdir host no longer has the sandbox", async () => {
    process.env.SERVICE_AUTH_SECRET = "service-secret";
    process.env.TERMINAL_TICKET_SECRET = "terminal-secret";
    process.env.WORKDIR_URL = "https://workdir.example.com";
    process.env.WORKDIR_API_KEY = "tenant-key";
    globalThis.fetch = (async (
      url: string | URL,
      init?: RequestInit,
    ): Promise<Response> =>
      new URL(String(url)).pathname === "/v1/sandboxes/sbx_handler" &&
      (init?.method ?? "GET") === "GET"
        ? Response.json({ id: "sbx_handler", state: "deleted", image: "base" })
        : fetchMock(url, init)) as unknown as typeof fetch;
    const reservationKey = "fs-0123456789abcdef0123456789abcdef01234567";
    const created = await seedSandbox({
      provider: "sandbox",
      persistent: true,
      options: { reservationKey: reservationKey },
    });

    const response = await workdirTerminal(created.sandboxId, reservationKey);

    expect(response.status).toBe(404);
    const text = JSON.stringify(await responseJson(response));
    expect(text).toContain("no longer exists");
    expect(ptyTokenAuthorizations).toEqual([]);
  });

  it("mints a sealed terminal ticket that targets the MicroVM native shell", async () => {
    process.env.SERVICE_AUTH_SECRET = "service-secret";
    process.env.TERMINAL_TICKET_SECRET = "terminal-secret";
    const reservationKey = "fs-0123456789abcdef0123456789abcdef01234567";
    const created = await seedSandbox({
      provider: "lambda",
      persistent: true,
      options: { reservationKey: reservationKey },
    });

    const response = await handler(
      createEvent(
        "POST",
        `/v1/sandboxes/${created.sandboxId}/terminal`,
        { authorization: "Bearer service-secret", "x-account-id": ACCOUNT_ID },
        { reservationKey: reservationKey },
      ),
    );

    expect(response.status).toBe(200);
    const body = (await responseJson(response)) as {
      token: string;
      expiresAt: number;
      websocketPath: string;
    };
    expect(body.websocketPath).toBe(TERMINAL_WEBSOCKET_PATH);
    expect(openTerminalTicket(body.token, "terminal-secret")).toMatchObject({
      url: "wss://sbx-handler.lambda-microvm.eu-west-1.on.aws",
      authorization: "jwe-shell-token",
      authorizationHeader: "X-aws-proxy-auth",
      accountId: ACCOUNT_ID,
    });
  });

  it("maps MicroVM shell-token failures to a re-reserve hint", async () => {
    process.env.SERVICE_AUTH_SECRET = "service-secret";
    microvmShellTokenError =
      "MicroVM must have been run with the SHELL_INGRESS network connector attached";
    const reservationKey = "fs-0123456789abcdef0123456789abcdef01234567";
    const created = await seedSandbox({
      provider: "lambda",
      persistent: true,
      options: { reservationKey: reservationKey },
    });

    const response = await handler(
      createEvent(
        "POST",
        `/v1/sandboxes/${created.sandboxId}/terminal`,
        { authorization: "Bearer service-secret", "x-account-id": ACCOUNT_ID },
        { reservationKey: reservationKey },
      ),
    );

    expect(response.status).toBe(409);
    expect(
      String(
        ((await responseJson(response)) as { error: { message: string } }).error
          .message,
      ),
    ).toContain("terminate and re-reserve");
  });

  it("mints a sealed terminal ticket for a running Cloudflare Container and refuses a stopped one", async () => {
    process.env.SERVICE_AUTH_SECRET = "service-secret";
    process.env.TERMINAL_TICKET_SECRET = "terminal-secret";
    process.env.CLOUDFLARE_SANDBOX_URL = "https://bridge.example.com";
    process.env.CLOUDFLARE_SANDBOX_API_KEY = "bridge-key";
    let running = true;
    globalThis.fetch = (async (): Promise<Response> =>
      Response.json({ running: running })) as unknown as typeof fetch;
    const reservationKey = "fs-0123456789abcdef0123456789abcdef01234567";
    const created = await seedSandbox({
      provider: "cloudflare",
      persistent: true,
      options: { reservationKey: reservationKey },
    });
    const terminal = (): Promise<Response> =>
      handler(
        createEvent(
          "POST",
          `/v1/sandboxes/${created.sandboxId}/terminal`,
          {
            authorization: "Bearer service-secret",
            "x-account-id": ACCOUNT_ID,
          },
          { reservationKey: reservationKey },
        ),
      );
    try {
      const response = await terminal();
      expect(response.status).toBe(200);
      const body = (await responseJson(response)) as {
        token: string;
        expiresAt: number;
      };
      expect(body.token).not.toContain("bridge-key");
      const ticket = openTerminalTicket(body.token, "terminal-secret");
      expect(ticket!.expiresAt).toBe(body.expiresAt);
      expect(
        await verifyTerminalToken(
          "bridge-key",
          ticket!.authorization.replace(/^Bearer /, ""),
          "sbx_handler",
          ticket!.expiresAt - 1,
        ),
      ).toBe(true);
      expect(ticket).toMatchObject({
        url: "wss://bridge.example.com/v1/sandboxes/sbx_handler/terminal?name=persistent",
        accountId: ACCOUNT_ID,
      });
      const bearer = ticket!.authorization.replace(/^Bearer /, "");
      expect(bearer).not.toContain("bridge-key");
      expect(
        await verifyTerminalToken(
          "bridge-key",
          bearer,
          "sbx_handler",
          Date.now(),
        ),
      ).toBe(true);
      expect(
        await verifyTerminalToken(
          "bridge-key",
          bearer,
          "sbx_other",
          Date.now(),
        ),
      ).toBe(false);
      expect(
        await verifyTerminalToken(
          "bridge-key",
          bearer,
          "sbx_handler",
          ticket!.expiresAt,
        ),
      ).toBe(false);
      expect(
        await verifyTerminalToken("", bearer, "sbx_handler", Date.now()),
      ).toBe(false);

      running = false;
      const stopped = await terminal();
      expect(stopped.status).toBe(409);
      expect(
        String(
          ((await responseJson(stopped)) as { error: { message: string } })
            .error.message,
        ),
      ).toContain("run a command to start it");
    } finally {
      delete process.env.CLOUDFLARE_SANDBOX_URL;
      delete process.env.CLOUDFLARE_SANDBOX_API_KEY;
    }
  });

  it("refuses terminal tickets for providers without an in-guest PTY", async () => {
    process.env.SERVICE_AUTH_SECRET = "service-secret";
    const reservationKey = "fs-0123456789abcdef0123456789abcdef01234567";
    const created = await seedSandbox({
      provider: "e2b",
      persistent: true,
      network: { mode: "allow-all" },
      options: { reservationKey: reservationKey },
    });

    const response = await handler(
      createEvent(
        "POST",
        `/v1/sandboxes/${created.sandboxId}/terminal`,
        { authorization: "Bearer service-secret", "x-account-id": ACCOUNT_ID },
        { reservationKey: reservationKey },
      ),
    );

    expect(response.status).toBe(409);
    expect(
      String(
        ((await responseJson(response)) as { error: { message: string } }).error
          .message,
      ),
    ).toContain("does not support a live terminal");
  });
});

async function seedSandbox(
  config: SandboxConfig,
): Promise<SandboxConfigRecord> {
  const storage = createFakeStorage() as {
    sandboxConfigs: {
      create(accountId: string, input: unknown): Promise<SandboxConfigRecord>;
    };
  };
  setStorageForTests(storage as never);

  return await storage.sandboxConfigs.create(ACCOUNT_ID, {
    name: "persistent",
    config: config,
  });
}

function workdirTerminal(
  sandboxId: string,
  reservationKey: string,
): Promise<Response> {
  return handler(
    createEvent(
      "POST",
      `/v1/sandboxes/${sandboxId}/terminal`,
      { authorization: "Bearer service-secret", "x-account-id": ACCOUNT_ID },
      { reservationKey: reservationKey },
    ),
  );
}

function fetchResponse(payload: unknown, status = 200): Response {
  return Response.json(payload, { status: status });
}

function fakeAccount(): {
  accountId: string;
  username: string;
  secretHash: string;
  status: "active";
  createdAt: string;
  updatedAt: string;
} {
  return {
    accountId: ACCOUNT_ID,
    username: "company-a",
    secretHash: "hash",
    status: "active" as const,
    createdAt: "2026-05-01T00:00:00.000Z",
    updatedAt: "2026-05-01T00:00:00.000Z",
  };
}

function createFakeStorage() {
  const sandboxes = new Map<string, SandboxConfigRecord>();
  const workspaces = new Map<string, WorkspaceConfigRecord>();
  let counter = 0;
  const stamp = "2026-05-01T00:00:00.000Z";

  return {
    accounts: {
      getById: async function () {
        return fakeAccount();
      },
      getBySecretHash: async function () {
        return fakeAccount();
      },
      list: async function () {
        return [fakeAccount()];
      },
      create: async function () {
        return { account: fakeAccount(), secret: "bask_fake" };
      },
      update: async function () {
        return fakeAccount();
      },
      rotateSecret: async function () {
        return { account: fakeAccount(), secret: "bask_fake" };
      },
      remove: async function () {
        return true;
      },
    },
    agents: {} as never,
    agentDeployments: {
      getByApiKeyHash: async function () {
        return null;
      },
    },
    budgets: {
      get: async function (): Promise<BudgetStatus> {
        return {
          enforced: true,
          extraUsage: "off",
          plan: "free",
          month: "2026-09",
          usedPercent: budgetUsedPercent,
          shares: {
            sandboxHours: 0,
            hostedMcpHours: 0,
            storageGb: 0,
            egressGb: 0,
          },
          runsPerMinute: 600,
          warned: false,
        };
      },
    },
    crons: {} as never,
    sandboxConfigs: {
      getById: async function (_accountId: string, id: string) {
        return sandboxes.get(id) ?? null;
      },
      list: async function () {
        return [...sandboxes.values()];
      },
      create: async function (accountId: string, input: unknown) {
        const n = normalizeCreateSandboxConfigInput(input as never);
        const sandboxId = `sb_${++counter}`;
        const record: SandboxConfigRecord = {
          accountId: accountId,
          sandboxId: sandboxId,
          name: n.name,
          ...(n.description ? { description: n.description } : {}),
          config: n.config,
          createdAt: stamp,
          updatedAt: stamp,
        };
        sandboxes.set(sandboxId, record);

        return record;
      },
      update: async function (_accountId: string, id: string, patch: unknown) {
        const existing = sandboxes.get(id);
        if (!existing) return null;
        const n = normalizeUpdateSandboxConfigInput(
          existing.config,
          patch as never,
        );
        const record: SandboxConfigRecord = {
          ...existing,
          config: n.config,
          updatedAt: stamp,
        };
        if (n.name !== undefined) record.name = n.name;
        if (n.description === null) delete record.description;
        else if (n.description !== undefined)
          record.description = n.description;
        sandboxes.set(id, record);

        return record;
      },
      remove: async function (_accountId: string, id: string) {
        return sandboxes.delete(id);
      },
      removeAllForAccount: async function () {
        const n = sandboxes.size;
        sandboxes.clear();

        return n;
      },
    },
    workspaceConfigs: {
      getById: async function (_accountId: string, id: string) {
        return workspaces.get(id) ?? null;
      },
      list: async function () {
        return [...workspaces.values()];
      },
      create: async function (accountId: string, input: unknown) {
        const n = normalizeCreateWorkspaceConfigInput(input as never);
        const workspaceId = `ws_${++counter}`;
        const record: WorkspaceConfigRecord = {
          accountId: accountId,
          workspaceId: workspaceId,
          name: n.name,
          ...(n.description ? { description: n.description } : {}),
          config: n.config,
          fence: 0,
          createdAt: stamp,
          updatedAt: stamp,
        };
        workspaces.set(workspaceId, record);

        return record;
      },
      update: async function (_accountId: string, id: string, patch: unknown) {
        const existing = workspaces.get(id);
        if (!existing) return null;
        const n = normalizeUpdateWorkspaceConfigInput(
          existing.config,
          patch as never,
        );
        const record: WorkspaceConfigRecord = {
          ...existing,
          config: n.config,
          updatedAt: stamp,
        };
        if (n.name !== undefined) record.name = n.name;
        if (n.description === null) delete record.description;
        else if (n.description !== undefined)
          record.description = n.description;
        workspaces.set(id, record);

        return record;
      },
      remove: async function (_accountId: string, id: string) {
        return workspaces.delete(id);
      },
      removeAllForAccount: async function () {
        const n = workspaces.size;
        workspaces.clear();

        return n;
      },
    },
  } as never;
}

/** An exec on a new persistent sandbox of the platform's workdir. */
async function exec(
  reservationKey: string,
  input: Record<string, unknown> = {},
  persistent = true,
): Promise<Response> {
  process.env.SERVICE_AUTH_SECRET = "service-secret";
  process.env.WORKDIR_URL = "https://workdir.example.com";
  process.env.WORKDIR_API_KEY = "tenant-key";
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  const created = await seedSandbox({
    provider: "sandbox",
    persistent: persistent,
    options: { reservationKey: reservationKey },
  });

  return await handler(
    createEvent(
      "POST",
      `/v1/sandboxes/${created.sandboxId}/exec`,
      { authorization: "Bearer service-secret", "x-account-id": ACCOUNT_ID },
      { reservationKey: reservationKey, code: "exit 7", ...input },
    ),
  );
}

function createEvent(
  method: string,
  rawPath: string,
  headers: Record<string, string> = {},
  body?: unknown,
): ReturnType<typeof coreRequest> {
  return coreRequest(method, rawPath, headers, body);
}
