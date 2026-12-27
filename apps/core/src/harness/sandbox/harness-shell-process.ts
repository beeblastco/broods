import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { SandboxOutputTooLargeError } from "../../shared/errors.ts";
import { shellQuote } from "./utils.ts";

// Base64 grows a chunk to 240 KB, under the 256 KB of stdout one MicroVM exec returns.
const FILE_CHUNK_BYTES = 180 * 1024;
const PROCESS_POLL_INTERVAL_MS = 25;
// Under the 64 KB a FIFO holds, so a write never waits on more than the reader's last chunk.
const STDIN_CHUNK_BYTES = 48 * 1024;
const PROCESS_FILES = [
  "pid",
  "stdin",
  "stdout",
  "stderr",
  "exit",
  "running",
  "holder",
];
// Core buffers a whole file per harness read, and its pod has 1 GiB for every run.
export const HARNESS_FILE_MAX_BYTES = 25 * 1024 * 1024;
// Caps one stream of one harness command in core; nothing bounds parallel commands together.
export const HARNESS_OUTPUT_MAX_BYTES = 16 * 1024 * 1024;

export interface HarnessShellExecutor {
  exec(
    command: string,
    options?: {
      env?: Record<string, string>;
      abortSignal?: AbortSignal;
    },
  ): Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
  }>;
}

/** `stamp` (size, inode, ctime) lets a chunked reader catch a file that changed mid-read. */
export async function readFileChunk(
  executor: HarnessShellExecutor,
  path: string,
  offset: number,
  abortSignal?: AbortSignal,
): Promise<{ bytes: Uint8Array; stamp: string } | null> {
  const q = shellQuote(path);
  const result = await executor.exec(
    `if [ -f ${q} ]; then stat -L -c '%s %i %z' ${q}; tail -c +${offset + 1} ${q} | head -c ${FILE_CHUNK_BYTES} | base64 | tr -d '\\n'; elif [ ! -e ${q} ]; then exit 44; else exit 45; fi`,
    abortSignal ? { abortSignal: abortSignal } : undefined,
  );
  if (result.exitCode === 44) return null;
  if (result.exitCode !== 0) throw shellProcessError("read file", result);
  const [stamp = "", encoded = ""] = result.stdout.split("\n");

  return {
    bytes: new Uint8Array(Buffer.from(encoded.trim(), "base64")),
    stamp: stamp,
  };
}

interface HarnessShellProcessOptions {
  executor: HarnessShellExecutor;
  command: string;
  workingDirectory: string;
  env?: Record<string, string>;
  abortSignal?: AbortSignal;
  stdin?: boolean;
}

export class HarnessShellProcess {
  readonly #executor: HarnessShellExecutor;
  readonly #root: string;
  readonly #stdoutDone: Promise<void>;
  readonly #stderrDone: Promise<void>;
  readonly #abortSignal: AbortSignal | undefined;
  #waitPromise: Promise<{ exitCode: number }> | undefined;
  #killPromise: Promise<void> | undefined;
  #statusInFlight:
    | Promise<
        | { state: "running" }
        | { state: "done"; exitCode: number }
        | { state: "unknown" }
      >
    | undefined;
  #terminalStatus:
    | { state: "done"; exitCode: number }
    | { state: "unknown" }
    | undefined;

  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly stdin?: WritableStream<Uint8Array>;

  private constructor(
    executor: HarnessShellExecutor,
    root: string,
    options: HarnessShellProcessOptions,
  ) {
    this.#executor = executor;
    this.#root = root;
    this.#abortSignal = options.abortSignal;
    if (options.stdin) this.stdin = processInputStream(executor, root);
    const stdout = processFileStream(
      executor,
      `${root}.stdout`,
      () => this.#status(),
      () => this.#terminalStatus !== undefined,
    );
    const stderr = processFileStream(
      executor,
      `${root}.stderr`,
      () => this.#status(),
      () => this.#terminalStatus !== undefined,
    );
    this.stdout = stdout.stream;
    this.stderr = stderr.stream;
    this.#stdoutDone = stdout.done;
    this.#stderrDone = stderr.done;
  }

