import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import type {
  MachineExecFrame,
  MachineCoreFrame,
  MachineDaemonFrame,
} from "../../../apps/core/src/shared/machine-socket.ts";
import {
  resolveMachineTarget,
  runExec,
  runMachineDaemon,
} from "../src/cli/machine.ts";
import { StageSessionRefusedError } from "../src/observability-client.ts";
import { findProjectRoot } from "../src/runtime-config.ts";
import { startFakeCore } from "./fixtures/fake-core.ts";

const REMEMBERED = { project: "remembered-app", stage: "staging" };

const servers: Bun.Server<undefined>[] = [];
const workdirs: string[] = [];

afterEach(async (): Promise<void> => {
  for (const server of servers.splice(0)) await server.stop(true);
  for (const dir of workdirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

test("findProjectRoot walks up past env files that name no project", async (): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), "broods-project-"));
  workdirs.push(root);
  const nested = join(root, "apps", "web", "src");
  await mkdir(nested, { recursive: true });
  await writeFile(join(root, ".env.local"), "BROODS_PROJECT=demo-app\n");
  await writeFile(join(root, "apps", "web", ".env.local"), "PORT=3000\n");

  expect(findProjectRoot(nested)).toBe(root);
  expect(findProjectRoot(root)).toBe(root);
});

test("findProjectRoot finds nothing outside a project", async (): Promise<void> => {
  const dir = await mkdtemp(join(tmpdir(), "broods-empty-"));
  workdirs.push(dir);

  expect(findProjectRoot(dir)).toBeUndefined();
});

test("resolveMachineTarget prefers a named project over the remembered one", (): void => {
  expect(
    resolveMachineTarget({ project: "demo-app", stage: "dev" }, REMEMBERED),
  ).toEqual({ project: "demo-app", stage: "dev", remembered: false });
});

test("resolveMachineTarget falls back to the remembered target outside a project", (): void => {
  expect(resolveMachineTarget({}, REMEMBERED)).toEqual({
    ...REMEMBERED,
    remembered: true,
  });
  expect(resolveMachineTarget({ stage: "qa" }, REMEMBERED)).toEqual({
    project: REMEMBERED.project,
    stage: "qa",
    remembered: true,
  });
});

test("resolveMachineTarget never borrows the remembered stage for another project", (): void => {
  expect((): unknown =>
    resolveMachineTarget({ project: "demo-app" }, REMEMBERED),
  ).toThrow("Stage name is required");
});

test("resolveMachineTarget says how to fix a missing project", (): void => {
  expect((): unknown => resolveMachineTarget({}, undefined)).toThrow(
    "Run it once inside the project folder, or pass --project <name> --stage <name>.",
  );
});

test("runExec runs bash on this machine with the frame's cwd and env", async (): Promise<void> => {
  const result = await runExec(
    exec({ code: "echo $GREETING $(hostname); pwd", env: { GREETING: "hi" } }),
    "/tmp",
  );

  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain(`hi ${hostname()}`);
  expect(
    result.stdout.trim().endsWith("/tmp") ||
      result.stdout.includes("/private/tmp"),
  ).toBe(true);
  expect(result.timedOut).toBe(false);
});

test("runExec keeps the CLI's BROODS_ credentials out of the agent's shell", async (): Promise<void> => {
  process.env.BROODS_API_KEY = "bsk_secret";
  try {
    const result = await runExec(
      exec({ code: 'echo "${BROODS_API_KEY:-unset} $HOME"' }),
      process.cwd(),
    );

    expect(result.stdout).toContain("unset");
    expect(result.stdout).not.toContain("bsk_secret");
    expect(result.stdout).toContain(process.env.HOME ?? "");
  } finally {
    delete process.env.BROODS_API_KEY;
  }
});

test("runExec kills a command at the timeout and says so", async (): Promise<void> => {
  const result = await runExec(
    exec({ code: "sleep 5; echo late", timeoutSeconds: 1 }),
    process.cwd(),
  );

  expect(result.timedOut).toBe(true);
  expect(result.stdout).not.toContain("late");
  expect(result.durationMs).toBeLessThan(3_000);
});

test("runExec kills a running command when the socket lifetime aborts", async (): Promise<void> => {
  const lifetime = new AbortController();
  const pending = runExec(
    exec({ code: "sleep 5; echo late", timeoutSeconds: 10 }),
    process.cwd(),
    lifetime.signal,
  );
  setTimeout((): void => lifetime.abort(), 100);
  const result = await pending;

  expect(result.exitCode).toBeNull();
  expect(result.stderr).toContain("stopped: the daemon closed its socket");
  expect(result.stdout).not.toContain("late");
  expect(result.durationMs).toBeLessThan(2_000);
});

test("runExec cuts output at the limit and reports the exit code", async (): Promise<void> => {
  const result = await runExec(
    exec({ code: "yes | head -c 5000; exit 3", outputLimitBytes: 100 }),
    process.cwd(),
  );

  expect(result.exitCode).toBe(3);
  expect(result.truncated).toBe(true);
  expect(result.stdout).toContain("[output truncated]");
  expect(result.stdout.length).toBeLessThan(200);
});

