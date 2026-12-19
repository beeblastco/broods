import { afterAll, describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";

import {
  attachProcess,
  killProcess,
  MAX_ATTACHED_PROCESSES,
  readProcess,
  startProcess,
  writeProcessStdin,
  type ProcessEvent,
  type ProcessTarget,
} from "../src/harness/sandbox/processes.ts";
import type {
  SandboxExecutor,
  SandboxRunRequest,
  SandboxRunResult,
} from "../src/harness/sandbox/types.ts";

// The scripts run in this host's bash, as a machine sandbox would run them.
const started: string[] = [];

afterAll((): void => {
  for (const id of started)
    for (const ext of [
      "pid",
      "log",
      "exit",
      "running",
      "stdin",
      "fifo",
      "tail",
      "eof",
    ])
      rmSync(`/tmp/broods-processes/${id}.${ext}`, { force: true });
});

async function start(
  target: ProcessTarget,
  command: string,
  options: { env?: Record<string, string> } = {},
): Promise<string> {
  const id = await startProcess(target, command, options);
  started.push(id);

  return id;
}

function hostTarget(scope: string): ProcessTarget {
  const executor: SandboxExecutor = {
    run: async (request: SandboxRunRequest): Promise<SandboxRunResult> => {
      const child = Bun.spawn(["bash", "-c", request.code], {
        env: { ...process.env, ...request.env },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);

      return {
        ok: exitCode === 0,
        runtime: "bash",
        exitCode: exitCode,
        stdout: stdout,
        stderr: stderr,
        durationMs: 0,
        provider: "machine",
      };
    },
  };

  return { executor: executor, reservationKey: "r", scope: scope };
}

async function events(
  stream: ReadableStream<Uint8Array>,
): Promise<ProcessEvent[]> {
  const text = await new Response(stream).text();

  return text
    .split("\n\n")
    .filter((frame) => frame.startsWith("data: "))
    .map((frame) => JSON.parse(frame.slice(6)) as ProcessEvent);
}

async function until<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
): Promise<T> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const value = await read();
    if (done(value)) return value;
    await Bun.sleep(100);
  }
  throw new Error("timed out");
}

describe("sandbox processes", () => {
  it("echoes stdin, resumes at a cursor without rereading, and exits when stdin closes", async () => {
    const target = hostTarget("echo");
    const id = await start(target, "cat", { env: { GREETING: "hi" } });
    expect(await writeProcessStdin(target, id, "hello\n", false)).toBe(
      "written",
    );
    const first = await until(
      () => readProcess(target, id, 0, 0),
      (read) => read.cursor > 0,
    );
    expect(first).toMatchObject({
      state: "running",
      output: "hello\n",
      cursor: 6,
    });
    const again = await readProcess(target, id, first.cursor, 0);
    expect(again.output).toBe("");
    expect(await writeProcessStdin(target, id, "", true)).toBe("written");
    const exited = await until(
      () => readProcess(target, id, first.cursor, 0),
      (read) => read.state === "exited",
    );
    expect(exited).toMatchObject({ exitCode: 0, output: "", cursor: 6 });
    expect(await writeProcessStdin(target, id, "late", false)).toBe("exited");
  });

  it("delivers stdin written just before a close even when the feeder lags", async () => {
    const target = hostTarget("lag");
    const id = await start(target, "cat");
    const feeder = (
      await Bun.file(`/tmp/broods-processes/${id}.tail`).text()
    ).trim();
    Bun.spawnSync(["kill", "-STOP", feeder]);
    const written = writeProcessStdin(target, id, "late close\n", true);
    await Bun.sleep(200);
    Bun.spawnSync(["kill", "-CONT", feeder]);
    expect(await written).toBe("written");
    const exited = await until(
      () => readProcess(target, id, 0, 0),
      (read) => read.state === "exited",
    );
    expect(exited).toMatchObject({ exitCode: 0, output: "late close\n" });
  });

  it("gives the process its own env and records an exit inside the command", async () => {
    const target = hostTarget("env");
    const id = await start(target, 'echo "$GREETING"; exit 3', {
      env: { GREETING: "hi" },
    });
    const read = await until(
      () => readProcess(target, id, 0, 0),
      (value) => value.state === "exited",
    );
    expect(read).toMatchObject({ output: "hi\n", exitCode: 3 });
  });

  it("kills the whole group and answers unknown for an id it never started", async () => {
    const target = hostTarget("kill");
    const id = await start(target, "sleep 300 & sleep 300");
    expect(await killProcess(target, id)).toMatchObject({
      state: "exited",
      exitCode: 143,
    });
    expect(
      await killProcess(target, "proc_00000000000000000000000000000000"),
    ).toMatchObject({ state: "unknown" });
  });

  it("never splits a character across reads", async () => {
    const target = hostTarget("utf8");
    const id = await start(target, "printf 'a\\xc3'; cat");
    const partial = await until(
      () => readProcess(target, id, 0, 0),
      (read) => read.cursor > 0,
    );
    expect(partial).toMatchObject({ output: "a", cursor: 1 });
    await writeProcessStdin(target, id, "\u00a9", true);
    const rest = await until(
      () => readProcess(target, id, 1, 0),
      (read) => read.state === "exited",
    );
    expect(rest).toMatchObject({ output: "\ufffd\u00a9", cursor: 4 });
  });

  it("caps attached sessions per instance and hands a process to the latest exclusive attach", async () => {
    const target = hostTarget("cap");
    const id = await start(target, "cat");
    const first = attachProcess(target, id, 0);
    const shared = Array.from({ length: MAX_ATTACHED_PROCESSES - 1 }, () =>
      attachProcess(target, id, 0, { shared: true }),
    );
    expect(shared.every((stream) => stream !== null)).toBe(true);
    expect(attachProcess(target, id, 0, { shared: true })).toBeNull();
    const second = attachProcess(target, id, 0);
    expect(second).not.toBeNull();
    await killProcess(target, id);
    const [taken, kept] = await Promise.all([
      events(first as ReadableStream<Uint8Array>),
      events(second as ReadableStream<Uint8Array>),
      ...shared.map((stream) => events(stream as ReadableStream<Uint8Array>)),
    ]);
    expect(taken.at(-1)).toEqual({
      type: "detached",
      reason: "another client attached",
    });
    expect(kept.at(-1)).toMatchObject({ type: "exit", exitCode: 143 });
  });
});