  static async start(
    options: HarnessShellProcessOptions,
  ): Promise<HarnessShellProcess> {
    options.abortSignal?.throwIfAborted();
    const root = `/tmp/broods-harness-process-${randomUUID()}`;
    const q = shellQuote;
    const command = `printf %s ${q(
      Buffer.from(options.command, "utf8").toString("base64"),
    )} | base64 -d`;
    const wrapper = [
      ...(options.stdin
        ? [
            // The holder keeps the FIFO open between writes; killing it is the command's EOF.
            `mkfifo -m 600 ${q(`${root}.stdin`)}`,
            `exec 3<> ${q(`${root}.stdin`)}`,
            "tail -f /dev/null >&3 3>&- &",
            `echo $! > ${q(`${root}.holder`)}`,
            `trap 'kill $! 2>/dev/null' EXIT`,
            `exec 4< ${q(`${root}.stdin`)} 3>&-`,
          ]
        : []),
      `echo $$ > ${q(`${root}.pid`)}`,
      `exec > ${q(`${root}.stdout`)} 2> ${q(`${root}.stderr`)}`,
      `if ! cd ${q(options.workingDirectory)}; then echo 127 > ${q(`${root}.exit`)}; rm -f ${q(`${root}.running`)}; exit 127; fi`,
      options.stdin ? `bash -c "$(${command})" <&4 4<&-` : `${command} | bash`,
      "__rc=$?",
      `echo "$__rc" > ${q(`${root}.exit`)}`,
      `rm -f ${q(`${root}.running`)}`,
      'exit "$__rc"',
    ].join("\n");
    const wrapperBase64 = Buffer.from(wrapper, "utf8").toString("base64");
    const launch = [
      `: > ${q(`${root}.stdout`)}`,
      `: > ${q(`${root}.stderr`)}`,
      `: > ${q(`${root}.running`)}`,
      `rm -f ${q(`${root}.exit`)} ${q(`${root}.pid`)}`,
      `setsid bash -c "$(printf %s ${q(wrapperBase64)} | base64 -d)" < /dev/null > /dev/null 2>&1 &`,
      "__attempt=0",
      `while [ ! -s ${q(`${root}.pid`)} ] && [ "$__attempt" -lt 100 ]; do sleep 0.01; __attempt=$((__attempt + 1)); done`,
      // The wrapper goes first, so a launch reported as failed can no longer start its command.
      `[ -s ${q(`${root}.pid`)} ] || { { kill -KILL "$!" -"$!"; wait "$!"; } 2>/dev/null; rm -f ${q(root)}.*; exit 1; }`,
    ].join("\n");
    // No abort signal: a launch dropped halfway leaves a command that nothing can kill.
    const result = await options.executor.exec(
      launch,
      options.env ? { env: options.env } : undefined,
    );
    if (result.exitCode !== 0) {
      throw shellProcessError("spawn command", result);
    }

    const process = new HarnessShellProcess(options.executor, root, options);
    if (options.abortSignal) {
      void process.wait().catch(() => {});
      options.abortSignal.throwIfAborted();
    }

    return process;
  }