test("the daemon says hello, answers an exec, and stops on a refusal", async (): Promise<void> => {
  const core = startFakeCore((frame): MachineCoreFrame | null =>
    frame.type === "hello" ? exec({ code: "echo from-daemon" }) : null,
  );
  servers.push(core.server);
  const lines: string[] = [];

  await expect(
    runMachineDaemon({
      credential: async (): Promise<string> => "key",
      baseUrl: core.url,
      cwd: process.cwd(),
      log: (line: string): void => {
        lines.push(line);
      },
      sandbox: "my-mac",
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow("Replaced by a newer connection");

  expect(core.received[0]).toMatchObject({
    type: "hello",
    sandbox: "my-mac",
    hostname: hostname(),
  });
  expect(core.received[1]).toMatchObject({
    type: "result",
    stdout: "from-daemon\n",
  });
  expect(lines.slice(0, 2)).toEqual([
    "connected as my-mac (sbx_1)",
    "$ echo from-daemon",
  ]);
});

test("the daemon stops without connecting when it is stopped during a stalled credential mint", async (): Promise<void> => {
  const core = startFakeCore((): MachineCoreFrame | null => null);
  servers.push(core.server);
  const controller = new AbortController();

  await runMachineDaemon({
    credential: (): Promise<string> => {
      setTimeout((): void => controller.abort(), 10);

      return new Promise<string>((): void => {});
    },
    baseUrl: core.url,
    cwd: process.cwd(),
    log: (): void => {},
    sandbox: "my-mac",
    signal: controller.signal,
  });

  expect(core.received).toEqual([]);
});

test("the daemon never connects when it is stopped during a credential mint that answers", async (): Promise<void> => {
  const core = startFakeCore((): MachineCoreFrame | null => null);
  servers.push(core.server);
  const controller = new AbortController();

  await runMachineDaemon({
    credential: async (): Promise<string> => {
      controller.abort();

      return "key";
    },
    baseUrl: core.url,
    cwd: process.cwd(),
    log: (): void => {},
    sandbox: "my-mac",
    signal: controller.signal,
  });

  expect(core.received).toEqual([]);
});

test("the daemon stops at once on a socket whose close is never answered", async (): Promise<void> => {
  class SilentSocket {
    readonly OPEN = 1;
    readonly readyState = 1;
    close(): void {}
    send(): void {}
  }
  const realWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = SilentSocket as unknown as typeof WebSocket;
  const controller = new AbortController();
  setTimeout((): void => controller.abort(), 10);

  try {
    await runMachineDaemon({
      credential: async (): Promise<string> => "key",
      baseUrl: "http://127.0.0.1:1",
      cwd: process.cwd(),
      log: (): void => {},
      sandbox: "my-mac",
      signal: controller.signal,
    });
  } finally {
    globalThis.WebSocket = realWebSocket;
  }

  expect(controller.signal.aborted).toBe(true);
});

test("the daemon stops when the stage session is refused", async (): Promise<void> => {
  await expect(
    runMachineDaemon({
      baseUrl: "http://127.0.0.1:9",
      credential: async (): Promise<string> => {
        throw new StageSessionRefusedError("Open stage session failed: 401");
      },
      cwd: process.cwd(),
      log: (): void => {},
      sandbox: "my-mac",
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow("Open stage session failed: 401");
});

test("the daemon retries when minting a stage session fails in transit", async (): Promise<void> => {
  const core = startFakeCore((frame): MachineCoreFrame | null =>
    frame.type === "hello" ? exec({ code: "true" }) : null,
  );
  servers.push(core.server);
  const lines: string[] = [];
  let calls = 0;

  await expect(
    runMachineDaemon({
      baseUrl: core.url,
      credential: async (): Promise<string> => {
        calls += 1;
        if (calls === 1) throw new Error("network down");

        return "key";
      },
      cwd: process.cwd(),
      log: (line: string): void => {
        lines.push(line);
      },
      sandbox: "my-mac",
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow("Replaced by a newer connection");

  expect(calls).toBe(2);
  expect(lines[0]).toStartWith("stage session unavailable (network down)");
});

test("the daemon hands core a fresh ticket before the one it holds expires", async (): Promise<void> => {
  const core = startFakeCore((frame): MachineCoreFrame | null =>
    frame.type === "hello"
      ? { type: "ready", sandboxId: "sbx_1", expiresInMs: 2_000 }
      : null,
  );
  servers.push(core.server);
  let calls = 0;
  const startedAt = Date.now();

  await expect(
    runMachineDaemon({
      baseUrl: core.url,
      credential: async (): Promise<string> => {
        calls += 1;

        return `ticket-${calls}`;
      },
      cwd: process.cwd(),
      log: (): void => {},
      sandbox: "my-mac",
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow("Replaced by a newer connection");

  expect(
    core.received.map((frame): MachineDaemonFrame["type"] => frame.type),
  ).toEqual(["hello", "credential"]);
  expect(core.received[1]).toEqual({ type: "credential", token: "ticket-2" });
  expect(Date.now() - startedAt).toBeLessThan(2_000);
});

function exec(overrides: Partial<MachineExecFrame>): MachineExecFrame {
  return {
    type: "exec",
    id: "exec-1",
    code: "true",
    timeoutSeconds: 10,
    outputLimitBytes: 64 * 1024,
    ...overrides,
  };
}
