import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { SandboxOutputTooLargeError } from "../../shared/errors.ts";
import { shellQuote } from "./utils.ts";

// Base64 grows a chunk to 240 KB, under the 256 KB of stdout one MicroVM exec returns.
const FILE_CHUNK_BYTES = 180 * 1024;
// Half a chunk, because one look carries both streams under the same MicroVM limit.
const LOOK_STREAM_BYTES = FILE_CHUNK_BYTES / 2;
// The last line of a look, which shows that its reply is whole.
const LOOK_END = "end";
// A look waits a tenth of the time the command has been quiet, within these two: a MicroVM takes
// 40 requests a second, for every command on it together.
const LOOK_MIN_INTERVAL_MS = 25;
const LOOK_MAX_INTERVAL_MS = 250;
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
      /** Ends only the sending; the result of a command the sandbox took still comes. */
      sendSignal?: AbortSignal;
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

type StreamName = "stdout" | "stderr";

/** One output file of a command; looks skip it once its reader cancels. */
interface ProcessSpool {
  readonly path: string;
  offset: number;
  cancelled: boolean;
}

/** The bytes a look brought back from one spool, and where in the file they start. */
interface SpoolPart {
  bytes: Uint8Array;
  from: number;
}

interface ProcessLook {
  state: "running" | "done" | "unknown";
  exitCode: number;
  stdout: SpoolPart;
  stderr: SpoolPart;
}

