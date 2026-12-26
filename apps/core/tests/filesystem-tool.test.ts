import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from "bun:test";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ToolApprovalStatus } from "ai";
import {
  formatRunText,
  type SandboxToolContext,
} from "../src/harness/tools/filesystem-utils.ts";
import type { SandboxStandIn } from "../src/harness/tools/sandbox-stand-in.ts";
import * as fileSystemMounts from "../src/harness/sandbox/file-system-mount.ts";
import { runtime } from "../src/shared/convex/runtime.ts";
import {
  guestSession,
  sessionStdout,
  startFakeFileSystem,
  type FakeFileSystem,
} from "./helpers/file-system.ts";
import type { SandboxControlPlane } from "../src/shared/sandbox-sizes.ts";
import type {
  ResolvedAgentSandbox,
  WorkspaceSandboxConfig,
} from "../src/shared/workspaces.ts";

const ORIGINAL_ENV = { ...process.env };
const ORIGINAL_FETCH = globalThis.fetch;
const ORIGINAL_RUNTIME_QUERY = runtime.query.bind(runtime);
const ORIGINAL_RUNTIME_MUTATE = runtime.mutate.bind(runtime);

const microvmSendMock = mock(async (command: { _type?: string }) => {
  switch (command?._type) {
    case "RunMicrovm":
      return {
        microvmId: "microvm-1",
        endpoint: "microvm-1.lambda-microvm.us-east-1.on.aws",
        state: "PENDING",
      };
    case "CreateMicrovmAuthToken":
      return { authToken: { "X-aws-proxy-auth": "proxy-token" } };
    default:
      return {};
  }
});
const microvmFetchResponse = async (
  url: string,
  init: { body: string },
): Promise<Response> => {
  const payload = JSON.parse(init.body);

  return new Response(
    JSON.stringify({
      ok: true,
      runtime: payload.runtime,
      exit_code: 0,
      timed_out: false,
      duration_ms: 8,
      stdout: `shell:${payload.code}`,
      stderr: "",
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
};
const microvmFetchMock = mock(microvmFetchResponse);
interface SandboxExecPayload {
  code: string;
  [field: string]: unknown;
}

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
  CreateMicrovmShellAuthTokenCommand: microvmCommand(
    "CreateMicrovmShellAuthToken",
  ),
  TerminateMicrovmCommand: microvmCommand("TerminateMicrovm"),
  GetMicrovmCommand: microvmCommand("GetMicrovm"),
  SuspendMicrovmCommand: microvmCommand("SuspendMicrovm"),
  ResumeMicrovmCommand: microvmCommand("ResumeMicrovm"),
  CreateMicrovmImageCommand: microvmCommand("CreateMicrovmImage"),
  GetMicrovmImageCommand: microvmCommand("GetMicrovmImage"),
  GetMicrovmImageVersionCommand: microvmCommand("GetMicrovmImageVersion"),
}));

// Owned here so other files mocking this module process-wide cannot change it by load order.
const getSandboxExternalIdMock = mock(
  async (_provider: string, _key: string): Promise<string | null> => null,
);

await mock.module("../src/harness/sandbox/instance-store.ts", () => ({
  getSandboxReleaseTarget: mock(async () => ({
    externalId: null,
    instance: null,
  })),
  getSandboxExternalId: getSandboxExternalIdMock,
  getSandboxReservationRecord: mock(
    async (): Promise<{ externalId: string; claimedAt: number } | null> => null,
  ),
  claimSandboxInstance: mock(async (): Promise<boolean> => true),
  saveSandboxInstance: mock(async (): Promise<void> => {}),
  deleteSandboxInstance: mock(async (): Promise<void> => {}),
}));

const readS3TextMock = mock(async (_bucket: string, _key: string) => "");
const listS3PrefixMock = mock(
  async (_bucket: string, _prefix: string) =>
    [] as Array<{ key: string; lastModified?: string }>,
);

// The real module underneath, so a new s3.ts export never breaks this file run alone.
const realS3 = { ...(await import("../src/shared/s3.ts")) };

await mock.module("../src/shared/s3.ts", () => ({
  ...realS3,
  readS3Text: readS3TextMock,
  listS3Prefix: listS3PrefixMock,
  isMissingS3Error: (error: unknown) =>
    Boolean(
      error &&
      typeof error === "object" &&
      (error as { name?: string }).name === "NoSuchKey",
    ),
  readS3Bytes: mock(async () => new Uint8Array()),
  writeS3Object: mock(async () => 0),
  s3ObjectExists: mock(async () => true),
  deleteS3Object: mock(async () => {}),
  deleteS3Prefix: mock(async () => 0),
  copyS3Object: mock(async () => {}),
  ensureS3DirectoryMarkers: mock(async () => {}),
  getS3ObjectUrl: mock(async () => "https://example.test/signed"),
  headS3Object: mock(async () => null),
}));

function microvmExecResponse(stdout: string): Response {
  return Response.json({
    ok: true,
    runtime: "bash",
    exit_code: 0,
    timed_out: false,
    duration_ms: 1,
    stdout: stdout,
    stderr: "",
  });
}

let fileSystem: FakeFileSystem;
let revokeSpy: ReturnType<
  typeof spyOn<typeof fileSystemMounts, "revokeSandboxTokens">
>;

beforeEach(() => {
  fileSystem = startFakeFileSystem();
  // An ephemeral VM's revoke runs after the call; sandbox-executor tests cover it.
  revokeSpy = spyOn(
    fileSystemMounts,
    "revokeSandboxTokens",
  ).mockResolvedValue();
  process.env.AWS_REGION = "us-east-1";
  process.env.MICROVM_IMAGE_IDENTIFIER =
    "arn:aws:lambda:us-east-1:123456789012:microvm-image:sandbox";
  process.env.MICROVM_EGRESS_NETWORK_CONNECTOR_ARN =
    "arn:aws:lambda:us-east-1:123456789012:network-connector:vpc-egress";
  // File server calls go to the fake file server, and the end of the VM's mounts is answered here,
  // so the mock's queued answers are the commands' alone.
  globalThis.fetch = (async (url: string, init: { body: string }) => {
    if (url.startsWith(process.env.FILE_SYSTEM_URL ?? "-"))
      return await ORIGINAL_FETCH(url, init);
    const ended = sessionStdout(guestSession(url, init.body));

    return ended
      ? microvmExecResponse(ended)
      : await microvmFetchMock(url, init);
  }) as unknown as typeof fetch;
  // No reservation yet and the claim is won, so a persistent run reaches the VM.
  runtime.query = (async () => null) as typeof runtime.query;
  runtime.mutate = (async () => true) as typeof runtime.mutate;
  microvmSendMock.mockClear();
  microvmFetchMock.mockClear();
  readS3TextMock.mockClear();
  listS3PrefixMock.mockClear();
});

afterEach(() => {
  revokeSpy.mockRestore();
  fileSystem.stop();
  process.env = { ...ORIGINAL_ENV };
  globalThis.fetch = ORIGINAL_FETCH;
  runtime.query = ORIGINAL_RUNTIME_QUERY;
  runtime.mutate = ORIGINAL_RUNTIME_MUTATE;
});

const NS = "fs-0123456789abcdef0123456789abcdef01234567";

function workspaceCtx(sandboxOverrides: Record<string, unknown> = {}) {
  return {
    workspaces: [
      {
        name: "notes",
        workspaceId: "ws_a",
        namespace: NS,
        config: { storage: { provider: "s3" } },
        sandbox: {
          provider: "lambda",
          network: { mode: "allow-all" },
          ...sandboxOverrides,
        },
      },
    ],
  } as never;
}

function statelessCtx(): SandboxToolContext {
  return {
    workspaces: [],
    sandboxes: [
      {
        name: "own-sandbox",
        sandbox: {
          provider: "lambda",
          network: { mode: "allow-all" },
          permissionMode: "ask",
        },
      },
    ],
  };
}

function ownSandboxCtx(
  sandboxOverrides: Partial<WorkspaceSandboxConfig> = {},
): SandboxToolContext {
  const sandbox: WorkspaceSandboxConfig = {
    provider: "lambda",
    network: { mode: "allow-all" },
    controlPlane: controlPlane("sb_own", "own-sandbox"),
    ...sandboxOverrides,
  };

  return {
    workspaces: [
      {
        name: "notes",
        workspaceId: "ws_a",
        namespace: NS,
        config: { storage: { provider: "s3" } },
        sandbox: sandbox,
      },
    ],
    sandboxes: [
      {
        name: "own-sandbox",
        sandbox: { permissionMode: "ask", ...sandbox },
      },
    ],
  };
}

function borrowedSandboxCtx(
  sandboxOverrides: Partial<WorkspaceSandboxConfig> = {},
  ownOverrides: Partial<WorkspaceSandboxConfig> = {},
): SandboxToolContext {
  return {
    workspaces: [
      {
        name: "notes",
        workspaceId: "ws_a",
        namespace: NS,
        config: { storage: { provider: "s3" } },
        sandbox: {
          provider: "lambda",
          network: { mode: "allow-all" },
          controlPlane: controlPlane("sb_borrowed", "borrowed-sandbox"),
          ...sandboxOverrides,
        },
      },
    ],
    sandboxes: [
      {
        name: "own-sandbox",
        sandbox: {
          provider: "lambda",
          network: { mode: "allow-all" },
          controlPlane: controlPlane("sb_own", "own-sandbox"),
          permissionMode: "ask",
          ...ownOverrides,
        },
      },
    ],
  };
}

