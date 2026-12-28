import { describe, expect, jest, test } from "bun:test";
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
import { SandboxOutputTooLargeError } from "../src/shared/errors.ts";
import { harnessLookOutput, isHarnessLook } from "./helpers/harness-look.ts";

const CHUNK_BYTES = 180 * 1024;
const SLOW_KILL_MS = 1000;

const bash: HarnessShellExecutor = {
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

  test.each([
    { name: "gives the exit code", afterKill: "works", exitCode: 143 },
    { name: "gives no error when the look after it fails", exitCode: 1 },
  ])(
    "a kill that a look saw halfway $name",
    async ({ afterKill, exitCode }) => {
      const sawHalfway = Promise.withResolvers<void>();
      let state: "running" | "killing" | "killed" = "running";
      let looks = 0;
      const look = (command: string): string => {
        looks += 1;
        if (state === "killing") sawHalfway.resolve();
        if (state === "killing") return harnessLookOutput(command, undefined);
        if (state === "killed" && !afterKill) throw new Error("look lost");

        return harnessLookOutput(command, {
          // What the command printed while it handled the TERM.
          stdout: Buffer.from(state === "killed" ? "bye" : ""),
          stderr: new Uint8Array(),
          exitCode: 143,
          running: state === "running",
        });
      };
      const process = await HarnessShellProcess.start({
        executor: {
          exec: async function (command) {
            if (command.includes("kill -TERM")) {
              state = "killing";
              await sawHalfway.promise;
              await Bun.sleep(20);
              state = "killed";
            }
            const stdout = isHarnessLook(command) ? look(command) : "";

            return { exitCode: 0, stdout: stdout, stderr: "" };
          },
        },
        command: "sleep 60",
        workingDirectory: "/",
      });
      const collected = process.collect();
      await process.kill();

      expect(await collected).toEqual({
        exitCode: exitCode,
        stdout: afterKill ? "bye" : "",
        stderr: "",
      });
      const looksAtEnd = looks;
      await Bun.sleep(100);
      expect(looks).toBe(looksAtEnd);
    },
  );

  // skip: core launches commands with setsid, which macOS does not have
  test.skipIf(!Bun.which("setsid"))(
    "sends a kill again after one that failed",
    async () => {
      let refuseNext = false;
      const process = await HarnessShellProcess.start({
        executor: {
          exec: async (command) => {
            if (refuseNext) {
              refuseNext = false;
              throw new Error("connection reset");
            }

            return bash.exec(command);
          },
        },
        command: "exec sleep 60",
        workingDirectory: "/",
      });

      refuseNext = true;
      await expect(process.kill()).rejects.toThrow("connection reset");
      await process.kill();
      expect(await process.wait()).toEqual({ exitCode: 143 });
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
              if (command.includes("echo running")) {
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
    "removes the files of a command whose look failed, once the kill worked",
    async () => {
      for (const killWorks of [true, false]) {
        let root = "";
        const command = await HarnessShellProcess.start({
          executor: {
            exec: async function (script) {
              root = /[^']*broods-harness-process-[^.]*/.exec(script)![0];
              if (isHarnessLook(script)) throw new Error("look lost");
              if (script.includes("kill -TERM") && !killWorks) {
                throw new Error("kill lost");
              }

              return bash.exec(script);
            },
          },
          command: "sleep 2",
          workingDirectory: "/",
        });

        await expect(command.collect()).rejects.toThrow("look lost");
        const left = (await bash.exec(`ls ${root}.*`)).stdout;
        // The next kill needs the pid file of a command that may still run.
        if (killWorks) expect(left).toBe("");
        else expect(left).toContain(".pid");
        await bash.exec(
          `[ -f ${root}.pid ] && kill -KILL -"$(cat ${root}.pid)"; rm -f ${root}.*`,
        );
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

  // skip: needs `setsid`, which macOS lacks; CI runs it.
  test.skipIf(!Bun.which("setsid")).each([
    {
      name: "the reply to the last look is cut",
      command: "echo hello; echo oops >&2",
      spoil: (_script: string, stdout: string): string =>
        stdout.startsWith("done") ? stdout.slice(0, -6) : stdout,
      break: "",
    },
    {
      name: "the reply is cut halfway in a size",
      command: "printf %100s . >&2; sleep 0.5; echo oops >&2",
      spoil: (_script: string, stdout: string): string =>
        stdout.startsWith("done")
          ? stdout.split("\n", 3).join("\n").slice(0, -2)
          : stdout,
      break: "",
    },
    {
      name: "the first bytes cannot be read",
      command: "echo hello",
      spoil: (_script: string, stdout: string): string => stdout,
      break: "tail() { return 1; }",
    },
    {
      name: "the rest of a large output cannot be read",
      command: "seq 1 60000",
      spoil: (script: string, stdout: string): string =>
        isHarnessLook(script) ? stdout : stdout.replace(/\n.*/, "\n"),
      break: "",
    },
    {
      name: "the size of a large output is cut",
      command: "seq 1 60000",
      spoil: (script: string, stdout: string): string =>
        isHarnessLook(script) ? stdout : stdout.slice(0, 4),
      break: "",
    },
  ])("fails a command that ended well when $name", async (row) => {
    const process = await HarnessShellProcess.start({
      executor: {
        exec: async function (script) {
          const isRead = script.includes("tail -c");
          const result = await bash.exec(
            isRead ? `${row.break}\n${script}` : script,
          );

          return isRead
            ? { ...result, stdout: row.spoil(script, result.stdout) }
            : result;
        },
      },
      command: row.command,
      workingDirectory: "/",
    });

    await expect(process.collect()).rejects.toThrow(
      "Sandbox sent only a part of a command's output",
    );
  });

  // skip: needs `setsid`, which macOS lacks; CI runs it.
  test.skipIf(!Bun.which("setsid")).each([
    {
      name: "its size cannot be read",
      break: "wc() { return 1; }",
      spoil: (stdout: string): string => stdout,
      // The shell stopped there, so the state is all it printed.
      message: /^running\n$/,
    },
    {
      name: "the line of its size is missing",
      break: "",
      spoil: (stdout: string): string => stdout.replace(/\n\d+\n/, "\n"),
      message: "Sandbox sent only a part of a command's output",
    },
  ])(
    "never takes stderr for stdout of a running command when $name",
    async (row) => {
      const process = await HarnessShellProcess.start({
        executor: {
          exec: async function (script) {
            if (!isHarnessLook(script)) return bash.exec(script);
            const result = await bash.exec(`${row.break}\n${script}`);

            return { ...result, stdout: row.spoil(result.stdout) };
          },
        },
        command: "echo out; echo wrong >&2; sleep 5",
        workingDirectory: "/",
      });

      await expect(process.collect()).rejects.toThrow(row.message);
    },
  );

  // skip: needs `setsid`, which macOS lacks; CI runs it.
  test.skipIf(!Bun.which("setsid"))(
    "leaves a stream that failed out of the later looks",
    async () => {
      const looks: string[] = [];
      const process = await HarnessShellProcess.start({
        executor: {
          exec: async function (script) {
            if (isHarnessLook(script)) looks.push(script);
            else if (script.includes("tail -c")) throw new Error("read lost");

            return bash.exec(script);
          },
        },
        command: "seq 1 60000; sleep 0.5",
        workingDirectory: "/",
      });
      await expect(readHarnessStream(process.stdout, "stdout")).rejects.toThrow(
        "read lost",
      );
      looks.length = 0;

      expect(await process.wait()).toEqual({ exitCode: 0 });
      expect(looks.length).toBeGreaterThan(0);
      expect(looks.join()).not.toMatch(/tail -c \+\d+ '[^']*\.stdout'/);
    },
  );

  // skip: needs `setsid`, which macOS lacks; CI runs it.
  test.skipIf(!Bun.which("setsid"))(
    "reads on when a reply was cut while the command still ran",
    async () => {
      let cut = 0;
      const process = await HarnessShellProcess.start({
        executor: {
          exec: async function (script) {
            const result = await bash.exec(script);
            const hello = result.stdout.indexOf("aGVsbG8K");
            if (cut > 0 || hello < 0 || !result.stdout.startsWith("running"))
              return result;
            cut += 1;

            return { ...result, stdout: result.stdout.slice(0, hello + 4) };
          },
        },
        command: "echo hello; sleep 0.5; echo end",
        workingDirectory: "/",
      });

      expect((await process.collect()).stdout).toBe("hello\nend\n");
      expect(cut).toBe(1);
    },
  );

  test("looks at a quiet command with one request, less often until core writes to it, closes its stdin or kills it", async () => {
    jest.useFakeTimers();
    try {
      const looks: number[] = [];
      const silent = new Uint8Array();
      let running = true;
      const launch = HarnessShellProcess.start({
        executor: {
          exec: async function (command) {
            const isLook = isHarnessLook(command);
            if (isLook) looks.push(Date.now());
            // A request takes time, so all three readers share the one on its way.
            await new Promise((resolve) => setTimeout(resolve, 5));

            return {
              exitCode: 0,
              stdout: isLook
                ? harnessLookOutput(command, {
                    stdout: silent,
                    stderr: silent,
                    exitCode: 0,
                    running: running,
                  })
                : "",
              stderr: "",
            };
          },
        },
        command: "cat",
        workingDirectory: "/",
        stdin: true,
      });
      jest.advanceTimersByTime(5);
      const process = await launch;
      const ended = process.wait();
      const looksIn = async (ms: number): Promise<number> => {
        const before = looks.length;
        for (let passed = 0; passed < ms; passed += 5) {
          jest.advanceTimersByTime(5);
          for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
        }

        return looks.length - before;
      };

      expect(await looksIn(250)).toBeLessThanOrEqual(10);
      const writer = process.stdin!.getWriter();
      for (const act of [
        (): Promise<void> => writer.write(new Uint8Array(1)),
        (): Promise<void> => writer.close(),
        (): Promise<void> => process.kill(),
      ]) {
        await looksIn(9_750);
        expect(await looksIn(1_000)).toBeLessThanOrEqual(4);
        const acted = act();
        expect(await looksIn(100)).toBeGreaterThanOrEqual(3);
        await acted;
      }

      running = false;
      await looksIn(300);
      expect(await ended).toEqual({ exitCode: 0 });
    } finally {
      jest.useRealTimers();
    }
  });

  // skip: needs `setsid`, which macOS lacks; CI runs it.
  test.skipIf(!Bun.which("setsid"))(
    "hands on every byte once when a look began before the bytes a chunk read brought",
    async () => {
      const process = await HarnessShellProcess.start({
        executor: {
          exec: async function (command) {
            const result = await bash.exec(command);
            // So the stderr reader's look starts during the chunk read, and stdout joins it after.
            await Bun.sleep(isHarnessLook(command) ? 200 : 60);

            return result;
          },
        },
        command: "seq 1 60000; sleep 0.5; echo end",
        workingDirectory: "/",
      });
      const lines = Array.from({ length: 60_000 }, (_, index) => index + 1);
      const { stdout } = await process.collect();

      expect(stdout === `${lines.join("\n")}\nend\n`).toBe(true);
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