export class HarnessShellProcess {
  readonly #executor: HarnessShellExecutor;
  readonly #root: string;
  readonly #stdoutDone: Promise<void>;
  readonly #stderrDone: Promise<void>;
  readonly #spools: Record<StreamName, ProcessSpool>;
  readonly #abortSignal: AbortSignal | undefined;
  #waitPromise: Promise<{ exitCode: number }> | undefined;
  #killPromise: Promise<void> | undefined;
  #lookInFlight: Promise<ProcessLook> | undefined;
  #lastActiveAt = Date.now();
  #pauseInFlight: Promise<void> | undefined;
  #endPause: (() => void) | undefined;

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
    if (options.stdin)
      this.stdin = processInputStream(executor, root, () => this.#lookNow());
    this.#spools = {
      stdout: { path: `${root}.stdout`, offset: 0, cancelled: false },
      stderr: { path: `${root}.stderr`, offset: 0, cancelled: false },
    };
    const follow = (
      name: StreamName,
    ): { stream: ReadableStream<Uint8Array>; done: Promise<void> } =>
      processFileStream(
        executor,
        this.#spools[name],
        name,
        () => this.#look(),
        () => this.#pause(),
      );
    const stdout = follow("stdout");
    const stderr = follow("stderr");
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
    const result = await options.executor.exec(launch, {
      ...(options.env ? { env: options.env } : {}),
      ...(options.abortSignal ? { sendSignal: options.abortSignal } : {}),
    });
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
        .then(() => this.wait().catch(() => this.#removeFiles()))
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
      let look = await this.#look();
      while (look.state === "running") {
        await this.#pause();
        look = await this.#look();
      }
      await Promise.all([this.#stdoutDone, this.#stderrDone]);
      // A kill still running would write its exit file again after the cleanup.
      await this.#killPromise?.catch(() => {});
      await this.#removeFiles().catch(() => {});

      return { exitCode: look.exitCode };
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
    this.#lookNow();
  }

  async #removeFiles(): Promise<void> {
    await this.#executor.exec(
      `rm -f ${PROCESS_FILES.map((extension) =>
        shellQuote(`${this.#root}.${extension}`),
      ).join(" ")}`,
    );
  }

  /** Whoever asks while a look is on its way shares it. */
  #look(): Promise<ProcessLook> {
    this.#lookInFlight ??= this.#inspectPastKill().finally(() => {
      this.#lookInFlight = undefined;
    });

    return this.#lookInFlight;
  }

  /** A look during a kill finds no process and no exit code yet, so one after it has the answer. */
  async #inspectPastKill(): Promise<ProcessLook> {
    const look = await this.#inspect();
    if (look.state !== "unknown" || !this.#killPromise) return look;
    await this.#killPromise.catch(() => {});

    return this.#inspect().catch(() => look);
  }

  async #inspect(): Promise<ProcessLook> {
    const q = shellQuote;
    const root = this.#root;
    const spools = [this.#spools.stdout, this.#spools.stderr];
    const from = spools.map((spool) => spool.offset);
    const result = await this.#executor.exec(
      [
        // The state comes before the bytes, so those of an ended command are complete. The exit
        // code lands before `.running` goes, so it is read last and never while empty.
        `if [ ! -s ${q(`${root}.exit`)} ] && [ -f ${q(`${root}.running`)} ] && { [ ! -f ${q(`${root}.pid`)} ] || kill -0 "$(cat ${q(`${root}.pid`)})" 2>/dev/null; }; then echo running; elif [ -s ${q(`${root}.exit`)} ]; then echo "done $(cat ${q(`${root}.exit`)})"; else echo unknown; fi`,
        // The sizes come before the bytes, so a reply that lost some of them shows it. A size that
        // fails ends the look: one line less, and one stream would pass for the other.
        ...spools.map((spool) =>
          spool.cancelled
            ? "echo 0"
            : `if [ -f ${q(spool.path)} ]; then wc -c < ${q(spool.path)} || exit 1; else echo 0; fi`,
        ),
        ...spools.map((spool) =>
          spool.cancelled
            ? "echo"
            : `[ ! -f ${q(spool.path)} ] || tail -c +${spool.offset + 1} ${q(spool.path)} | head -c ${LOOK_STREAM_BYTES} | base64 | tr -d '\\n'; echo`,
        ),
        `echo ${LOOK_END}`,
      ].join("\n"),
    );
    if (result.exitCode !== 0) {
      throw shellProcessError("inspect command", result);
    }
    const [status = "", ...lines] = result.stdout.split("\n");
    const [state, code = ""] = status.trim().split(" ");
    const exitCode = Number.parseInt(code, 10);
    // A size that is cut itself would pass for a smaller one.
    const isCut = lines[2 * from.length] !== LOOK_END;
    const [stdout, stderr] = from.map((offset, index) => {
      const bytes = new Uint8Array(
        Buffer.from(lines[index + from.length] ?? "", "base64"),
      );
      const size =
        isCut && state !== "running" ? NaN : Number(lines[index] || "none");
      if (state !== "running" || Number.isNaN(size))
        assertWhole(bytes, Math.min(size - offset, LOOK_STREAM_BYTES));

      return { bytes: bytes, from: offset };
    }) as [SpoolPart, SpoolPart];
    if (stdout.bytes.byteLength + stderr.bytes.byteLength > 0)
      this.#lastActiveAt = Date.now();

    return {
      state: state === "running" || state === "done" ? state : "unknown",
      exitCode: Number.isFinite(exitCode) ? exitCode : 1,
      stdout: stdout,
      stderr: stderr,
    };
  }

  /** After core did something the command may answer, or end on. */
  #lookNow(): void {
    this.#lastActiveAt = Date.now();
    this.#endPause?.();
  }

  /** One shared wait before the next look; `#lookNow` ends it. */
  #pause(): Promise<void> {
    this.#pauseInFlight ??= new Promise<void>((resolve) => {
      const wait = Math.max(
        (Date.now() - this.#lastActiveAt) / 10,
        LOOK_MIN_INTERVAL_MS,
      );
      this.#endPause = resolve;
      setTimeout(resolve, Math.min(wait, LOOK_MAX_INTERVAL_MS));
    }).finally(() => {
      this.#pauseInFlight = undefined;
    });

    return this.#pauseInFlight;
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

/** For the last reads of an ended command: bytes missing from an earlier one come with the next. */
function assertWhole(bytes: Uint8Array, expected: number): void {
  if (!(bytes.byteLength >= expected))
    throw new Error("Sandbox sent only a part of a command's output");
}

function processFileStream(
  executor: HarnessShellExecutor,
  spool: ProcessSpool,
  name: StreamName,
  look: () => Promise<ProcessLook>,
  pause: () => Promise<void>,
): { stream: ReadableStream<Uint8Array>; done: Promise<void> } {
  const completed = Promise.withResolvers<void>();
  const stream = new ReadableStream<Uint8Array>({
    start: function (controller) {
      const push = (bytes: Uint8Array): void => {
        if (bytes.byteLength === 0 || spool.cancelled) return;
        controller.enqueue(bytes);
        spool.offset += bytes.byteLength;
      };
      void (async () => {
        try {
          while (!spool.cancelled) {
            const { state, [name]: part } = await look();
            // A look another reader began can start before bytes this one already has.
            push(part.bytes.subarray(spool.offset - part.from));
            // One chunk more while the command runs, and the whole rest once it ended.
            let full = part.bytes.byteLength === LOOK_STREAM_BYTES;
            while (full && !spool.cancelled) {
              const chunk = await readFileChunk(
                executor,
                spool.path,
                spool.offset,
              );
              const bytes = chunk?.bytes ?? new Uint8Array();
              // With the space after it: a size that is cut itself would pass for a smaller one.
              const size = Number(/^(\d+) /.exec(chunk?.stamp ?? "")?.[1]);
              if (state !== "running")
                assertWhole(
                  bytes,
                  Math.min(size - spool.offset, FILE_CHUNK_BYTES),
                );
              push(bytes);
              full =
                state !== "running" && bytes.byteLength === FILE_CHUNK_BYTES;
            }
            if (state !== "running") {
              if (!spool.cancelled) controller.close();
              completed.resolve();

              return;
            }
            await pause();
          }
        } catch (error) {
          if (!spool.cancelled) controller.error(error);
          // Later looks leave its bytes out, or they come again each time.
          spool.cancelled = true;
          completed.resolve();
        }
      })();
    },
    cancel: function () {
      spool.cancelled = true;
      completed.resolve();
    },
  });

  return { stream: stream, done: completed.promise };
}

function processInputStream(
  executor: HarnessShellExecutor,
  root: string,
  onSent: () => void,
): WritableStream<Uint8Array> {
  const stdin = shellQuote(`${root}.stdin`);
  const close = async (): Promise<void> => {
    await executor.exec(
      `kill "$(cat ${shellQuote(`${root}.holder`)})" 2>/dev/null || true`,
    );
    onSent();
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
      onSent();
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

export function shellProcessError(
  operation: string,
  result: { stdout: string; stderr: string; exitCode: number },
  subject = "Sandbox",
): Error {
  return new Error(
    result.stderr ||
      result.stdout ||
      `${subject} failed to ${operation} (exit ${result.exitCode})`,
  );
}