function browserSandbox(
  overrides: Partial<WorkspaceSandboxConfig> = {},
): ResolvedAgentSandbox {
  return {
    name: "browser-sandbox",
    description: "Headless Chromium.",
    sandbox: {
      provider: "lambda",
      network: { mode: "allow-all" },
      snapshot: "arn:aws:lambda:us-east-1:123456789012:microvm-image:browser",
      controlPlane: controlPlane("sb_browser", "browser-sandbox"),
      ...overrides,
    },
  };
}

function extraSandboxCtx(
  extraOverrides: Partial<WorkspaceSandboxConfig> = {},
): SandboxToolContext {
  return {
    workspaces: [],
    sandboxes: [
      {
        name: "own-sandbox",
        sandbox: {
          provider: "lambda",
          network: { mode: "allow-all" },
          controlPlane: controlPlane("sb_own", "own-sandbox"),
          permissionMode: "ask",
        },
      },
      browserSandbox(extraOverrides),
    ],
  };
}

function controlPlane(
  sandboxConfigId: string,
  name: string,
): SandboxControlPlane {
  return {
    accountId: "acct_1",
    sandboxConfigId: sandboxConfigId,
    name: name,
    specs: { vcpu: 2, memoryMb: 2048, storageGb: 10 },
  };
}

// No sandbox: read and glob are answered by the file server API.
function readonlyCtx() {
  return {
    workspaces: [
      {
        name: "ro",
        workspaceId: "ws_ro",
        namespace: NS,
        config: { storage: { provider: "s3" } },
      },
    ],
  } as never;
}

async function approvalStatus(
  toolName: string,
  input: Record<string, unknown>,
  ctx: SandboxToolContext,
): Promise<ToolApprovalStatus> {
  const { compatibilityApprovalStatus } =
    await import("../src/harness/policy.ts");

  return compatibilityApprovalStatus(toolName, input, {
    configuredApprovals: new Map(),
    workspaces: ctx.workspaces,
    sandboxes: ctx.sandboxes,
  });
}

// The command itself, not the mount check before it or the flush after it.
function lastSandboxExec(): { payload: SandboxExecPayload } {
  return { payload: sandboxExecPayloads().at(-1)! };
}

function sandboxExecPayloads(): SandboxExecPayload[] {
  return microvmFetchMock.mock.calls
    .map((call) => (call[1] as { body?: string } | undefined)?.body)
    .filter((body): body is string => typeof body === "string")
    .map((body) => JSON.parse(body))
    .filter(
      (payload) =>
        typeof payload.code !== "string" ||
        !payload.code.includes("mountpoint -q "),
    );
}

function microvmCommandsOfType(type: string): unknown[] {
  return microvmSendMock.mock.calls
    .map((call) => call[0] as { _type?: string })
    .filter((command) => command?._type === type);
}

async function tool(
  name: "bash" | "read" | "write" | "edit" | "glob" | "grep",
  ctx: SandboxToolContext,
): Promise<{
  description: string;
  inputSchema: unknown;
  execute(input: Record<string, unknown>): Promise<string>;
}> {
  const mod = await import(`../src/harness/tools/${name}.tool.ts`);

  return mod.default(ctx)[name.replace("-", "_")] as {
    description: string;
    inputSchema: unknown;
    execute(input: Record<string, unknown>): Promise<string>;
  };
}