  /** Reads both streams whole; on a failure it kills, awaits the kill unless aborted, throws. */
  async collect(): Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
  }> {
    try {
      const [stdout, stderr, result] = await Promise.all([
        readHarnessStream(this.stdout, "stdout"),
        readHarnessStream(this.stderr, "stderr"),
        this.wait(),
      ]);

      return { exitCode: result.exitCode, stdout: stdout, stderr: stderr };
    } catch (error) {
      const cleanup = this.kill()
        .then(() => this.wait())
        .catch(() => {});
      await raceWithAbort(cleanup, this.#abortSignal, () => this.kill()).catch(
        () => {},
      );
      throw error;
    }
  }

  wait(): Promise<{ exitCode: number }> {
    this.#waitPromise ??= raceWithAbort(
      this.#waitForExit(),
      this.#abortSignal,
      () => this.kill(),
    );

    return this.#waitPromise;
  }

  kill(): Promise<void> {
    this.#killPromise ??= this.#kill().catch((error: unknown): never => {
      // So a later kill is sent again.
      this.#killPromise = undefined;
      throw error;
    });

    return this.#killPromise;
  }

  async #waitForExit(): Promise<{ exitCode: number }> {
    try {
      let status = await this.#status();
      while (status.state === "running") {
        await delay(PROCESS_POLL_INTERVAL_MS);
        status = await this.#status();
      }
      await Promise.all([this.#stdoutDone, this.#stderrDone]);
      // A kill still running would write its exit file again after the cleanup.
      await this.#killPromise?.catch(() => {});
      await this.#removeFiles().catch(() => {});

      return { exitCode: status.state === "done" ? status.exitCode : 1 };
    } catch (error) {
      // Nothing looks at a killed command again, so its files go here too.
      void this.#killPromise?.then(() => this.#removeFiles()).catch(() => {});
      throw error;
    }
  }

  async #kill(): Promise<void> {
    const q = shellQuote;
    const result = await this.#executor.exec(
      [
        `if [ -f ${q(`${this.#root}.pid`)} ]; then kill -TERM -"$(cat ${q(`${this.#root}.pid`)})" 2>/dev/null || true; sleep 0.05; kill -KILL -"$(cat ${q(`${this.#root}.pid`)})" 2>/dev/null || true; fi`,
        // Without `.running` the command already ended, and its files may be gone.
        `[ ! -f ${q(`${this.#root}.running`)} ] || [ -f ${q(`${this.#root}.exit`)} ] || echo 143 > ${q(`${this.#root}.exit`)}`,
        `rm -f ${q(`${this.#root}.running`)}`,
      ].join("; "),
    );
    if (result.exitCode !== 0) {
      throw shellProcessError("kill command", result);
    }
  }

  async #removeFiles(): Promise<void> {
    await this.#executor.exec(
      `rm -f ${PROCESS_FILES.map((extension) =>
        shellQuote(`${this.#root}.${extension}`),
      ).join(" ")}`,
    );
  }

  #status(): Promise<
    | { state: "running" }
    | { state: "done"; exitCode: number }
    | { state: "unknown" }
  > {
    if (this.#terminalStatus) {
      return Promise.resolve(this.#terminalStatus);
    }
    if (this.#statusInFlight) {
      return this.#statusInFlight;
    }
    const probe = this.#probeStatus().finally(() => {
      if (this.#statusInFlight === probe) {
        this.#statusInFlight = undefined;
      }
    });
    this.#statusInFlight = probe;

    return probe;
  }

  async #probeStatus(): Promise<
    | { state: "running" }
    | { state: "done"; exitCode: number }
    | { state: "unknown" }
  > {
    const q = shellQuote;
    const result = await this.#executor.exec(
      [
        // The exit code lands before `.running` goes, so it is read last and never while empty.
        `if [ ! -s ${q(`${this.#root}.exit`)} ] && [ -f ${q(`${this.#root}.running`)} ] && { [ ! -f ${q(`${this.#root}.pid`)} ] || kill -0 "$(cat ${q(`${this.#root}.pid`)})" 2>/dev/null; }; then echo running`,
        `elif [ -s ${q(`${this.#root}.exit`)} ]; then echo "done $(cat ${q(`${this.#root}.exit`)})"`,
        "else echo unknown",
        "fi",
      ].join("; "),
    );
    if (result.exitCode !== 0) {
      throw shellProcessError("inspect command", result);
    }
    const status = result.stdout.trim();
    if (status === "running") return { state: "running" };
    if (status.startsWith("done ")) {
      const rawCode = status.slice(5).trim();
      const exitCode = rawCode.length > 0 ? Number(rawCode) : Number.NaN;
      if (Number.isFinite(exitCode)) {
        const done = {
          state: "done" as const,
          exitCode: exitCode,
        };
        this.#terminalStatus = done;

        return done;
      }

      return { state: "done", exitCode: 1 };
    }

    return { state: "unknown" };
  }
}

/** Reads a command's stream whole; past HARNESS_OUTPUT_MAX_BYTES it fails, never returns a part. */
export async function readHarnessStream(
  stream: ReadableStream<Uint8Array>,
  name: "stdout" | "stderr",
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > HARNESS_OUTPUT_MAX_BYTES) {
        await reader.cancel();
        throw new SandboxOutputTooLargeError(name, HARNESS_OUTPUT_MAX_BYTES);
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }

  return text + decoder.decode();
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function processFileStream(
  executor: HarnessShellExecutor,
  path: string,
  status: () => Promise<
    { state: "running" | "unknown" } | { state: "done"; exitCode: number }
  >,
  isAlreadyFinished: () => boolean,
): { stream: ReadableStream<Uint8Array>; done: Promise<void> } {
  let cancelled = false;
  const completed = Promise.withResolvers<void>();
  const stream = new ReadableStream<Uint8Array>({
    start: function (controller) {
      void (async () => {
        let offset = 0;
        try {
          for (;;) {
            if (cancelled) break;
            const finishedBeforeRead = isAlreadyFinished();
            const chunk =
              (await readFileChunk(executor, path, offset))?.bytes ??
              new Uint8Array();
            if (chunk.byteLength > 0) {
              controller.enqueue(chunk);
              offset += chunk.byteLength;
            }
            const current = await status();
            if (current.state !== "running") {
              if (!finishedBeforeRead || chunk.byteLength >= FILE_CHUNK_BYTES) {
                for (;;) {
                  const finalChunk =
                    (await readFileChunk(executor, path, offset))?.bytes ??
                    new Uint8Array();
                  if (finalChunk.byteLength === 0) break;
                  controller.enqueue(finalChunk);
                  offset += finalChunk.byteLength;
                  if (finalChunk.byteLength < FILE_CHUNK_BYTES) break;
                }
              }
              controller.close();
              completed.resolve();

              return;
            }
            await delay(PROCESS_POLL_INTERVAL_MS);
          }
        } catch (error) {
          if (!cancelled) controller.error(error);
          completed.resolve();
        }
      })();
    },
    cancel: function () {
      cancelled = true;
      completed.resolve();
    },
  });

  return { stream: stream, done: completed.promise };
}

function processInputStream(
  executor: HarnessShellExecutor,
  root: string,
): WritableStream<Uint8Array> {
  const stdin = shellQuote(`${root}.stdin`);
  const close = async (): Promise<void> => {
    await executor.exec(
      `kill "$(cat ${shellQuote(`${root}.holder`)})" 2>/dev/null || true`,
    );
  };

  return new WritableStream<Uint8Array>({
    write: async (chunk): Promise<void> => {
      for (let at = 0; at < chunk.byteLength; at += STDIN_CHUNK_BYTES) {
        const encoded = Buffer.from(
          chunk.subarray(at, at + STDIN_CHUNK_BYTES),
        ).toString("base64");
        // Opened read-write first, so a reader that is gone fails the write instead of blocking it.
        const result = await executor.exec(
          `[ -p ${stdin} ] && exec 5<> ${stdin} 6> ${stdin} 5>&- && printf %s ${shellQuote(encoded)} | base64 -d >&6`,
        );
        if (result.exitCode !== 0)
          throw shellProcessError("write stdin", result);
      }
    },
    close: close,
    abort: close,
  });
}

function raceWithAbort<T>(
  promise: Promise<T>,
  abortSignal: AbortSignal | undefined,
  onAbort: () => PromiseLike<void>,
): Promise<T> {
  if (!abortSignal) return promise;
  if (abortSignal.aborted) {
    void promise.catch(() => {});
    void Promise.resolve(onAbort()).catch(() => {});

    return Promise.reject(
      abortSignal.reason ?? new DOMException("Aborted", "AbortError"),
    );
  }

  return new Promise<T>((resolve, reject) => {
    const abort = (): void => {
      void Promise.resolve(onAbort()).catch(() => {});
      reject(abortSignal.reason ?? new DOMException("Aborted", "AbortError"));
    };
    abortSignal.addEventListener("abort", abort, { once: true });
    if (abortSignal.aborted) abort();
    promise
      .then(resolve, reject)
      .finally(() => abortSignal.removeEventListener("abort", abort));
  });
}

function shellProcessError(
  operation: string,
  result: { stdout: string; stderr: string; exitCode: number },
): Error {
  return new Error(
    result.stderr ||
      result.stdout ||
      `Sandbox failed to ${operation} (exit ${result.exitCode})`,
  );
}
