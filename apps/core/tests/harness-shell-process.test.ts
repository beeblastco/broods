import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClientError } from "@broods/convex/model/clientError";
import {
  HARNESS_OUTPUT_MAX_BYTES,
  type HarnessShellExecutor,
  HarnessShellProcess,
  readFileChunk,
  readHarnessStream,
} from "../src/harness/sandbox/harness-shell-process.ts";
import { BudgetExhaustedError } from "../src/harness/plan-limits.ts";
import { SandboxGoneError } from "../src/harness/sandbox/utils.ts";
import { SandboxOutputTooLargeError } from "../src/shared/errors.ts";
import { harnessLookOutput, isHarnessLook } from "./helpers/harness-look.ts";

const CHUNK_BYTES = 180 * 1024;
const SLOW_KILL_MS = 1000;

const bash: HarnessShellExecutor = {
  parallel: true,
  exec: async function (command) {
    const run = Bun.spawn(["bash", "-c", command], { stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(run.stdout).text(),
      new Response(run.stderr).text(),
      run.exited,
    ]);

    return { exitCode: exitCode, stdout: stdout, stderr: stderr };
  },
};

afterEach(() => {
  setSystemTime();
});

describe("harness shell process", () => {
  test("fails past the output cap holding at most the cap plus one chunk", async () => {
    let produced = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull: function (controller) {
          produced += CHUNK_BYTES;
          controller.enqueue(new Uint8Array(CHUNK_BYTES).fill(120));
        },
        cancel: function () {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );

    const read = readHarnessStream(stream, "stdout");

    await expect(read).rejects.toBeInstanceOf(SandboxOutputTooLargeError);
    expect(produced).toBeLessThanOrEqual(
      HARNESS_OUTPUT_MAX_BYTES + CHUNK_BYTES,
    );
    expect(cancelled).toBe(true);
  });

  test("returns an abort at once while a slow kill runs on", async () => {
    const sandbox = slowKillSandbox(new Uint8Array());
    const controller = new AbortController();
    const failure = new DOMException("run stopped", "AbortError");
    const process = await HarnessShellProcess.start({
      executor: sandbox.executor,
      command: "sleep 60",
      workingDirectory: "/workspace",
      abortSignal: controller.signal,
    });
    const started = performance.now();
    setTimeout(() => controller.abort(failure), 100);

    await expect(process.collect()).rejects.toBe(failure);
    expect(performance.now() - started).toBeLessThan(SLOW_KILL_MS / 2);
    expect(sandbox.killed).toBe(false);
  });

  test("waits for a slow kill past the output cap and throws the output error", async () => {
    const sandbox = slowKillSandbox(
      new Uint8Array(HARNESS_OUTPUT_MAX_BYTES + 1).fill(120),
    );
    const process = await HarnessShellProcess.start({
      executor: sandbox.executor,
      command: "cat big.bin",
      workingDirectory: "/workspace",
      abortSignal: new AbortController().signal,
    });

    await expect(process.collect()).rejects.toBeInstanceOf(
      SandboxOutputTooLargeError,
    );
    expect(sandbox.killed).toBe(true);
  });

  test("reports the exit code of a command checked while that code is being written", async () => {
    const process = await HarnessShellProcess.start({
      executor: {
        exec: async function (command) {
          const root = /[^']*broods-harness-process-[^.]*/.exec(command)![0];
          if (command.includes("setsid")) {
            return bash.exec(`: > ${root}.running; : > ${root}.exit`);
          }
          const result = await bash.exec(command);
          if (isHarnessLook(command)) {
            await bash.exec(`echo 7 > ${root}.exit; rm -f ${root}.running`);
          }

          return result;
        },
      },
      command: "exit 7",
      workingDirectory: "/",
    });

    expect(await process.wait()).toEqual({ exitCode: 7 });
  });

  test("never runs a command whose launch it reported as failed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "harness-launch-"));
    const release = join(dir, "release");
    let root = join(dir, "unset");
    try {
      const launch = HarnessShellProcess.start({
        executor: {
          exec: function (command) {
            root = /[^']*broods-harness-process-[^.]*/.exec(command)![0];

            // The command may start only once the launch gave up, and `wait` sees it through.
            return bash.exec(
              `trap 'touch ${release}; wait' EXIT; setsid() { until [ -f ${release} ]; do sleep 0.01; done; "$@"; }\n${command}`,
            );
          },
        },
        command: `echo ran > ${dir}/ran`,
        workingDirectory: "/",
      });

      await expect(launch).rejects.toThrow("Sandbox failed to spawn command");
      expect(await Bun.file(join(dir, "ran")).exists()).toBe(false);
      expect((await bash.exec(`ls ${root}.*`)).stdout).toBe("");
    } finally {
      await bash.exec(`rm -rf ${dir} ${root}.*`);
    }
  });

  // skip: needs `setsid`, which macOS lacks; CI runs it.
  test.skipIf(!Bun.which("setsid"))(
    "kills the children of a command whose launch it reported as failed",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "harness-launch-"));
      const child = join(dir, "child");
      try {
        const launch = HarnessShellProcess.start({
          executor: {
            exec: function (command) {
              // The launch looks for a pid file that never comes while the command already runs.
              const blind = command.replaceAll(".pid' ]", ".none' ]");

              return bash.exec(
                `sleep() { until [ -s ${child} ]; do command sleep 0.01; done; }\n${blind}`,
              );
            },
          },
          command: `sleep 60 & echo $! > ${child}; wait`,
          workingDirectory: "/",
        });

        await expect(launch).rejects.toThrow("Sandbox failed to spawn command");
        const pid = (await Bun.file(child).text()).trim();
        const gone = `for _ in $(seq 200); do kill -0 ${pid} 2>/dev/null || exit 0; sleep 0.01; done; exit 1`;
        expect((await bash.exec(gone)).exitCode).toBe(0);
      } finally {
        await rm(dir, { recursive: true });
      }
    },
  );

  // skip: needs `setsid`, which macOS lacks; CI runs it.
  test.skipIf(!Bun.which("setsid"))(
    "keeps stdin open across writes and ends the command when it closes",
    async () => {
      const process = await HarnessShellProcess.start({
        executor: bash,
        command: "cat; echo done >&2; exit 7",
        workingDirectory: "/",
        stdin: true,
      });
      const writer = process.stdin!.getWriter();
      const sent = [
        new TextEncoder().encode("first\n"),
        crypto.getRandomValues(new Uint8Array(CHUNK_BYTES)),
      ];
      const collected = Bun.readableStreamToBytes(process.stdout);

      for (const chunk of sent) await writer.write(chunk);
      await writer.close();

      expect(await process.wait()).toEqual({ exitCode: 7 });
      expect(Buffer.from(await collected).equals(Buffer.concat(sent))).toBe(
        true,
      );
    },
  );

  // skip: needs `setsid`, which macOS lacks; CI runs it.
  test.skipIf(!Bun.which("setsid"))(
    "fails a write to a command that already exited",
    async () => {
      const process = await HarnessShellProcess.start({
        executor: bash,
        command: "exit 0",
        workingDirectory: "/",
        stdin: true,
      });
      await process.wait();

      await expect(
        process.stdin!.getWriter().write(new Uint8Array(1)),
      ).rejects.toThrow("write stdin");
    },
  );

  // skip: needs `setsid`, which macOS lacks; CI runs it.
  test.skipIf(!Bun.which("setsid"))(
    "waits for a silent command inside the sandbox instead of asking again",
    async () => {
      let execs = 0;
      const process = await HarnessShellProcess.start({
        executor: {
          parallel: true,
          exec: function (command) {
            execs += 1;

            return bash.exec(command);
          },
        },
        command: "sleep 2; echo late; exit 3",
        workingDirectory: "/",
      });

      expect(await process.collect()).toEqual({
        exitCode: 3,
        stdout: "late\n",
        stderr: "",
      });
      expect(execs).toBeLessThan(10);
    },
  );

  // skip: needs `setsid`, which macOS lacks; CI runs it.
  test.skipIf(!Bun.which("setsid"))(
    "loses nothing when a look runs twice, as MicroVM does after a reset",
    async () => {
      const process = await HarnessShellProcess.start({
        executor: {
          exec: async function (command) {
            if (isHarnessLook(command)) await bash.exec(command);

            return bash.exec(command);
          },
        },
        command:
          "seq 1 200000; printf 'a\\0b' >&2; sleep 0.3; seq 1 60000 >&2; exit 7",
        workingDirectory: "/",
      });
      const result = await process.collect();

      expect(result.exitCode).toBe(7);
      expect(result.stdout).toBe(numbers(200_000));
      expect(result.stderr).toBe(`a\0b${numbers(60_000)}`);
    },
  );

  // skip: needs `setsid`, which macOS lacks; CI runs it.
  test.skipIf(!Bun.which("setsid"))(
    "an abort ends a look that waits and leaves no process file behind",
    async () => {
      const looks: Promise<{ stdout: string }>[] = [];
      const controller = new AbortController();
      let root = "";
      const process = await HarnessShellProcess.start({
        executor: {
          parallel: true,
          exec: function (command) {
            root = /[^']*broods-harness-process-[^.]*/.exec(command)![0];
            // Ticks no window ends, so only the kill can.
            const held = command.replace(/-lt \d+ \]/, "-lt 4000 ]");
            const run = bash.exec(isHarnessLook(command) ? held : command);
            if (isHarnessLook(command)) looks.push(run);

            return run;
          },
        },
        command: "sleep 60",
        workingDirectory: "/",
        abortSignal: controller.signal,
      });
      controller.abort(new Error("run stopped"));

      await expect(process.wait()).rejects.toThrow("run stopped");
      expect(looks).toHaveLength(1);
      expect((await looks[0]!).stdout).not.toStartWith("running");
      const gone = `for _ in $(seq 200); do ls ${root}.* 2>/dev/null || exit 0; sleep 0.01; done; exit 1`;
      await process.kill();
      expect((await bash.exec(gone)).exitCode).toBe(0);
    },
  );

  // skip: needs `setsid`, which macOS lacks; CI runs it.
  test.skipIf(!Bun.which("setsid")).each(["error", "exit code"])(
    "keeps the whole output when every read fails once with an %s",
    async (failsWith) => {
      const lost = new Set<string>();
      const process = await HarnessShellProcess.start({
        executor: {
          exec: async function (command) {
            const result = await bash.exec(command);
            const reads = isHarnessLook(command) || command.includes("stat -L");
            if (reads && !lost.has(command)) {
              lost.add(command);
              if (failsWith === "error") throw new Error("503 Unavailable");

              return { exitCode: 137, stdout: "", stderr: "" };
            }

            return result;
          },
        },
        command: "seq 1 60000; sleep 0.3; echo second; exit 7",
        workingDirectory: "/",
      });

      expect(await process.collect()).toEqual({
        exitCode: 7,
        stdout: `${numbers(60_000)}second\n`,
        stderr: "",
      });
      expect([...lost].some(isHarnessLook)).toBe(true);
      expect([...lost].every(isHarnessLook)).toBe(false);
    },
  );

  // skip: needs `setsid`, which macOS lacks; CI runs it.
  test.skipIf(!Bun.which("setsid")).each([
    { broken: "look", failsAfterMs: 10_000, sent: 3 },
    { broken: "look", failsAfterMs: 135_000, sent: 1 },
    { broken: "overflow read", failsAfterMs: 10_000, sent: 3 },
  ])(
    "stops the command after $sent sends of a $broken that fails in $failsAfterMs ms",
    async ({ broken, failsAfterMs, sent }) => {
      const error = new DOMException("timed out", "TimeoutError");
      let root = "";
      let fails = 0;
      const process = await HarnessShellProcess.start({
        executor: {
          exec: async function (command) {
            root = /[^']*broods-harness-process-[^.]*/.exec(command)![0];
            const result = await bash.exec(command);
            const target =
              broken === "look"
                ? isHarnessLook(command) && result.stdout.startsWith("running")
                : command.includes("stat -L");
            if (!target) return result;
            fails += 1;
            setSystemTime(Date.now() + failsAfterMs);
            throw error;
          },
        },
        command: `seq 1 ${CHUNK_BYTES}; sleep 60`,
        workingDirectory: "/",
      });
      const pid = (await bash.exec(`cat ${root}.pid`)).stdout.trim();

      await expect(process.wait()).rejects.toBe(error);
      expect(fails).toBe(sent);
      const gone = `for _ in $(seq 200); do ls ${root}.* 2>/dev/null || exit 0; sleep 0.01; done; exit 1`;
      expect((await bash.exec(gone)).exitCode).toBe(0);
      expect((await bash.exec(`kill -0 ${pid}`)).exitCode).not.toBe(0);
    },
  );

  // skip: needs `setsid`, which macOS lacks; CI runs it.
  test.skipIf(!Bun.which("setsid"))(
    "leaves a lost command running until a caller waits for it",
    async () => {
      const lost = new Error("sandbox out of reach");
      let root = "";
      const process = await HarnessShellProcess.start({
        executor: {
          exec: async function (command) {
            root = /[^']*broods-harness-process-[^.]*/.exec(command)![0];
            if (!isHarnessLook(command)) return bash.exec(command);
            setSystemTime(Date.now() + 31_000);
            throw lost;
          },
        },
        command: "sleep 60",
        workingDirectory: "/",
        abortSignal: new AbortController().signal,
      });
      const pid = (await bash.exec(`cat ${root}.pid`)).stdout.trim();
      const alive = async (): Promise<boolean> =>
        (await bash.exec(`kill -0 ${pid}`)).exitCode === 0;

      await expect(readHarnessStream(process.stdout, "stdout")).rejects.toBe(
        lost,
      );
      await Bun.sleep(300);
      expect(await alive()).toBe(true);

      await expect(process.wait()).rejects.toBe(lost);
      while (await alive()) await Bun.sleep(10);
    },
  );

  // skip: needs `setsid`, which macOS lacks; CI runs it.
  test.skipIf(!Bun.which("setsid")).each([undefined, new AbortController()])(
    "removes the files of an ended command nobody waits for, output unread (signal %#)",
    async (controller) => {
      let root = "";
      const process = await HarnessShellProcess.start({
        executor: {
          exec: async function (command) {
            root = /[^']*broods-harness-process-[^.]*/.exec(command)![0];

            return bash.exec(command);
          },
        },
        command: "seq 1 100000",
        workingDirectory: "/",
        ...(controller ? { abortSignal: controller.signal } : {}),
      });
      while ((await bash.exec(`ls ${root}.*`)).stdout) await Bun.sleep(10);

      expect(await readHarnessStream(process.stdout, "stdout")).toBe(
        numbers(100_000),
      );
    },
  );

  // skip: needs `setsid`, which macOS lacks; CI runs it.
  test.skipIf(!Bun.which("setsid"))(
    "sends a kill again when the first one does not get through",
    async () => {
      let kills = 0;
      const process = await HarnessShellProcess.start({
        executor: {
          exec: async function (command) {
            if (command.includes("kill -TERM") && ++kills === 1) {
              throw new Error("503 Unavailable");
            }

            return bash.exec(command);
          },
        },
        command: "sleep 60",
        workingDirectory: "/",
      });

      await process.kill();
      expect(await process.wait()).toEqual({ exitCode: 143 });
      expect(kills).toBe(2);
    },
  );

  // skip: needs `setsid`, which macOS lacks; CI runs it.
  test.skipIf(!Bun.which("setsid")).each([0, 0.03])(
    "keeps what a killed command prints %p s after the signal, and its code",
    async (pause) => {
      const process = await HarnessShellProcess.start({
        executor: {
          parallel: true,
          exec: function (command) {
            // A slow kill, so looks find the command dead before its code is written.
            return bash.exec(command.replace("sleep 0.05", "sleep 0.5"));
          },
        },
        command: `trap 'sleep ${pause}; echo bye; exit 0' TERM; echo up; while :; do sleep 0.01; done`,
        workingDirectory: "/",
      });
      const reader = process.stdout.getReader();
      const { value } = await reader.read();
      reader.releaseLock();
      const rest = readHarnessStream(process.stdout, "stdout");
      await process.kill();

      expect(new TextDecoder().decode(value)).toBe("up\n");
      expect(await process.wait()).toEqual({ exitCode: 143 });
      expect(await rest).toBe("bye\n");
    },
  );

  test.each([
    new SandboxGoneError("sandbox stopped"),
    new BudgetExhaustedError("budget used up"),
    new ClientError("bad request"),
  ])("does not send a look again after %p", async (error) => {
    const sandbox = lostLookSandbox(() => {
      throw error;
    });
    const process = await HarnessShellProcess.start(sandbox.options);

    await expect(process.wait()).rejects.toBe(error);
    expect(sandbox.looks).toBe(1);
  });

  test.each(["the run stops", "the time runs out"])(
    "does not send a look again when %s before the next send",
    async (ends) => {
      const controller = new AbortController();
      const sandbox = lostLookSandbox(() => {
        setTimeout(() => {
          if (ends === "the run stops") controller.abort();
          else setSystemTime(Date.now() + 31_000);
        }, 50);
        throw new Error("503 Unavailable");
      });
      const process = await HarnessShellProcess.start({
        ...sandbox.options,
        abortSignal: controller.signal,
      });

      await expect(process.wait()).rejects.toThrow();
      await Bun.sleep(400);
      expect(sandbox.looks).toBe(1);
    },
  );

  test("reports a lost command at once while its slow kill runs on", async () => {
    const sandbox = slowKillSandbox(new Uint8Array());
    const lost = new Error("sandbox out of reach");
    const process = await HarnessShellProcess.start({
      executor: {
        exec: async function (command) {
          if (!isHarnessLook(command)) return sandbox.executor.exec(command);
          setSystemTime(Date.now() + 31_000);
          throw lost;
        },
      },
      command: "sleep 60",
      workingDirectory: "/workspace",
    });

    await expect(process.collect()).rejects.toBe(lost);
    expect(sandbox.killed).toBe(false);
  });

  // skip: needs `setsid`, which macOS lacks; CI runs it.
  test.skipIf(!Bun.which("setsid"))(
    "fails instead of blocking when a command swaps its output file for a FIFO",
    async () => {
      const process = await HarnessShellProcess.start({
        executor: { exec: bash.exec },
        command:
          'out=$(readlink "/proc/$$/fd/1"); rm "$out"; mkfifo "$out"; sleep 60',
        workingDirectory: "/",
      });

      await expect(process.wait()).rejects.toThrow("exit 45");
    },
  );

  // skip: needs `setsid`, which macOS lacks; CI runs it.
  test.skipIf(!Bun.which("setsid"))(
    "ends a command whose run was stopped while it was being launched",
    async () => {
      const controller = new AbortController();
      const killed = Promise.withResolvers<void>();
      const removed = Promise.withResolvers<void>();
      let root = "";
      const launch = HarnessShellProcess.start({
        executor: {
          exec: async function (command, options) {
            root = /[^']*broods-harness-process-[^.]*/.exec(command)![0];
            // A slow kill, so a cleanup that does not wait for it leaves its exit file behind.
            const result = await bash.exec(
              command.replace("sleep 0.05", "sleep 0.5"),
            );
            if (command.includes("setsid")) {
              controller.abort(new Error("run stopped"));
            }
            if (command.includes("kill -TERM")) killed.resolve();
            if (command.startsWith("rm -f")) removed.resolve();
            // Both drivers look at the signal only once the sandbox has answered.
            options?.abortSignal?.throwIfAborted();

            return result;
          },
        },
        command: "sleep 60",
        workingDirectory: "/",
        abortSignal: controller.signal,
      });

      await expect(launch).rejects.toThrow("run stopped");
      await Promise.all([killed.promise, removed.promise]);
      expect((await bash.exec(`ls ${root}.*`)).stdout).toBe("");
    },
  );

  // skip: needs `setsid`, which macOS lacks; CI runs it.
  test.skipIf(!Bun.which("setsid"))(
    "cleans up a stopped launch when its status checks fail, with no unhandled rejection",
    async () => {
      const controller = new AbortController();
      const removed = Promise.withResolvers<void>();
      const unhandled: unknown[] = [];
      const onUnhandled = (error: unknown): void => void unhandled.push(error);
      process.on("unhandledRejection", onUnhandled);
      let root = "";
      try {
        const launch = HarnessShellProcess.start({
          executor: {
            exec: async function (command) {
              root = /[^']*broods-harness-process-[^.]*/.exec(command)![0];
              if (isHarnessLook(command)) {
                throw new Error("status check lost");
              }
              const result = await bash.exec(command);
              if (command.includes("setsid")) {
                controller.abort(new Error("run stopped"));
              }
              if (command.startsWith("rm -f")) removed.resolve();

              return result;
            },
          },
          command: "sleep 60",
          workingDirectory: "/",
          abortSignal: controller.signal,
        });

        await expect(launch).rejects.toThrow("run stopped");
        await removed.promise;
        await Bun.sleep(0);
        expect(unhandled).toEqual([]);
        expect((await bash.exec(`ls ${root}.*`)).stdout).toBe("");
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    },
  );

  // skip: needs `setsid`, which macOS lacks; CI runs it.
  test.skipIf(!Bun.which("setsid"))(
    "a kill after the files are removed leaves none behind",
    async () => {
      let root = "";
      const command = await HarnessShellProcess.start({
        executor: {
          exec: function (script) {
            root = /[^']*broods-harness-process-[^.]*/.exec(script)![0];

            return bash.exec(script);
          },
        },
        command: "exit 0",
        workingDirectory: "/",
      });
      await command.wait();
      await command.kill();

      expect((await bash.exec(`ls ${root}.*`)).stdout).toBe("");
    },
  );

  test("stamps a symlinked file with the size of the file it points to", async () => {
    const dir = await mkdtemp(join(tmpdir(), "harness-shell-"));
    try {
      await writeFile(join(dir, "target.bin"), new Uint8Array(1024 * 1024));
      await symlink(join(dir, "target.bin"), join(dir, "link.bin"));

      const chunk = await readFileChunk(bash, join(dir, "link.bin"), 0);

      expect(chunk?.stamp.split(" ")[0]).toBe(String(1024 * 1024));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

function lostLookSandbox(fail: () => never): {
  options: Parameters<typeof HarnessShellProcess.start>[0];
  readonly looks: number;
} {
  let looks = 0;

  return {
    options: {
      executor: {
        exec: async function (command) {
          if (isHarnessLook(command)) {
            looks += 1;
            fail();
          }

          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
      command: "sleep 60",
      workingDirectory: "/",
    },
    get looks() {
      return looks;
    },
  };
}

function numbers(last: number): string {
  return Array.from({ length: last }, (_, index) => `${index + 1}\n`).join("");
}

function slowKillSandbox(stdout: Uint8Array): {
  executor: HarnessShellExecutor;
  readonly killed: boolean;
} {
  let killed = false;
  const executor: HarnessShellExecutor = {
    exec: async function (command) {
      if (command.includes("kill -TERM")) {
        await Bun.sleep(SLOW_KILL_MS);
        killed = true;

        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (isHarnessLook(command)) {
        const process = {
          stdout: stdout,
          stderr: new Uint8Array(),
          exitCode: 143,
          running: !killed,
        };

        return {
          exitCode: 0,
          stdout: harnessLookOutput(command, process),
          stderr: "",
        };
      }
      const offset = Number(command.match(/tail -c \+(\d+)/)?.[1] ?? 1) - 1;
      const bytes = command.includes(".stdout'") ? stdout.subarray(offset) : [];
      const encoded = Buffer.from(bytes).toString("base64");

      return { exitCode: 0, stdout: `0 0 0\n${encoded}`, stderr: "" };
    },
  };

  return {
    executor: executor,
    get killed() {
      return killed;
    },
  };
}
