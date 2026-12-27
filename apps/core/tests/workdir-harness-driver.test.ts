import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Sandbox } from "@mv37/workdir";
import {
  WorkdirHarnessDriver,
  type WorkdirHarnessDriverOptions,
} from "../src/harness/sandbox/workdir-harness-driver.ts";
import {
  HARNESS_FILE_MAX_BYTES,
  HARNESS_OUTPUT_MAX_BYTES,
} from "../src/harness/sandbox/harness-shell-process.ts";
import { stubPublicDns } from "./helpers/http.ts";
import {
  SandboxFileTooLargeError,
  SandboxOutputTooLargeError,
} from "../src/shared/errors.ts";
import {
  type FakeHarnessProcess,
  harnessLookOutput,
  isHarnessLook,
} from "./helpers/harness-look.ts";

const encoder = new TextEncoder();

describe("WorkdirHarnessDriver", () => {
  test("maps an existing core reservation to command, file, port, and lifecycle operations", async () => {
    const fake = fakeWorkdir();
    const executor = fakeExecutor(fake.sandbox, true);
    const driver = new WorkdirHarnessDriver(
      driverOptions(),
      executor.value as never,
    );
    const signal = new AbortController().signal;

    const created = await driver.createSession({
      sessionId: "session-1",
      identity: "bootstrap-v1",
      abortSignal: signal,
    });

    expect(created.isFirstCreate).toBe(true);
    expect(created.session.id).toBe("workdir-1");
    expect(created.session.defaultWorkingDirectory).toBe("/workspace");
    expect(created.session.ports).toEqual([4_321]);
    expect(executor.acquisitions).toEqual([
      { reservationKey: "acct:agent:harness", abortSignal: signal },
    ]);

    expect(await created.session.runCommand({ command: "echo hello" })).toEqual(
      {
        exitCode: 0,
        stdout: "hello\n",
        stderr: "warning\n",
      },
    );
    expect(fake.launchCommands[0]).toContain("&\n__attempt=0");

    await created.session.writeFile({
      path: "/workspace/data.bin",
      content: new Uint8Array([0, 1, 255]),
    });
    expect(
      await created.session.readFile({ path: "/workspace/data.bin" }),
    ).toEqual(new Uint8Array([0, 1, 255]));
    expect(
      await created.session.readFile({ path: "/workspace/missing" }),
    ).toBeNull();
    const restoreDns = stubPublicDns();
    const portUrl = new URL(
      await created.session.getPortUrl!({ port: 4_321, protocol: "ws" }),
    );
    restoreDns();
    expect(portUrl.origin + portUrl.pathname).toBe(
      "wss://workdir.example.test/ports/4321",
    );
    expect(portUrl.searchParams.get("key")).toBe("test-key");

    await created.session.stop();
    await created.session.destroy?.();
    expect(executor.suspensions).toEqual([
      { reservationKey: "acct:agent:harness" },
    ]);
    expect(executor.releases).toEqual([
      { reservationKey: "acct:agent:harness" },
    ]);
  });

  test("hands out a port URL of an account's own host only at a public address", async () => {
    const driver = new WorkdirHarnessDriver(
      driverOptions(),
      fakeExecutor(fakeWorkdir().sandbox, true).value as never,
    );
    const { session } = await driver.createSession({
      identity: "bootstrap-v1",
    });
    const portUrl = async (protocol: "http" | "ws" = "ws"): Promise<string> =>
      await session.getPortUrl!({ port: 4_321, protocol: protocol });

    let restoreDns = stubPublicDns("10.0.0.5");
    try {
      await expect(portUrl()).rejects.toThrow(/private address/);
      restoreDns();
      restoreDns = stubPublicDns();
      expect(await portUrl()).toStartWith(
        "wss://workdir.example.test/ports/4321",
      );
      await expect(portUrl("http")).rejects.toThrow(/needs TLS/);
    } finally {
      restoreDns();
    }
  });

  test("refuses a symlinked file over the harness read cap before buffering it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "workdir-harness-"));
    try {
      const target = join(dir, "huge.bin");
      await writeFile(target, "");
      await truncate(target, HARNESS_FILE_MAX_BYTES + 1);
      await symlink(target, join(dir, "link.bin"));
      const fake = fakeWorkdir({ realBashUnder: dir });
      const driver = new WorkdirHarnessDriver(
        driverOptions(),
        fakeExecutor(fake.sandbox, true).value as never,
      );
      const { session } = await driver.createSession({
        identity: "bootstrap-v1",
      });

      const read = session.readFile({ path: join(dir, "link.bin") });

      await expect(read).rejects.toBeInstanceOf(SandboxFileTooLargeError);
      await expect(read).rejects.toThrow(
        `is ${HARNESS_FILE_MAX_BYTES + 1} bytes, over the`,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("returns a multi-megabyte find listing whole, so every match parses", async () => {
    const noise = Array.from(
      { length: 40_000 },
      (_, i) => `/workspace/node_modules/pkg-${i}/dist/index.js`,
    );
    const matches = Array.from(
      { length: 175 },
      (_, i) => `/workspace/apps/core/src/module-${i}.ts`,
    );
    const listing = `${[...noise, ...matches].join("\n")}\n`;
    const fake = fakeWorkdir({ processStdout: encoder.encode(listing) });
    const driver = new WorkdirHarnessDriver(
      driverOptions(),
      fakeExecutor(fake.sandbox, true).value as never,
    );
    const { session } = await driver.createSession({
      identity: "bootstrap-v1",
    });
    const glob = new Bun.Glob("/workspace/apps/core/src/**/*.ts");

    const { stdout } = await session.runCommand({
      command: "find /workspace -type f -print",
    });

    expect(listing.length).toBeGreaterThan(1024 * 1024);
    expect(stdout).toBe(listing);
    expect(stdout.split("\n").filter((path) => glob.match(path))).toEqual(
      matches,
    );
  });

  test("kills a still-running command past the output cap and stops polling it", async () => {
    const fake = fakeWorkdir({
      processRunsUntilKilled: true,
      processStdout: new Uint8Array(HARNESS_OUTPUT_MAX_BYTES + 1).fill(120),
    });
    const driver = new WorkdirHarnessDriver(
      driverOptions(),
      fakeExecutor(fake.sandbox, true).value as never,
    );
    const { session } = await driver.createSession({
      identity: "bootstrap-v1",
    });

    const run = session.runCommand({ command: "cat big.bin" });

    await expect(run).rejects.toBeInstanceOf(SandboxOutputTooLargeError);
    expect(fake.killCalls).toBe(1);
    expect(fake.runningProcesses).toBe(0);
    await expect(run).rejects.toThrow("stdout is over the 16 MiB");
    const execCalls = fake.execCalls;
    await Bun.sleep(200);
    expect(fake.execCalls).toBe(execCalls);
  });

  test("leaves a shared machine running when one session ends", async () => {
    const fake = fakeWorkdir();
    const executor = fakeExecutor(fake.sandbox, false);
    const driver = new WorkdirHarnessDriver(
      { ...driverOptions(), shared: true },
      executor.value as never,
    );

    const created = await driver.createSession({
      sessionId: "session-1",
      identity: "bootstrap-v1",
    });
    await created.session.stop();
    await created.session.destroy?.();

    expect(executor.suspensions).toEqual([]);
    expect(executor.releases).toEqual([]);
    expect(executor.acquisitions).toEqual([
      { reservationKey: "acct:agent:harness", shared: true },
    ]);
  });

  test("threads the invoking run's metadata into acquire and resume", async () => {
    const fake = fakeWorkdir();
    const executor = fakeExecutor(fake.sandbox, true);
    const options = driverOptions();
    delete options.bootstrapIdentity;
    options.metadata = {
      traceId: "trace-abc",
      taskId: "task-1",
      agentId: "agent-9",
      conversationKey: "conv-7",
    };
    const driver = new WorkdirHarnessDriver(options, executor.value as never);

    await driver.createSession({ identity: "bootstrap-v1" });
    await driver.resumeSession?.({ sessionId: "session-1" });

    expect(executor.acquisitions).toEqual([
      { reservationKey: "acct:agent:harness", metadata: options.metadata },
    ]);
    expect(executor.resumptions).toEqual([
      { reservationKey: "acct:agent:harness", metadata: options.metadata },
    ]);
  });

  test("resumes the same reservation and rejects a mismatched bootstrap identity", async () => {
    const fake = fakeWorkdir();
    const executor = fakeExecutor(fake.sandbox, false);
    const driver = new WorkdirHarnessDriver(
      driverOptions(),
      executor.value as never,
    );

    await expect(
      driver.createSession({ identity: "other-bootstrap" }),
    ).rejects.toThrow("bootstrap identity does not match");

    const resumed = await driver.resumeSession?.({ sessionId: "session-1" });
    expect(resumed?.id).toBe("workdir-1");
    expect(executor.resumptions).toEqual([
      { reservationKey: "acct:agent:harness" },
    ]);
    expect(executor.acquisitions).toHaveLength(0);
  });

  test("accepts the recipe identity supplied dynamically by HarnessAgent", async () => {
    const fake = fakeWorkdir();
    const executor = fakeExecutor(fake.sandbox, true);
    const options = driverOptions();
    delete options.bootstrapIdentity;
    const driver = new WorkdirHarnessDriver(options, executor.value as never);

    await expect(
      driver.createSession({ identity: "recipe-derived-at-runtime" }),
    ).resolves.toMatchObject({ isFirstCreate: true });
  });

  test("kills a running Workdir process and rejects with the abort reason", async () => {
    const launched = Promise.withResolvers<void>();
    const fake = fakeWorkdir({
      processRunsUntilKilled: true,
      onLaunch: launched.resolve,
    });
    const executor = fakeExecutor(fake.sandbox, true);
    const driver = new WorkdirHarnessDriver(
      driverOptions(),
      executor.value as never,
    );
    const { session } = await driver.createSession({
      identity: "bootstrap-v1",
    });
    const controller = new AbortController();
    const failure = new DOMException("turn cancelled", "AbortError");

    const command = session.runCommand({
      command: "sleep 60",
      abortSignal: controller.signal,
    });
    await launched.promise;
    controller.abort(failure);

    await expect(command).rejects.toBe(failure);
    await Bun.sleep(0);
    expect(fake.killCalls).toBe(1);
  });

  test("sends no later piece of a large stdin write once the run is stopped", async () => {
    const run = new AbortController();
    let pieces = 0;
    const { sandbox } = fakeWorkdir({
      processRunsUntilKilled: true,
      onStdin: (): void => {
        pieces += 1;
        run.abort(new Error("run stopped"));
      },
    });
    const driver = new WorkdirHarnessDriver(
      driverOptions(),
      fakeExecutor(sandbox, true).value as never,
    );
    const { session } = await driver.createSession({
      identity: "bootstrap-v1",
    });
    const spawned = await session.spawnCommand({
      command: "cat",
      stdin: true,
      abortSignal: run.signal,
    });

    await expect(
      spawned.stdin!.getWriter().write(new Uint8Array(96 * 1024)),
    ).rejects.toThrow("run stopped");
    expect(pieces).toBe(1);
  });

  test("merges configured environment variables into each Harness command", async () => {
    const fake = fakeWorkdir();
    const executor = fakeExecutor(fake.sandbox, true);
    const options = driverOptions();
    options.config.envVars = {
      CONFIGURED: "base",
      OVERRIDDEN: "configured",
      OMITTED: undefined,
    };
    const driver = new WorkdirHarnessDriver(options, executor.value as never);
    const { session } = await driver.createSession({
      identity: "bootstrap-v1",
    });

    await session.runCommand({
      command: "env",
      env: { OVERRIDDEN: "per-command", COMMAND_ONLY: "value" },
    });

    expect(fake.launchEnvs).toEqual([
      {
        CONFIGURED: "base",
        OVERRIDDEN: "per-command",
        COMMAND_ONLY: "value",
      },
    ]);
  });

  test("drains all buffered output after a Workdir process exits", async () => {
    const expected = "x".repeat(64 * 1024 * 2 + 17);
    const fake = fakeWorkdir({ processStdout: encoder.encode(expected) });
    const executor = fakeExecutor(fake.sandbox, true);
    const driver = new WorkdirHarnessDriver(
      driverOptions(),
      executor.value as never,
    );
    const { session } = await driver.createSession({
      identity: "bootstrap-v1",
    });

    expect(
      (await session.runCommand({ command: "generate output" })).stdout,
    ).toBe(expected);
  });

  test("rejects a spawned process wait when its signal aborts after launch", async () => {
    const launched = Promise.withResolvers<void>();
    const fake = fakeWorkdir({
      processRunsUntilKilled: true,
      onLaunch: launched.resolve,
    });
    const executor = fakeExecutor(fake.sandbox, true);
    const driver = new WorkdirHarnessDriver(
      driverOptions(),
      executor.value as never,
    );
    const { session } = await driver.createSession({
      identity: "bootstrap-v1",
    });
    const controller = new AbortController();
    const failure = new DOMException("spawn cancelled", "AbortError");

    const process = await session.spawnCommand({
      command: "sleep 60",
      abortSignal: controller.signal,
    });
    await launched.promise;
    const waiting = process.wait();
    controller.abort(failure);

    await expect(waiting).rejects.toBe(failure);
    await Bun.sleep(0);
    expect(fake.killCalls).toBe(1);
  });

  test("releases a newly claimed reservation when creation is aborted after allocation", async () => {
    const fake = fakeWorkdir();
    const controller = new AbortController();
    const failure = new DOMException(
      "cancelled after allocation",
      "AbortError",
    );
    const executor = fakeExecutor(fake.sandbox, true, () =>
      controller.abort(failure),
    );
    const driver = new WorkdirHarnessDriver(
      driverOptions(),
      executor.value as never,
    );

    await expect(
      driver.createSession({
        identity: "bootstrap-v1",
        abortSignal: controller.signal,
      }),
    ).rejects.toBe(failure);
    expect(executor.releases).toEqual([
      { reservationKey: "acct:agent:harness" },
    ]);
  });
});

function driverOptions(): WorkdirHarnessDriverOptions {
  return {
    reservationKey: "acct:agent:harness",
    bootstrapIdentity: "bootstrap-v1",
    config: {
      provider: "sandbox",
      persistent: true,
      options: {
        workdirUrl: "https://workdir.example.test",
        apiKey: "test-key",
      },
    },
    defaultWorkingDirectory: "/workspace",
    ports: [4_321],
  };
}

function fakeExecutor(
  sandbox: Sandbox,
  isFirstCreate: boolean,
  afterAcquire?: () => void,
) {
  const acquisitions: unknown[] = [];
  const resumptions: unknown[] = [];
  const suspensions: unknown[] = [];
  const releases: unknown[] = [];

  return {
    acquisitions: acquisitions,
    resumptions: resumptions,
    suspensions: suspensions,
    releases: releases,
    value: {
      acquireHarnessReservation: async function (request: unknown) {
        acquisitions.push(request);
        afterAcquire?.();

        return { sandbox: sandbox, isFirstCreate: isFirstCreate };
      },
      resumeHarnessReservation: async function (request: unknown) {
        resumptions.push(request);

        return sandbox;
      },
      suspend: async function (request: unknown) {
        suspensions.push(request);
      },
      release: async function (request: unknown) {
        releases.push(request);
      },
    },
  };
}

function fakeWorkdir(
  options: {
    processRunsUntilKilled?: boolean;
    processStdout?: Uint8Array;
    onLaunch?: () => void;
    onStdin?: () => void;
    realBashUnder?: string;
  } = {},
): {
  sandbox: Sandbox;
  launchCommands: string[];
  launchEnvs: (Record<string, string> | undefined)[];
  readonly killCalls: number;
  readonly execCalls: number;
  readonly runningProcesses: number;
} {
  const files = new Map<string, Uint8Array>();
  const temporaryFiles = new Map<string, string>();
  const processes = new Map<string, FakeHarnessProcess>();
  const launchEnvs: Array<Record<string, string> | undefined> = [];
  const launchCommands: string[] = [];
  let killCalls = 0;
  let execCalls = 0;

  const sandbox = {
    id: "workdir-1",
    exec: async function (
      command: string,
      execOptions?: { env?: Record<string, string> },
    ) {
      execCalls += 1;
      if (options.realBashUnder && command.includes(options.realBashUnder)) {
        const run = Bun.spawnSync(["bash", "-c", command]);

        return result(
          run.stdout.toString(),
          run.exitCode ?? 1,
          run.stderr.toString(),
        );
      }
      const processRoot = command.match(
        /(\/tmp\/broods-harness-process-[0-9a-f-]+)/,
      )?.[1];
      if (command.includes("setsid bash") && processRoot) {
        launchCommands.push(command);
        launchEnvs.push(execOptions?.env);
        processes.set(processRoot, {
          stdout: options.processStdout ?? encoder.encode("hello\n"),
          stderr: encoder.encode("warning\n"),
          exitCode: 0,
          running: options.processRunsUntilKilled === true,
        });
        options.onLaunch?.();

        return result();
      }

      if (command.includes("base64 -d >&6")) options.onStdin?.();
      if (command.includes("kill -TERM") && processRoot) {
        killCalls += 1;
        const process = processes.get(processRoot);
        if (process) {
          process.running = false;
          process.exitCode = 143;
        }

        return result();
      }

      if (isHarnessLook(command) && processRoot) {
        return result(harnessLookOutput(command, processes.get(processRoot)));
      }

      const chunk = command.match(/tail -c \+(\d+) .* head -c (\d+)/);
      if (chunk && processRoot) {
        const process = processes.get(processRoot);
        const stream = command.includes(".stderr")
          ? process?.stderr
          : process?.stdout;
        if (!stream) return result("", 44);
        const start = Number(chunk[1]) - 1;

        return result(
          `${stream.byteLength} 1 0\n${Buffer.from(
            stream.slice(start, start + Number(chunk[2])),
          ).toString("base64")}`,
        );
      }

      const read = command.match(/head -c \d+ '([^']+)' \| base64/);
      if (read) {
        const content = files.get(read[1]!);
        if (content === undefined) return result("", 44);

        return result(Buffer.from(content).toString("base64"));
      }

      const write = command.match(/base64 -d '([^']+)' > '([^']+)'/);
      if (write) {
        const encoded = temporaryFiles.get(write[1]!);
        if (encoded === undefined) return result("", 1, "missing upload");
        files.set(write[2]!, new Uint8Array(Buffer.from(encoded, "base64")));

        return result();
      }

      return result();
    },
    writeFile: async function (path: string, content: string) {
      temporaryFiles.set(`/workspace/${path.replace(/^\/+/, "")}`, content);
    },
    exposePort: async function (port: number) {
      return `https://workdir.example.test/ports/${port}`;
    },
  } as unknown as Sandbox;

  return {
    sandbox: sandbox,
    launchCommands: launchCommands,
    launchEnvs: launchEnvs,
    get killCalls() {
      return killCalls;
    },
    get execCalls() {
      return execCalls;
    },
    get runningProcesses() {
      return [...processes.values()].filter((process) => process.running)
        .length;
    },
  };
}

function result(
  stdout = "",
  exit_code = 0,
  stderr = "",
): { stdout: string; stderr: string; exit_code: number } {
  return { stdout: stdout, stderr: stderr, exit_code: exit_code };
}
