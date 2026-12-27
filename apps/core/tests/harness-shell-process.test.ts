import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HARNESS_OUTPUT_MAX_BYTES,
  type HarnessShellExecutor,
  HarnessShellProcess,
  readFileChunk,
  readHarnessStream,
} from "../src/harness/sandbox/harness-shell-process.ts";
import { BudgetExhaustedError } from "../src/harness/plan-limits.ts";
import { SandboxOutputTooLargeError } from "../src/shared/errors.ts";

const CHUNK_BYTES = 180 * 1024;
const SLOW_KILL_MS = 1000;

const bash: HarnessShellExecutor = {
  exec: async function (command) {
    const run = Bun.spawnSync(["bash", "-c", command]);

    return {
      exitCode: run.exitCode ?? 1,
      stdout: run.stdout.toString(),
      stderr: run.stderr.toString(),
    };
  },
};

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

  // skip: core launches commands with setsid, which macOS does not have
  test.skipIf(!Bun.which("setsid"))(
    "stops a running command nobody else stops once the budget is spent",
    async () => {
      let spent = false;
      const stopped = Promise.withResolvers<void>();
      const process = await HarnessShellProcess.start({
        executor: {
          exec: async (command, options) => {
            if (spent && !options?.stopsCommand)
              throw new BudgetExhaustedError("sandbox budget exhausted");
            const result = await bash.exec(command);
            if (options?.stopsCommand) stopped.resolve();

            return result;
          },
        },
        command: "echo $$; exec sleep 60",
        workingDirectory: "/",
      });
      const { value } = await process.stdout.getReader().read();
      const pid = Number(new TextDecoder().decode(value));
      spent = true;

      await expect(process.wait()).rejects.toThrow("sandbox budget exhausted");
      await stopped.promise;
      expect(isRunning(pid)).toBe(false);
    },
  );

  // skip: core launches commands with setsid, which macOS does not have
  test.skipIf(!Bun.which("setsid"))(
    "leaves a command time to save when the spent budget refuses its stop too",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "broods-save-"));
      let spent = false;
      const stopRefused = Promise.withResolvers<void>();
      const process = await HarnessShellProcess.start({
        executor: {
          exec: async (command, options) => {
            if (spent && options?.stopsCommand) stopRefused.resolve();
            if (spent)
              throw new BudgetExhaustedError("sandbox budget exhausted");

            return bash.exec(command);
          },
        },
        command: "until [ -e stop ]; do sleep 0.02; done; sleep 1; : > saved",
        workingDirectory: root,
      });
      spent = true;
      await expect(process.wait()).rejects.toThrow("sandbox budget exhausted");
      await stopRefused.promise;

      await Bun.write(join(root, "stop"), "");
      await expect(process.kill()).rejects.toThrow("sandbox budget exhausted");
      // A new handle each time: Bun 1.4.2 remembers that a file was missing.
      const isSaved = (): Promise<boolean> =>
        Bun.file(join(root, "saved")).exists();
      for (let look = 0; look < 250 && !(await isSaved()); look += 1)
        await Bun.sleep(20);
      expect(await isSaved()).toBe(true);
      await rm(root, { recursive: true });
    },
  );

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
          if (command.includes("echo unknown")) {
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

function isRunning(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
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
      if (command.includes("echo running")) {
        return {
          exitCode: 0,
          stdout: killed ? "done 143" : "running",
          stderr: "",
        };
      }
      const offset = Number(command.match(/tail -c \+(\d+)/)?.[1] ?? 0) - 1;
      const bytes = command.includes(".stdout'") ? stdout.subarray(offset) : [];
      const encoded = offset < 0 ? "" : Buffer.from(bytes).toString("base64");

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