describe("sandbox tool set", () => {
  it("bash routes to the mounted internet function when a workspace is attached", async () => {
    const bash = await tool("bash", workspaceCtx());
    const result = await bash.execute({ command: "echo hi" });
    expect(result).toBe("shell:echo hi");
    expect(lastSandboxExec()).toMatchObject({
      payload: {
        runtime: "bash",
        namespace: NS,
        code: "echo hi",
        workspace_root: "/mnt/workspaces",
      },
    });
  });

  it.each([
    [{ exit_code: 1, stdout: "", stderr: "" }, "[exit code 1]"],
    [
      { exit_code: 2, stdout: "", stderr: "ls: nope" },
      "ls: nope\n[exit code 2]",
    ],
  ])("bash reports a failed run %#", async (response, expected) => {
    microvmFetchMock.mockImplementationOnce(microvmFetchResponse);
    microvmFetchMock.mockImplementationOnce(
      async (_url: string, init: { body: string }) => {
        const payload = JSON.parse(init.body);

        return new Response(
          JSON.stringify({
            ok: false,
            runtime: payload.runtime,
            timed_out: false,
            duration_ms: 8,
            ...response,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );
    const bash = await tool("bash", workspaceCtx());

    expect(await bash.execute({ command: "test -f missing" })).toBe(expected);
  });

  it("bash fails a timed-out call the same way whether the guest or core stopped it", async () => {
    const limit =
      "[timed out after 30s, the per-call limit; any output past it is lost]";
    microvmFetchMock.mockImplementationOnce(microvmFetchResponse);
    microvmFetchMock.mockImplementationOnce(async (): Promise<Response> =>
      Response.json({
        ok: false,
        runtime: "bash",
        exit_code: null,
        timed_out: true,
        duration_ms: 60_000,
        stdout: "partial\n",
        stderr: "",
      }),
    );
    const bash = await tool("bash", workspaceCtx());
    await expect(bash.execute({ command: "sleep 99" })).rejects.toThrow(
      `partial\n${limit}`,
    );

    microvmFetchMock.mockImplementationOnce(microvmFetchResponse);
    microvmFetchMock.mockImplementationOnce(async (): Promise<Response> => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    });
    await expect(bash.execute({ command: "sleep 99" })).rejects.toThrow(
      `no answer from the sandbox in time; the command may still be running there\n${limit}`,
    );
  });

  it("a write or an edit cut off in time may still be saved, and says so", async () => {
    for (const [name, input] of [
      ["write", { file_path: "a.txt", content: "a" }],
      ["edit", { file_path: "a.txt", old_string: "a", new_string: "b" }],
    ] as const) {
      microvmFetchMock.mockImplementationOnce(microvmFetchResponse);
      microvmFetchMock.mockImplementationOnce(async (): Promise<Response> =>
        Response.json({
          ok: false,
          runtime: "bash",
          exit_code: null,
          timed_out: true,
          duration_ms: 60_000,
          stdout: "",
          stderr: "",
        }),
      );
      await expect(
        (await tool(name, workspaceCtx())).execute(input),
      ).rejects.toThrow(
        `[timed out: the ${name} may still be saved; read the file before you try again]`,
      );
    }
  });

  it("bash states the per-call limit, and no rename limit on a file system workspace", async () => {
    const bash = await tool("bash", workspaceCtx());
    expect(bash.description).toContain("Each call is limited to 30s");
    expect(bash.description).not.toContain("sed -i");
    const stateless = await tool("bash", statelessCtx());
    expect(stateless.description).toContain("Each call is limited to 30s");
    expect(stateless.description).not.toContain("sed -i");
  });

  it("bash pty:true attaches the command to a real guest pseudo-terminal", async () => {
    const bash = await tool("bash", workspaceCtx());
    await bash.execute({ command: "echo hi", pty: true });
    expect(lastSandboxExec().payload.code).toBe(
      "script -qec 'echo hi' /dev/null",
    );
  });

  it("runs a stateless MicroVM (no namespace) when no workspace is attached", async () => {
    const bash = await tool("bash", statelessCtx());
    await bash.execute({ command: "echo hi" });
    expect(lastSandboxExec().payload.namespace).toBeUndefined();
  });

  it("bash treats sandbox setup failures as failed tool calls", async () => {
    microvmFetchMock.mockImplementationOnce(microvmFetchResponse);
    microvmFetchMock.mockImplementationOnce(
      async (_url: string, init: { body: string }) => {
        const payload = JSON.parse(init.body);

        return new Response(
          JSON.stringify({
            ok: false,
            runtime: payload.runtime,
            exit_code: null,
            timed_out: false,
            duration_ms: 8,
            stdout: "",
            stderr: "invalid namespace: must match fs-[a-f0-9]{40}",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );
    const bash = await tool("bash", workspaceCtx());

    await expect(bash.execute({ command: "pwd" })).rejects.toThrow(
      "Sandbox setup failed: invalid namespace",
    );
  });

  it("prefixes a fatal setup failure once, not once per catch", async () => {
    microvmFetchMock.mockImplementationOnce(microvmFetchResponse);
    microvmFetchMock.mockImplementationOnce(
      async (_url: string, init: { body: string }) => {
        const payload = JSON.parse(init.body);

        return new Response(
          JSON.stringify({
            ok: false,
            runtime: payload.runtime,
            exit_code: null,
            timed_out: false,
            duration_ms: 8,
            stdout: "",
            stderr: "invalid namespace: must match fs-[a-f0-9]{40}",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );
    const write = await tool("write", workspaceCtx());

    const message = await write
      .execute({
        file_path: "notes.txt",
        content: "hi",
      })
      .then(
        () => "",
        (error: Error) => error.message,
      );

    expect(message).toContain("invalid namespace");
    expect(message.split("Sandbox setup failed:").length - 1).toBe(1);
  });

  it("mounts the workspace regardless of the deny-all network mode", async () => {
    const bash = await tool(
      "bash",
      workspaceCtx({ network: { mode: "deny-all" } }),
    );
    await bash.execute({ command: "pwd" });
    expect(lastSandboxExec().payload.namespace).toBe(NS);
  });

  it("bash rejects commands using runtimes outside the sandbox allow-list", async () => {
    const bash = await tool("bash", workspaceCtx({ runtimes: ["bash"] }));
    await expect(bash.execute({ command: "node script.js" })).rejects.toThrow(
      "Error: this sandbox does not allow node commands",
    );
    expect(microvmFetchMock).not.toHaveBeenCalled();
  });

  it("bash rejects parent directory traversal", async () => {
    const bash = await tool("bash", workspaceCtx());
    await expect(bash.execute({ command: "cd .. && ls" })).rejects.toThrow(
      "Error: parent directory traversal is not allowed",
    );
    await expect(
      bash.execute({ command: "cat ../secrets.env" }),
    ).rejects.toThrow("Error: parent directory traversal is not allowed");
    expect(microvmFetchMock).not.toHaveBeenCalled();
  });

  it("bash rejects traversal embedded mid-path", async () => {
    const bash = await tool("bash", workspaceCtx());
    for (const command of [
      "cat ./../../etc/os-release",
      "echo pwned > sub/../../../srv/out.txt",
      "cd /mnt/workspaces/x/../../ && ls",
      'cd "dir/.."',
      // bash reads this as `../secrets.env`, so the escapes must come off first.
      "cat \\.\\./secrets.env",
    ]) {
      await expect(bash.execute({ command: command })).rejects.toThrow(
        "Error: parent directory traversal is not allowed",
      );
    }
    expect(microvmFetchMock).not.toHaveBeenCalled();
  });

  it("bash leaves non-path uses of .. alone", async () => {
    const bash = await tool("bash", workspaceCtx());
    for (const command of [
      "echo {1..10}",
      "git diff main..dev",
      "git log HEAD~2...HEAD",
      'echo "loading..."',
    ]) {
      const result = await bash.execute({ command: command });
      expect(result).toBeString();
    }
  });

  // Reading a sandbox risks nothing, so the guard is about durability only.
  it("bash reads outside the workspace without complaint", async () => {
    const bash = await tool("bash", workspaceCtx());
    for (const command of [
      "cat /etc/os-release",
      "python3 -c \"print(open('/proc/version').read())\"",
      "ls -la /usr/lib",
    ]) {
      const result = await bash.execute({ command: command });
      expect(result).toBeString();
    }
    expect(sandboxExecPayloads()).toHaveLength(3);
  });

  it("bash rejects writes that would be lost, naming a workspace path to use", async () => {
    const bash = await tool("bash", workspaceCtx());
    const result = bash.execute({
      command: "echo report > /srv/report.txt",
    });
    await expect(result).rejects.toThrow(
      "/srv/report.txt is outside the workspace",
    );
    await expect(result).rejects.toThrow("./report.txt");

    for (const command of [
      "cp result.json /opt/result.json",
      "tee /var/log/run.log",
      "mkdir /data/out",
      "sed -i 's/a/b/' /etc/hosts",
      "dd if=in.bin of=/mnt/other/out.bin",
      "curl -o /srv/report.json https://x",
      "wget -O /srv/a.bin https://x",
      "tar -xzf a.tgz -C /srv",
      "unzip a.zip -d /srv",
      "git clone https://github.com/a/b /srv/b",
      "echo x >| /srv/f",
      "ln -s target /srv/link",
    ]) {
      await expect(bash.execute({ command: command })).rejects.toThrow(
        "outside the workspace",
      );
    }
    expect(microvmFetchMock).not.toHaveBeenCalled();
  });

  it("bash allows scratch writes to /tmp and keeps URL schemes working", async () => {
    const bash = await tool("bash", workspaceCtx());
    const ok = await bash.execute({
      command: "curl -sS https://api.github.com/zen -o out.txt",
    });
    expect(ok).toBeString();
    expect(lastSandboxExec().payload.code).toContain(
      "https://api.github.com/zen",
    );
    // /tmp is declared scratch: writing there is a deliberate "this is throwaway".
    for (const command of [
      "curl https://x -o /tmp/out.txt",
      "echo hi > /var/tmp/note",
      "python3 script.py 2>/dev/null",
      "tar -xzf a.tgz -C /tmp/work",
      "git clone https://github.com/a/b ./b",
    ]) {
      const scratch = await bash.execute({ command: command });
      expect(scratch).toBeString();
    }
  });

  it("bash lets the agent write anywhere on its own reserved sandbox", async () => {
    const bash = await tool("bash", ownSandboxCtx({ persistent: true }));
    const result = await bash.execute({
      command: "echo report > /srv/report.txt",
    });
    expect(result).toBeString();
    // Containment is separate from durability, so `..` stays blocked, embedded too.
    await expect(
      bash.execute({ command: "cat sub/../../../etc/shadow" }),
    ).rejects.toThrow("Error: parent directory traversal is not allowed");
    await expect(
      bash.execute({ command: "cat ../secrets.env" }),
    ).rejects.toThrow("Error: parent directory traversal is not allowed");
  });

  it("bash still guards an own sandbox that is not reserved", async () => {
    // Nothing outside the mount survives the call, so the write is still a loss.
    const bash = await tool("bash", ownSandboxCtx());
    await expect(
      bash.execute({ command: "echo report > /srv/report.txt" }),
    ).rejects.toThrow("outside the workspace");
  });

  it("bash guards a workspace that borrows someone else's sandbox", async () => {
    // A borrowed sandbox is the workspace's execution layer, not the agent's machine.
    const bash = await tool("bash", borrowedSandboxCtx());
    await expect(
      bash.execute({ command: "echo report > /srv/report.txt" }),
    ).rejects.toThrow("outside the workspace");
  });

  it("bash only promises a reserved standalone sandbox when it can reconnect", async () => {
    // The tool reads options.reservationKey, never derives it, so unkeyed stays throwaway.
    const bare = await tool("bash", borrowedSandboxCtx());
    expect(bare.description).toContain("reaches durable storage");
    expect(bare.description).not.toContain("That sandbox is reserved");

    const unkeyed = await tool(
      "bash",
      borrowedSandboxCtx({}, { persistent: true }),
    );
    expect(unkeyed.description).not.toContain("That sandbox is reserved");

    const keyed = await tool(
      "bash",
      borrowedSandboxCtx(
        {},
        { persistent: true, options: { reservationKey: "agent-scratch" } },
      ),
    );
    expect(keyed.description).toContain("That sandbox is reserved");
    expect(keyed.description).toContain("only the workspace outlives it");
  });

  it("bash never calls a reserved default stateless when no workspace is attached", async () => {
    const reserved: SandboxToolContext = {
      workspaces: [],
      sandboxes: [
        {
          name: "own-sandbox",
          sandbox: {
            provider: "lambda",
            network: { mode: "allow-all" },
            persistent: true,
            options: { reservationKey: "agent-scratch" },
          },
        },
      ],
    };
    const alone = await tool("bash", reserved);
    const withExtra = await tool("bash", {
      workspaces: [],
      sandboxes: [
        ...(reserved.sandboxes ?? []),
        ...(statelessCtx().sandboxes ?? []).map((entry) => ({
          ...entry,
          name: "scratch",
        })),
      ],
    });

    for (const bash of [alone, withExtra]) {
      expect(bash.description).not.toContain("stateless");
      expect(bash.description).not.toContain("ephemeral");
      expect(bash.description).not.toContain("only the workspace outlives it");
      expect(bash.description).toContain("files persist across calls");
    }
  });

  it("keeps two calls on one MicroVM when a persistent agent sandbox has no workspace", async () => {
    const { setStorageForTests } = await import("../src/shared/storage.ts");
    const { resolveAgentRuntime } = await import("../src/shared/workspaces.ts");
    setStorageForTests({
      sandboxConfigs: {
        getById: async () => ({
          sandboxId: "sb_reserved",
          name: "reserved",
          config: {
            provider: "lambda",
            persistent: true,
            network: { mode: "allow-all" },
          },
        }),
      },
      workspaceConfigs: { getById: async () => null },
    } as never);
    const resolved = await resolveAgentRuntime(
      { sandboxes: ["sb_reserved"] },
      { accountId: "acct_reserved", agentId: "ag_reserved" },
    );
    setStorageForTests(null);

    const bash = await tool("bash", {
      workspaces: [],
      sandboxes: resolved.sandboxes,
    });
    await bash.execute({ command: "echo one > state.txt" });
    await bash.execute({ command: "cat state.txt" });

    expect(microvmCommandsOfType("RunMicrovm")).toHaveLength(1);
    expect(microvmCommandsOfType("TerminateMicrovm")).toHaveLength(0);
  });

  it("bash describes the write guard only where it actually applies", async () => {
    const reserved = { persistent: true };
    // Own + reserved: the guard steps aside, so the description must not promise a rejection.
    const own = await tool("bash", ownSandboxCtx(reserved));
    expect(own.description).not.toContain(
      "absolute path elsewhere are rejected",
    );
    expect(own.description).toContain(
      "writing outside the workspace directory",
    );

    const ephemeral = await tool("bash", ownSandboxCtx());
    expect(ephemeral.description).toContain(
      "Writes to an absolute path elsewhere are rejected",
    );

    // Borrowed: the filesystem survives between calls, and the description must say so.
    const borrowed = await tool(
      "bash",
      borrowedSandboxCtx({ persistent: true }),
    );
    expect(borrowed.description).toContain(
      "absolute path elsewhere are rejected",
    );
    expect(borrowed.description).toContain("survive across calls");
  });

  it("bash offers the own sandbox by name only when it is unmounted", async () => {
    const borrowed = await tool("bash", borrowedSandboxCtx());
    const schema = borrowed.inputSchema as {
      jsonSchema: { properties: { sandbox?: { enum?: string[] } } };
    };
    expect(schema.jsonSchema.properties.sandbox).toMatchObject({
      enum: ["own-sandbox"],
    });

    const result = await borrowed.execute({
      command: "echo hi",
      sandbox: "own-sandbox",
    });
    expect(result).toBeString();
    expect(lastSandboxExec().payload.namespace).toBeUndefined();

    const own = await tool("bash", ownSandboxCtx());
    const ownSchema = own.inputSchema as {
      jsonSchema: { properties: { sandbox?: unknown } };
    };
    expect(ownSchema.jsonSchema.properties.sandbox).toBeUndefined();
  });

  it("bash names attached extra sandboxes and runs the command on the one picked", async () => {
    const bash = await tool("bash", extraSandboxCtx());
    const schema = bash.inputSchema as {
      jsonSchema: {
        properties: { sandbox?: { type?: string; enum?: string[] } };
      };
    };
    expect(schema.jsonSchema.properties.sandbox).toMatchObject({
      type: "string",
      enum: ["own-sandbox", "browser-sandbox"],
    });
    expect(bash.description).toContain("own-sandbox: your own sandbox.");
    expect(bash.description).toContain("browser-sandbox: Headless Chromium.");

    await bash.execute({
      command: "chromium --version",
      sandbox: "browser-sandbox",
    });
    const onExtra = microvmCommandsOfType("RunMicrovm").at(-1) as {
      input: { imageIdentifier: string };
    };
    expect(onExtra.input.imageIdentifier).toContain("microvm-image:browser");
    expect(lastSandboxExec().payload.namespace).toBeUndefined();

    await bash.execute({ command: "echo hi", sandbox: "own-sandbox" });
    const onOwn = microvmCommandsOfType("RunMicrovm").at(-1) as {
      input: { imageIdentifier: string };
    };
    expect(onOwn.input.imageIdentifier).not.toContain("microvm-image:browser");

    await expect(
      bash.execute({ command: "echo hi", sandbox: "nope" }),
    ).rejects.toThrow("unknown sandbox nope");
  });

  it("an extra sandbox is approved on its own permissionMode", async () => {
    const ctx = extraSandboxCtx({ permissionMode: "bypass" });

    await expect(
      approvalStatus(
        "bash",
        { command: "ls", sandbox: "browser-sandbox" },
        ctx,
      ),
    ).resolves.toBeUndefined();
    // A bypassing extra must not lift the gate on the agent's own sandbox.
    await expect(
      approvalStatus("bash", { command: "ls", sandbox: "own-sandbox" }, ctx),
    ).resolves.toBe("user-approval");
  });

  it("bash drops the own sandbox from the enum once a workspace mounts it", async () => {
    const mounted = ownSandboxCtx();
    const bash = await tool("bash", {
      workspaces: mounted.workspaces,
      sandboxes: [...(mounted.sandboxes ?? []), browserSandbox()],
    });
    const schema = bash.inputSchema as {
      jsonSchema: { properties: { sandbox?: { enum?: string[] } } };
    };

    // The workspace is the way onto the own sandbox, so only the extra is a name.
    expect(schema.jsonSchema.properties.sandbox?.enum).toEqual([
      "browser-sandbox",
    ]);
    expect(bash.description).not.toContain("your own sandbox");
  });

  it("bash refuses to name the default while a workspace mounts it", async () => {
    // Both bypass, so the refusal is the only route to an approval prompt.
    const ctx = ownSandboxCtx({ permissionMode: "bypass" });
    const bash = await tool("bash", ctx);

    await expect(
      bash.execute({ command: "ls", sandbox: "own-sandbox" }),
    ).rejects.toThrow(
      'sandbox "own-sandbox" is mounted by workspace "notes"; pass workspace "notes" instead',
    );
    expect(microvmFetchMock).not.toHaveBeenCalled();
    await expect(
      approvalStatus("bash", { command: "ls", sandbox: "own-sandbox" }, ctx),
    ).resolves.toBe("user-approval");
  });

  it("bash refuses an unnamed call on a read-only default workspace", async () => {
    // The gate skips a read-only workspace expecting this refusal; running anyway skips approval.
    const ctx: SandboxToolContext = {
      workspaces: [
        {
          name: "ro",
          workspaceId: "ws_ro",
          namespace: NS,
          config: { storage: { provider: "s3" } },
        },
      ],
      sandboxes: statelessCtx().sandboxes,
    };
    const bash = await tool("bash", ctx);

    await expect(
      approvalStatus("bash", { command: "ls" }, ctx),
    ).resolves.toBeUndefined();
    await expect(bash.execute({ command: "ls" })).rejects.toThrow(
      "Error: no sandbox available for this command",
    );
    expect(microvmFetchMock).not.toHaveBeenCalled();
  });

  it("bash runs an unnamed call on the first listed sandbox", async () => {
    const { createTools } = await import("../src/harness/tools/index.ts");
    // Listed first, the browser record is the default; the other is reached by name.
    const ctx: SandboxToolContext = {
      workspaces: [],
      sandboxes: [
        browserSandbox({ permissionMode: "bypass" }),
        ...(statelessCtx().sandboxes ?? []),
      ],
    };
    const tools = await createTools(
      {
        ...ctx,
        conversationKey: "conversation",
        modelProviderName: "openai",
        modelProvider: {},
      },
      {},
    );

    expect(Object.keys(tools)).toEqual(["bash"]);
    await expect(
      approvalStatus("bash", { command: "ls" }, ctx),
    ).resolves.toBeUndefined();
    await expect(
      approvalStatus("bash", { command: "ls", sandbox: "own-sandbox" }, ctx),
    ).resolves.toBe("user-approval");
    const bash = await tool("bash", ctx);
    const schema = bash.inputSchema as {
      jsonSchema: {
        properties: { sandbox?: { enum?: string[] } };
        required: string[];
      };
    };
    expect(schema.jsonSchema.properties.sandbox?.enum).toEqual([
      "browser-sandbox",
      "own-sandbox",
    ]);
    expect(schema.jsonSchema.required).toEqual(["command"]);
    expect(bash.description).toContain("ephemeral Linux sandbox");
    expect(bash.description).toContain("browser-sandbox: Headless Chromium.");
    await bash.execute({ command: "chromium --version" });
    const run = microvmCommandsOfType("RunMicrovm").at(-1) as {
      input: { imageIdentifier: string };
    };
    expect(run.input.imageIdentifier).toContain("microvm-image:browser");
  });

  it("an unknown sandbox name is refused, with or without extras attached", async () => {
    // Both bypass, so the refusal is the only route to an approval prompt.
    const plain = borrowedSandboxCtx(
      { permissionMode: "bypass" },
      { permissionMode: "bypass" },
    );
    const borrowed = await tool("bash", plain);
    await expect(
      borrowed.execute({ command: "ls", sandbox: "true" }),
    ).rejects.toThrow("unknown sandbox true");
    await expect(
      approvalStatus("bash", { command: "ls", sandbox: "true" }, plain),
    ).resolves.toBe("user-approval");

    const ctx: SandboxToolContext = {
      workspaces: plain.workspaces,
      sandboxes: [
        ...(plain.sandboxes ?? []),
        browserSandbox({ permissionMode: "bypass" }),
      ],
    };
    const bash = await tool("bash", ctx);
    await expect(
      bash.execute({ command: "ls", sandbox: "nope" }),
    ).rejects.toThrow("unknown sandbox nope");
    await expect(
      approvalStatus("bash", { command: "ls", sandbox: "nope" }, ctx),
    ).resolves.toBe("user-approval");
  });

  it("background jobs stay a workspace feature on an extra sandbox", async () => {
    const bash = await tool("bash", extraSandboxCtx({ persistent: true }));
    // A detached job is tracked by tool call id, so this needs the AI SDK's options argument.
    const execute = bash.execute.bind(bash) as unknown as (
      input: Record<string, unknown>,
      options: { toolCallId: string },
    ) => Promise<string>;

    await expect(
      execute(
        { command: "sleep 1", sandbox: "browser-sandbox", background: true },
        { toolCallId: "call_1" },
      ),
    ).rejects.toThrow("background jobs require a persistent workspace sandbox");
  });

  it("bash allows relative workspace commands and heredoc bodies", async () => {
    const bash = await tool("bash", workspaceCtx());
    const result = await bash.execute({
      command: [
        "cat > script.py <<'PY'",
        "#!/usr/bin/env python3",
        "print('ok')",
        "PY",
        "python3 script.py 2>/dev/null",
      ].join("\n"),
    });
    expect(result).toBeString();
    expect(lastSandboxExec().payload.code).toContain("python3 script.py");
  });

  it("write base64-pipes content, creates parent dirs, and fsyncs for durability", async () => {
    const write = await tool("write", workspaceCtx());
    await write.execute({ file_path: "notes/a.txt", content: "hello" });
    const { payload } = lastSandboxExec();
    expect(payload.namespace).toBe(NS);
    expect(payload.code).toContain("base64 -d");
    expect(payload.code).toContain("mkdir -p");
    // Flush so the file commits to the S3 Files server before the Lambda freezes.
    expect(payload.code).toContain("sync ");
  });

  it("edit builds a node heredoc replacement that fsyncs the rewrite", async () => {
    const edit = await tool("edit", workspaceCtx());
    await edit.execute({
      file_path: "a.txt",
      old_string: "x",
      new_string: "y",
    });
    const { payload } = lastSandboxExec();
    expect(payload.code).toContain("node <<'NODEEOF'");
    expect(payload.code).toContain("const replaceAll = false");
    // fsync so the rewrite commits before the Lambda freezes.
    expect(payload.code).toContain("fs.fsyncSync");
  });

  it("every tool a model reads says what was lost before it", async () => {
    microvmFetchMock.mockImplementation(async () =>
      Response.json({
        ok: true,
        runtime: "bash",
        exit_code: 0,
        timed_out: false,
        duration_ms: 1,
        stdout: "done",
        stderr: "",
        notice: { id: 1, text: "killed" },
      }),
    );
    const context: SandboxToolContext = workspaceCtx();
    const { default: browseTool } =
      await import("../src/harness/tools/browse.tool.ts");
    const { browse } = browseTool({
      ...context,
      sandboxes: [{ name: "own", sandbox: context.workspaces[0]!.sandbox! }],
    }) as unknown as Record<string, SandboxStandIn>;
    const { sandboxStandIn } =
      await import("../src/harness/tools/sandbox-stand-in.ts");
    const patch = sandboxStandIn("openai.apply_patch", {
      fileContext: context,
      toolName: "patch",
      sandboxTools: { edit: {}, write: {} },
    } as never);
    const options = {} as never;
    try {
      const said: Record<string, unknown> = {
        browse: await browse!.execute({ url: "https://example.com" }, options),
        apply_patch: await patch.execute(
          { operation: { type: "delete_file", path: "a.txt" } },
          options,
        ),
      };
      for (const [name, input] of [
        ["bash", { command: "ls" }],
        ["edit", { file_path: "a.txt", old_string: "x", new_string: "y" }],
        ["glob", { pattern: "*" }],
        ["grep", { pattern: "x" }],
        ["read", { file_path: "a.txt" }],
        ["write", { file_path: "a.txt", content: "x" }],
      ] as const)
        said[name] = await (await tool(name, context)).execute(input);

      const silent = Object.keys(said).filter(
        (name) => !JSON.stringify(said[name]).includes("killed"),
      );
      expect(silent).toEqual([]);
    } finally {
      microvmFetchMock.mockImplementation(microvmFetchResponse);
    }
  });

  it("write and edit replace a file whole, keep its mode and leave no temp file", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "write-whole-"));
    writeFileSync(join(workspace, "run.sh"), "echo old\n", { mode: 0o755 });
    runToolsIn(workspace);
    const write = await tool("write", workspaceCtx());
    const edit = await tool("edit", workspaceCtx());

    try {
      expect(
        await write.execute({ file_path: "run.sh", content: "echo new\n" }),
      ).toBe("Wrote run.sh (9 bytes)");
      await edit.execute({
        file_path: "run.sh",
        old_string: "new",
        new_string: "edited",
      });

      expect(readFileSync(join(workspace, "run.sh"), "utf8")).toBe(
        "echo edited\n",
      );
      expect(statSync(join(workspace, "run.sh")).mode & 0o777).toBe(0o755);
      expect(readdirSync(workspace)).toEqual(["run.sh"]);
    } finally {
      microvmFetchMock.mockImplementation(microvmFetchResponse);
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("edit refuses a file another writer changed after it was read, and keeps their change", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "edit-race-"));
    const hook = join(
      mkdtempSync(join(tmpdir(), "edit-race-hook-")),
      "race.cjs",
    );
    writeFileSync(join(workspace, "notes.txt"), "one\ntwo\n");
    // Another writer appends while the edit writes its temp file, after it read the original.
    writeFileSync(
      hook,
      `const fs = require("node:fs");
const open = fs.openSync;
fs.openSync = (path, ...rest) => {
  if (String(path).endsWith(".broods-edit")) fs.appendFileSync(process.env.RACE_TARGET, "three\\n");
  return open(path, ...rest);
};`,
    );
    runToolsIn(workspace, {
      NODE_OPTIONS: `--require ${hook}`,
      RACE_TARGET: join(workspace, "notes.txt"),
    });
    const edit = await tool("edit", workspaceCtx());

    try {
      await expect(
        edit.execute({
          file_path: "notes.txt",
          old_string: "two",
          new_string: "2",
        }),
      ).rejects.toThrow(
        "Error: notes.txt changed since it was read; read it again and retry",
      );
      expect(readFileSync(join(workspace, "notes.txt"), "utf8")).toBe(
        "one\ntwo\nthree\n",
      );
      expect(readdirSync(workspace)).toEqual(["notes.txt"]);
    } finally {
      microvmFetchMock.mockImplementation(microvmFetchResponse);
      rmSync(workspace, { recursive: true, force: true });
      rmSync(dirname(hook), { recursive: true, force: true });
    }
  });

  // skip: flock comes from util-linux, so macOS has none; CI runs this on Linux.
  it.skipIf(!Bun.which("flock"))(
    "edit keeps a change that lands right before it replaces the file, and says it did not apply",
    async () => {
      const workspace = mkdtempSync(join(tmpdir(), "edit-last-moment-"));
      const file = join(workspace, "notes.txt");
      writeFileSync(file, "one\ntwo\n");
      runToolsIn(workspace, { RACE: `echo three >> '${file}'` });
      const edit = await tool("edit", workspaceCtx());

      try {
        await expect(
          edit.execute({
            file_path: "notes.txt",
            old_string: "two",
            new_string: "2",
          }),
        ).rejects.toThrow("changed since it was read; read it again and retry");
        expect(readFileSync(file, "utf8")).toBe("one\ntwo\nthree\n");
        expect(readdirSync(workspace)).toEqual(["notes.txt"]);
      } finally {
        microvmFetchMock.mockImplementation(microvmFetchResponse);
        rmSync(workspace, { recursive: true, force: true });
      }
    },
  );

  // skip: flock comes from util-linux, so macOS has none; CI runs this on Linux.
  it.skipIf(!Bun.which("flock"))(
    "edit waits for another tool's lock on the file, and reads what that tool renamed in",
    async () => {
      const workspace = mkdtempSync(join(tmpdir(), "edit-lock-"));
      const file = join(workspace, "notes.txt");
      writeFileSync(file, "one\ntwo\n");
      // Another tool holds the lock and renames a new file over the one it locked.
      const holder = Bun.spawn([
        "flock",
        file,
        "-c",
        `sleep 0.5; printf 'one\\nTWO\\n' > ${workspace}/new; mv ${workspace}/new ${file}`,
      ]);
      await Bun.sleep(100);
      runToolsIn(workspace);
      const edit = await tool("edit", workspaceCtx());

      try {
        expect(
          await edit.execute({
            file_path: "notes.txt",
            old_string: "TWO",
            new_string: "2",
          }),
        ).toBe("Edited notes.txt (1 replacement)");
        expect(await holder.exited).toBe(0);
        expect(readFileSync(file, "utf8")).toBe("one\n2\n");
      } finally {
        microvmFetchMock.mockImplementation(microvmFetchResponse);
        rmSync(workspace, { recursive: true, force: true });
      }
    },
  );

  it("edit refuses a sandbox with no file-system or no flock command and leaves the file alone", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "edit-no-command-"));
    const bin = mkdtempSync(join(tmpdir(), "edit-no-command-bin-"));
    writeFileSync(join(workspace, "notes.txt"), "one\n");
    runToolsIn(workspace, { PATH: bin });
    const edit = await tool("edit", workspaceCtx());
    const input = {
      file_path: "notes.txt",
      old_string: "one",
      new_string: "1",
    };

    try {
      await expect(edit.execute(input)).rejects.toThrow(
        "no file-system command",
      );
      symlinkSync(
        join(fileSystemStubDir, "file-system"),
        join(bin, "file-system"),
      );
      await expect(edit.execute(input)).rejects.toThrow("no flock command");
      expect(readFileSync(join(workspace, "notes.txt"), "utf8")).toBe("one\n");
    } finally {
      microvmFetchMock.mockImplementation(microvmFetchResponse);
      rmSync(workspace, { recursive: true, force: true });
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("edit changes the file a symlink points to and leaves the link a link", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "edit-link-"));
    writeFileSync(join(workspace, "real.txt"), "old\n", { mode: 0o640 });
    symlinkSync("real.txt", join(workspace, "link.txt"));
    runToolsIn(workspace);
    const edit = await tool("edit", workspaceCtx());

    try {
      await edit.execute({
        file_path: "link.txt",
        old_string: "old",
        new_string: "new",
      });

      expect(lstatSync(join(workspace, "link.txt")).isSymbolicLink()).toBe(
        true,
      );
      expect(readFileSync(join(workspace, "real.txt"), "utf8")).toBe("new\n");
      expect(statSync(join(workspace, "real.txt")).mode & 0o777).toBe(0o640);
      expect(readdirSync(workspace).sort()).toEqual(["link.txt", "real.txt"]);
    } finally {
      microvmFetchMock.mockImplementation(microvmFetchResponse);
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("a write that comes out short leaves the old file as it was", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "write-short-"));
    const bin = mkdtempSync(join(tmpdir(), "write-short-bin-"));
    writeFileSync(join(workspace, "notes.txt"), "kept\n");
    // A base64 that loses the last byte, as a full disk would.
    writeFileSync(join(bin, "base64"), "#!/bin/sh\nprintf 'cu'\n", {
      mode: 0o755,
    });
    runToolsIn(workspace, { PATH: `${bin}:${process.env.PATH}` });
    const write = await tool("write", workspaceCtx());

    try {
      await expect(
        write.execute({ file_path: "notes.txt", content: "cut" }),
      ).rejects.toThrow("short write to notes.txt");
      expect(readFileSync(join(workspace, "notes.txt"), "utf8")).toBe("kept\n");
      expect(readdirSync(workspace)).toEqual(["notes.txt"]);
    } finally {
      microvmFetchMock.mockImplementation(microvmFetchResponse);
      rmSync(workspace, { recursive: true, force: true });
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("a write into a full workspace says so and leaves the old file as it was", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "write-full-"));
    const bin = mkdtempSync(join(tmpdir(), "write-full-bin-"));
    writeFileSync(join(workspace, "notes.txt"), "kept\n");
    writeFileSync(
      join(bin, "sync"),
      `#!/bin/sh\necho "sync: error syncing '$1': Disk quota exceeded" >&2; exit 1\n`,
      { mode: 0o755 },
    );
    runToolsIn(workspace, { PATH: `${bin}:${process.env.PATH}` });
    const write = await tool("write", workspaceCtx());

    try {
      await expect(
        write.execute({ file_path: "notes.txt", content: "more" }),
      ).rejects.toThrow("The workspace is full: delete files to write more");
      expect(readFileSync(join(workspace, "notes.txt"), "utf8")).toBe("kept\n");
      expect(readdirSync(workspace)).toEqual(["notes.txt"]);
    } finally {
      microvmFetchMock.mockImplementation(microvmFetchResponse);
      rmSync(workspace, { recursive: true, force: true });
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("edit writes $ patterns in new_string literally", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "edit-dollar-"));
    writeFileSync(join(workspace, "a.sh"), "echo X\ntail\n");
    runToolsIn(workspace);
    const edit = await tool("edit", workspaceCtx());

    try {
      await edit.execute({
        file_path: "a.sh",
        old_string: "X",
        new_string: "$'\\n' $$ $&",
      });
      expect(readFileSync(join(workspace, "a.sh"), "utf8")).toBe(
        "echo $'\\n' $$ $&\ntail\n",
      );
    } finally {
      microvmFetchMock.mockImplementation(microvmFetchResponse);
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("grep runs ripgrep when the image has it, else grep -E", async () => {
    const grep = await tool("grep", workspaceCtx());
    await grep.execute({ pattern: "TODO" });
    const { code } = lastSandboxExec().payload;
    expect(code).toStartWith("if command -v rg >/dev/null 2>&1; then 'rg' ");
    expect(code).toContain("else 'grep' '-rIE'");
    expect(code).toContain("'-e' 'TODO'");
  });

  it("grep still searches in an image without ripgrep", async () => {
    // A PATH holding only grep stands in for an image without rg; the script runs for real.
    const root = mkdtempSync(join(tmpdir(), "grep-fallback-"));
    const bin = join(root, "bin");
    const workspace = join(root, "ws");
    mkdirSync(bin);
    mkdirSync(join(workspace, "src"), { recursive: true });
    symlinkSync(Bun.which("grep") ?? "/usr/bin/grep", join(bin, "grep"));
    writeFileSync(join(workspace, "src", "a.ts"), "one\nhas TODO here\n");
    writeFileSync(join(workspace, "notes.md"), "TODO too\n");
    writeFileSync(join(workspace, "empty.ts"), "nothing\n");
    mkdirSync(join(workspace, "dist"));
    writeFileSync(join(workspace, "dist", "out.js"), "TODO built\n");
    mkdirSync(join(workspace, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(workspace, "node_modules", "dep", "x.js"), "TODO\n");
    microvmFetchMock.mockImplementation(
      async (url: string, init: { body: string }): Promise<Response> => {
        const { code } = JSON.parse(init.body);
        if (code.includes("mountpoint -q ")) {
          return microvmFetchResponse(url, init);
        }
        const run = Bun.spawnSync(["/bin/bash", "-c", code], {
          cwd: workspace,
          env: { PATH: bin },
        });

        return Response.json({
          ok: run.exitCode === 0,
          runtime: "bash",
          exit_code: run.exitCode,
          timed_out: false,
          duration_ms: 1,
          stdout: run.stdout.toString(),
          stderr: run.stderr.toString(),
        });
      },
    );
    const grep = await tool("grep", workspaceCtx());
    const search = async (input: Record<string, unknown>): Promise<string> => {
      const output = String(await grep.execute({ pattern: "TO+DO", ...input }));

      // GNU grep names files bare; ugrep (macOS dev boxes) prefixes `./`.
      return output
        .split("\n")
        .map((line): string => line.replace(/^\.\//, ""))
        .sort()
        .join("\n");
    };

    try {
      expect(await search({})).toBe("dist/out.js\nnotes.md\nsrc/a.ts");
      expect(await search({ glob: "**/*.ts", output_mode: "count" })).toBe(
        "src/a.ts:1",
      );
      expect(await search({ glob: "!dist/**" })).toBe("notes.md\nsrc/a.ts");
      expect(await search({ glob: "!*.md" })).toBe("dist/out.js\nsrc/a.ts");
      expect(await search({ glob: "src/*" })).toBe("src/a.ts");
      expect(await search({ path: "node_modules/dep" })).toBe(
        "node_modules/dep/x.js",
      );
      expect(
        await search({
          path: "src",
          output_mode: "content",
          line_numbers: true,
          case_insensitive: true,
        }),
      ).toBe("src/a.ts:2:has TODO here");
      expect(await search({ pattern: "absent" })).toBe("No matches found");
      await expect(
        grep.execute({ pattern: "(", output_mode: "count" }),
      ).rejects.toThrow();
    } finally {
      microvmFetchMock.mockImplementation(microvmFetchResponse);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["../*.ts", "src/../../x/*"])(
    "grep refuses a glob whose directory leaves the workspace, like path: %s",
    async (glob) => {
      const grep = await tool("grep", workspaceCtx());
      const refusal = "Invalid path: directory traversal not allowed";
      await expect(
        grep.execute({ pattern: "x", path: "../x" }),
      ).rejects.toThrow(refusal);
      await expect(grep.execute({ pattern: "x", glob: glob })).rejects.toThrow(
        refusal,
      );
      expect(sandboxExecPayloads()).toEqual([]);
    },
  );

  it("grep roots an absolute glob at the workspace root", async () => {
    const grep = await tool("grep", workspaceCtx());
    await grep.execute({ pattern: "x", glob: "/etc/*" });
    const { code } = lastSandboxExec().payload;
    expect(code).toEndWith("'-e' 'x' '--' 'etc'; fi");
  });

  it("rejects unknown named workspaces", async () => {
    const bash = await tool("bash", {
      workspaces: [
        {
          name: "personal",
          workspaceId: "ws_a",
          namespace: "fs-personal",
          config: { storage: { provider: "s3" } },
          sandbox: { provider: "lambda", network: { mode: "allow-all" } },
        },
        {
          name: "team",
          workspaceId: "ws_b",
          namespace: "fs-team",
          config: { storage: { provider: "s3" } },
          sandbox: { provider: "lambda", network: { mode: "allow-all" } },
        },
      ],
    } as never);
    await expect(
      bash.execute({ command: "pwd", workspace: "unknown" }),
    ).rejects.toThrow("unknown workspace unknown");
    expect(microvmFetchMock).not.toHaveBeenCalled();
  });
});

describe("read-only workspace on the file system", () => {
  it("read returns numbered lines from the disk without invoking a sandbox", async () => {
    fileSystem.disks.set(
      NS,
      new Map([
        ["notes/a.txt", new TextEncoder().encode("alpha\nbeta\ngamma\n")],
      ]),
    );
    const read = await tool("read", readonlyCtx());
    const result = await read.execute({ file_path: "notes/a.txt" });
    expect(result).toBe("     1\talpha\n     2\tbeta\n     3\tgamma\n");
    expect(microvmSendMock).not.toHaveBeenCalled();
  });

  it("read reports a missing file", async () => {
    fileSystem.disks.set(NS, new Map());
    const read = await tool("read", readonlyCtx());
    await expect(read.execute({ file_path: "missing.txt" })).rejects.toThrow(
      "Error: file not found: missing.txt",
    );
  });

  it("glob lists matching files from the disk sorted by mtime, newest first", async () => {
    const empty = new Uint8Array();
    fileSystem.disks.set(
      NS,
      new Map([
        ["old.ts", empty],
        ["src/new.ts", empty],
        ["skip.md", empty],
      ]),
    );
    const glob = await tool("glob", readonlyCtx());
    const result = await glob.execute({ pattern: "**/*.ts" });
    expect(String(result).split("\n").sort()).toEqual([
      "",
      "old.ts",
      "src/new.ts",
    ]);
  });

  it("does not expose write/edit on a read-only workspace (errors if forced)", async () => {
    const write = await tool("write", readonlyCtx());
    await expect(
      write.execute({ file_path: "a.txt", content: "x" }),
    ).rejects.toThrow("Error: workspace is read-only");
    expect(microvmFetchMock).not.toHaveBeenCalled();
  });
});

describe("write/edit approval policy", () => {
  it("a read-only workspace falls through to the clean error instead of prompting", async () => {
    // Without a sandbox, permissionMode "ask" would prompt for an approval it can never satisfy.
    await expect(
      approvalStatus(
        "write",
        { file_path: "a.txt", content: "x" },
        readonlyCtx(),
      ),
    ).resolves.toBeUndefined();
    await expect(
      approvalStatus("bash", { command: "ls" }, readonlyCtx()),
    ).resolves.toBeUndefined();
  });

  it("a sandbox-backed workspace follows its permissionMode", async () => {
    await expect(
      approvalStatus(
        "edit",
        { file_path: "a.txt" },
        workspaceCtx({ permissionMode: "ask" }),
      ),
    ).resolves.toBe("user-approval");
    await expect(
      approvalStatus(
        "edit",
        { file_path: "a.txt" },
        workspaceCtx({ permissionMode: "bypass" }),
      ),
    ).resolves.toBeUndefined();
  });

  // A workspace-scoped policy must not authorize a run that never touches that workspace.
  it("policy input drops workspace identity when the run is on the agent sandbox", async () => {
    const { policyInputForTool } = await import("../src/harness/policy.ts");
    const ctx = borrowedSandboxCtx({ permissionMode: "bypass" });
    const onSandbox = policyInputForTool(
      "bash",
      { command: "ls", sandbox: "own-sandbox" },
      ctx.workspaces,
      { sandboxes: ctx.sandboxes },
    );
    expect(onSandbox.workspaceId).toBeUndefined();
    expect(onSandbox.workspaceName).toBeUndefined();
    expect(onSandbox.sandboxPermissionMode).toBe("ask");

    const onWorkspace = policyInputForTool(
      "bash",
      { command: "ls", workspace: "notes" },
      ctx.workspaces,
      { sandboxes: ctx.sandboxes },
    );
    expect(onWorkspace.workspaceName).toBe("notes");

    // Once the workspace mounts the default, naming it selects nothing (the tool refuses).
    const own = ownSandboxCtx();
    const mounted = policyInputForTool(
      "bash",
      { command: "ls", sandbox: "own-sandbox" },
      own.workspaces,
      { sandboxes: own.sandboxes },
    );
    expect(mounted.workspaceName).toBe("notes");
  });

  it("bash runs on the named sandbox when a workspace is named too", async () => {
    const bash = await tool("bash", borrowedSandboxCtx());
    const result = await bash.execute({
      command: "echo hi",
      workspace: "notes",
      sandbox: "own-sandbox",
    });
    // The approval gate and policy input let the sandbox win, so the tool must too.
    expect(result).toContain(
      "ran on sandbox own-sandbox with no workspace mounted; workspace notes was ignored",
    );
    expect(lastSandboxExec().payload.namespace).toBeUndefined();

    const stateless = await tool("bash", statelessCtx());
    await expect(
      stateless.execute({ command: "echo hi", workspace: "notes" }),
    ).resolves.toContain("ran on sandbox own-sandbox");
  });

  it("the standalone sandbox target follows the agent sandbox's own mode", async () => {
    await expect(
      approvalStatus(
        "bash",
        { command: "ls", sandbox: "own-sandbox" },
        borrowedSandboxCtx(),
      ),
    ).resolves.toBe("user-approval");
    const bypass = borrowedSandboxCtx({}, { permissionMode: "bypass" });
    await expect(
      approvalStatus("bash", { command: "ls", sandbox: "own-sandbox" }, bypass),
    ).resolves.toBeUndefined();
    await expect(
      approvalStatus("bash", { command: "ls", workspace: "notes" }, bypass),
    ).resolves.toBe("user-approval");
  });

  it("a sandbox that is not a name is refused and gated", async () => {
    // Both bypass, so only the guard reaches the approval prompt; the tool refuses first.
    const ctx = borrowedSandboxCtx(
      { permissionMode: "bypass" },
      { permissionMode: "bypass" },
    );
    await expect(
      approvalStatus("bash", { command: "ls", sandbox: true }, ctx),
    ).resolves.toBe("user-approval");
    const bash = await tool("bash", ctx);
    await expect(
      bash.execute({ command: "ls", sandbox: true }),
    ).rejects.toThrow("Error: sandbox must be the name of a sandbox");
    expect(microvmFetchMock).not.toHaveBeenCalled();
  });
});

describe("memory tool", () => {
  // originSessionId must be the channel scope, with the thread ts dropped.
  const conversationKey = "acct:a1:agent:ag1:slack:T123:C456:1784216136.381309";

  async function memorySave(ctx: Record<string, unknown>): Promise<{
    execute(
      input: Record<string, unknown>,
    ): Promise<{ type: string; value: string }>;
  }> {
    const mod = await import("../src/harness/tools/memory.tool.ts");

    return mod.default({ ...ctx, conversationKey: conversationKey } as never)
      .memory_save as unknown as {
      execute(
        input: Record<string, unknown>,
      ): Promise<{ type: string; value: string }>;
    };
  }

  // The one disk the fake file server holds, path to text.
  function diskText(path: string): string | null {
    const [files] = [...fileSystem.disks.values()];
    const bytes = files?.get(path);

    return bytes ? new TextDecoder().decode(bytes) : null;
  }

  it("saves an entry into memory/ with frontmatter metadata and indexes it in memory/MEMORY.md, with no command in the sandbox", async () => {
    const memory_save = await memorySave(
      workspaceCtx() as unknown as Record<string, unknown>,
    );
    const result = await memory_save.execute({
      title: "Name in this channel",
      description: "The assistant goes by Lily in #private-test-agent.",
      content: "Here I go by Lily.",
      type: "feedback",
    });

    expect(result as unknown).toBe(
      "Saved memory memory/name-in-this-channel.md (indexed in memory/MEMORY.md)",
    );
    expect(sandboxExecPayloads()).toEqual([]);
    expect(diskText("memory/MEMORY.md")).toBe(
      "# Memory Index\n- [Name in this channel](name-in-this-channel.md) — The assistant goes by Lily in #private-test-agent.\n",
    );
    const entry = diskText("memory/name-in-this-channel.md") ?? "";
    expect(entry).toContain("name: name-in-this-channel");
    expect(entry).toContain(
      'description: "The assistant goes by Lily in #private-test-agent."',
    );
    expect(entry).toContain("node_type: memory");
    expect(entry).toContain("type: feedback");
    expect(entry).toContain("originSessionId: slack:T123:C456");
    expect(entry).toContain("Here I go by Lily.");
  });

  it("errors cleanly on a read-only workspace without invoking the sandbox", async () => {
    const memory_save = await memorySave(
      readonlyCtx() as unknown as Record<string, unknown>,
    );
    await expect(
      memory_save.execute({
        title: "x",
        description: "d",
        content: "y",
      }),
    ).rejects.toThrow("Error: workspace is read-only");
    expect(microvmFetchMock).not.toHaveBeenCalled();
  });

  it("refuses a workspace whose memory harness is disabled", async () => {
    const ctx = workspaceCtx() as unknown as {
      workspaces: Array<{ config: Record<string, unknown> }>;
    };
    ctx.workspaces[0]!.config = {
      storage: { provider: "s3" },
      harness: { memory: { enabled: false } },
    };
    const memory_save = await memorySave(
      ctx as unknown as Record<string, unknown>,
    );
    await expect(
      memory_save.execute({
        title: "x",
        description: "d",
        content: "y",
      }),
    ).rejects.toThrow(
      "Error: the memory harness is disabled for workspace notes",
    );
    expect(microvmFetchMock).not.toHaveBeenCalled();
  });

  it("kebab-cases titles into collision-free slugs and rejects blank titles", async () => {
    const { memorySlug } = await import("../src/harness/tools/memory.tool.ts");
    expect(memorySlug("Owner's Slack handle!")).toBe("owner-s-slack-handle");
    expect(memorySlug("Phích prefers tiếng Việt")).toBe(
      "phich-prefers-tieng-viet",
    );
    // A stable hash suffix keeps distinct capped or empty titles in separate files.
    expect(memorySlug("---")).toMatch(/^memory-[0-9a-f]{8}$/);
    expect(memorySlug("---")).toBe(memorySlug("---"));
    const longA = `${"very long shared prefix ".repeat(4)}variant alpha`;
    const longB = `${"very long shared prefix ".repeat(4)}variant beta`;
    expect(memorySlug(longA)).not.toBe(memorySlug(longB));
    expect(memorySlug(longA).length).toBeLessThanOrEqual(69);
    const memory_save = await memorySave(
      workspaceCtx() as unknown as Record<string, unknown>,
    );
    await expect(
      memory_save.execute({
        title: "   ",
        description: "d",
        content: "y",
      }),
    ).rejects.toThrow("Error: title must not be empty");
  });

  async function memoryDelete(ctx: Record<string, unknown>): Promise<{
    execute(input: Record<string, unknown>): Promise<string>;
  }> {
    const mod = await import("../src/harness/tools/memory-delete.tool.ts");

    return mod.default(ctx as never).memory_delete as unknown as {
      execute(input: Record<string, unknown>): Promise<string>;
    };
  }

  it("saves, then deletes one memory and only its index line", async () => {
    const ctx = workspaceCtx() as unknown as Record<string, unknown>;
    const memory_save = await memorySave(ctx);
    const memory_delete = await memoryDelete(ctx);
    await memory_save.execute({
      title: "Q3 launch date",
      description: "The launch is planned for Q3.",
      content: "Q3.",
    });
    await memory_save.execute({
      title: "Launch owner",
      description: "Mai owns it; see q3-launch-date.md for the date.",
      content: "Mai.",
    });

    await expect(
      memory_delete.execute({ title: "Q3 launch date" }),
    ).resolves.toBe(
      "Deleted memory memory/q3-launch-date.md and removed its line from memory/MEMORY.md.",
    );
    expect(diskText("memory/q3-launch-date.md")).toBeNull();
    // The other entry cites the deleted slug in its description and must survive.
    expect(diskText("memory/MEMORY.md")).toBe(
      "# Memory Index\n- [Launch owner](launch-owner.md) — Mai owns it; see q3-launch-date.md for the date.\n",
    );
    await expect(
      memory_delete.execute({ title: "Q3 launch date" }),
    ).rejects.toThrow("Error: no memory at memory/q3-launch-date.md");

    // A hand-edited index line is not the shape memory_save writes, so the result says so.
    const [files] = [...fileSystem.disks.values()];
    files!.set(
      "memory/MEMORY.md",
      new TextEncoder().encode(
        "# Memory Index\n- [Launch owner](launch-owner.md) - edited by hand\n",
      ),
    );
    await expect(
      memory_delete.execute({ title: "Launch owner" }),
    ).resolves.toBe(
      "Deleted memory memory/launch-owner.md and found no line for it in memory/MEMORY.md.",
    );
    expect(sandboxExecPayloads()).toEqual([]);
  });

  it("deletes through the same slug memory_save and the policy derive", async () => {
    const ctx = workspaceCtx() as unknown as Record<string, unknown>;
    await (
      await memorySave(ctx)
    ).execute({
      title: "Owner's Slack handle!",
      description: "d",
      content: "c",
    });
    expect(diskText("memory/owner-s-slack-handle.md")).not.toBeNull();

    await (await memoryDelete(ctx)).execute({ title: "Owner's Slack handle!" });

    expect(diskText("memory/owner-s-slack-handle.md")).toBeNull();
    expect(diskText("memory/MEMORY.md")).toBe("# Memory Index\n");
  });

  it("refuses a read-only workspace, a disabled memory harness and a blank title", async () => {
    const readOnly = await memoryDelete(
      readonlyCtx() as unknown as Record<string, unknown>,
    );
    await expect(readOnly.execute({ title: "x" })).rejects.toThrow(
      "Error: workspace is read-only",
    );
    const ctx = workspaceCtx() as unknown as {
      workspaces: Array<{ config: Record<string, unknown> }>;
    };
    ctx.workspaces[0]!.config = {
      storage: { provider: "s3" },
      harness: { memory: { enabled: false } },
    };
    const disabled = await memoryDelete(
      ctx as unknown as Record<string, unknown>,
    );
    await expect(disabled.execute({ title: "x" })).rejects.toThrow(
      "Error: the memory harness is disabled for workspace notes",
    );
    const blank = await memoryDelete(
      workspaceCtx() as unknown as Record<string, unknown>,
    );
    await expect(blank.execute({ title: "  " })).rejects.toThrow(
      "Error: title must not be empty",
    );
    expect(microvmFetchMock).not.toHaveBeenCalled();
  });
});

describe("toWorkspaceRelative", () => {
  it("normalizes leading slashes and dots to workspace-relative paths", async () => {
    const { toWorkspaceRelative } =
      await import("../src/harness/tools/filesystem-utils.ts");
    expect(toWorkspaceRelative("/src/index.ts")).toBe("src/index.ts");
    expect(toWorkspaceRelative("./src/./index.ts")).toBe("src/index.ts");
    expect(toWorkspaceRelative("")).toBe(".");
    expect(toWorkspaceRelative("/")).toBe(".");
    expect(toWorkspaceRelative(".")).toBe(".");
  });

  it("rejects directory traversal anywhere in the path", async () => {
    const { toWorkspaceRelative } =
      await import("../src/harness/tools/filesystem-utils.ts");
    for (const path of [
      "../etc/passwd",
      "a/../../b",
      "..",
      "/a/b/..",
      "a/..",
    ]) {
      expect(() => toWorkspaceRelative(path)).toThrow(
        "directory traversal not allowed",
      );
    }
  });
});

// The sandbox's shell is this machine's bash in `workspace`, so a tool's script runs for real.
// `file-system file-version` and `replace` on a plain folder: inode and ctime name a version, and
// RACE runs right before the replace compares it, where another writer hurts most.
const FILE_SYSTEM_STUB = `#!/bin/sh
version() { stat -L -c %i-%z -- "$1"; }
case "$1" in
  file-version) version "$2" ;;
  replace) eval "$RACE"; [ "$(version "$5")" = "$3" ] || exit 3; mv -f "$4" "$5" ;;
esac
`;
const fileSystemStubDir = mkdtempSync(join(tmpdir(), "file-system-stub-"));
writeFileSync(join(fileSystemStubDir, "file-system"), FILE_SYSTEM_STUB, {
  mode: 0o755,
});

function runToolsIn(workspace: string, env?: Record<string, string>): void {
  microvmFetchMock.mockImplementation(
    async (url: string, init: { body: string }): Promise<Response> => {
      const { code } = JSON.parse(init.body);
      if (code.includes("mountpoint -q ")) {
        return microvmFetchResponse(url, init);
      }
      const run = Bun.spawnSync(["/bin/bash", "-c", code], {
        cwd: workspace,
        env: {
          ...process.env,
          PATH: `${fileSystemStubDir}:${process.env.PATH}`,
          ...env,
        },
      });

      return Response.json({
        ok: run.exitCode === 0,
        runtime: "bash",
        exit_code: run.exitCode,
        timed_out: false,
        duration_ms: 1,
        stdout: run.stdout.toString(),
        stderr: run.stderr.toString(),
      });
    },
  );
}

describe("formatRunText", () => {
  it("says the workspace is full when a write failed past its limit", () => {
    const run = (stderr: string, ok = true, notice?: string): string =>
      formatRunText(
        {
          ...(notice ? { notice: { mount: "", id: 1, text: notice } } : {}),
          ok: ok,
          runtime: "bash",
          exitCode: 1,
          stdout: "",
          stderr: stderr,
          durationMs: 1,
          provider: "daytona",
        },
        30,
      );

    expect(run("cp: error writing 'big': Disk quota exceeded\n")).toBe(
      "cp: error writing 'big': Disk quota exceeded\n[exit code 1; the workspace is full, delete files to write more]",
    );
    expect(run("Disk quota exceeded\n", false)).toContain(
      "the workspace is full",
    );
    expect(run("no such file\n")).toBe("no such file\n[exit code 1]");
    // Told once, also when an earlier command's notice says it before.
    expect(
      run(
        "Disk quota exceeded\n",
        true,
        "not saved: a (the disk is over its limit)",
      ).match(/the workspace is full/gi),
    ).toHaveLength(1);
  });
});
