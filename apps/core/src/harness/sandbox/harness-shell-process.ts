import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { ClientError } from "@broods/convex/model/clientError";
import { SandboxOutputTooLargeError } from "../../shared/errors.ts";
import { BudgetExhaustedError } from "../plan-limits.ts";
import { isSandboxGoneError, shellQuote } from "./utils.ts";

// Base64 grows a chunk to 240 KB, under the 256 KB of stdout one MicroVM exec returns.
const FILE_CHUNK_BYTES = 180 * 1024;
const PROCESS_POLL_INTERVAL_MS = 25;
// Half a chunk, because one look carries both streams under the same MicroVM limit.
const LOOK_STREAM_BYTES = FILE_CHUNK_BYTES / 2;
// Half a second: longer saves little, and a dropped request leaves its shell waiting this long.
const LOOK_WAIT_TICKS = 20;
// Counts the time failed reads took, so one that ran into a long timeout is not sent again.
const READ_RETRY_BUDGET_MS = 30_000;
const READ_RETRY_DELAY_MS = 250;
// 44 is a missing file and 45 not a regular one; any other code means the read itself failed.
const READ_ANSWER_EXIT_CODES = new Set([0, 44, 45]);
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
  /** Set when the guest runs execs side by side; only then may one wait for output. */
  readonly parallel?: boolean;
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

interface ProcessLook {
  state: "running" | "done" | "unknown";
  exitCode: number;
  stdout: Uint8Array;
  stderr: Uint8Array;
}

interface ProcessOutput {
  readonly stream: ReadableStream<Uint8Array>;
  close(): void;
  fail(error: unknown): void;
  /** Where the next look reads from; a cancelled stream has nothing more to read. */
  next(): { path: string; offset: number };
  /** Hands `bytes` on, then reads what did not fit in the look: all of it once `ended`. */
  take(bytes: Uint8Array, ended: boolean): Promise<void>;
}

export class HarnessShellProcess {
  readonly #executor: HarnessShellExecutor;
  readonly #root: string;
  readonly #ended: Promise<{ exitCode: number }>;
  readonly #abortSignal: AbortSignal | undefined;
  #waitPromise: Promise<{ exitCode: number }> | undefined;
  #killPromise: Promise<void> | undefined;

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
    const reader = resending(executor, options.abortSignal);
    const stdout = processOutput(reader, `${root}.stdout`);
    const stderr = processOutput(reader, `${root}.stderr`);
    this.stdout = stdout.stream;
    this.stderr = stderr.stream;
    this.#ended = followProcess(
      reader,
      root,
      stdout,
      stderr,
      () => this.#killPromise,
    );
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
    // Only once ended: `wait()` kills a command it loses, and a parked bridge outlives its reader.
    void raceWithAbort(
      process.#ended.then(() => process.wait()),
      options.abortSignal,
      () => process.wait(),
    ).catch(() => {});
    options.abortSignal?.throwIfAborted();

    return process;
  }

  /** Reads both streams whole; past the output cap it throws once the command is killed. */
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
      // An abort or a lost command is already being killed in the background.
      if (error instanceof SandboxOutputTooLargeError) {
        const cleanup = this.kill()
          .then(() => this.wait())
          .catch(() => {});
        await raceWithAbort(cleanup, this.#abortSignal, () =>
          this.kill(),
        ).catch(() => {});
      }
      throw error;
    }
  }

  /** The exit code; from here on, a command that can no longer be read is killed. */
  wait(): Promise<{ exitCode: number }> {
    this.#waitPromise ??= raceWithAbort(
      this.#waitForExit(),
      this.#abortSignal,
      () => this.kill(),
    );

    return this.#waitPromise;
  }

  kill(): Promise<void> {
    this.#killPromise ??= this.#kill();

    return this.#killPromise;
  }

  async #waitForExit(): Promise<{ exitCode: number }> {
    const result = await this.#ended.catch((error) => {
      // In the background, so a sandbox out of reach does not hold up the error.
      void this.kill()
        .then(() => this.#removeFiles())
        .catch(() => {});
      throw error;
    });
    // A kill still running would write its exit file again after the cleanup.
    await this.#killPromise?.catch(() => {});
    await this.#removeFiles().catch(() => {});

    return result;
  }

  async #kill(): Promise<void> {
    const q = shellQuote;
    // Sent again when it fails: it only ends what is still there.
    const result = await resending(this.#executor, undefined).exec(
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

/** Hands the streams on until the command ends; a failure fails both streams too. */
async function followProcess(
  reader: HarnessShellExecutor,
  root: string,
  stdout: ProcessOutput,
  stderr: ProcessOutput,
  killing: () => Promise<void> | undefined,
): Promise<{ exitCode: number }> {
  const outputs = [stdout, stderr];
  try {
    for (;;) {
      let look = await lookAtProcess(reader, root, stdout, stderr);
      const kill = look.state === "unknown" ? killing() : undefined;
      if (kill) {
        // The command may still print until the kill ends, and only then is its code there.
        await kill.catch(() => {});
        look = await lookAtProcess(reader, root, stdout, stderr);
      }
      const ended = look.state !== "running";
      await Promise.all([
        stdout.take(look.stdout, ended),
        stderr.take(look.stderr, ended),
      ]);
      if (ended) {
        for (const output of outputs) output.close();

        return { exitCode: look.exitCode };
      }
      await delay(PROCESS_POLL_INTERVAL_MS);
    }
  } catch (error) {
    for (const output of outputs) output.fail(error);
    throw error;
  }
}

/** One exec that waits for news where it may. */
async function lookAtProcess(
  reader: HarnessShellExecutor,
  root: string,
  stdout: ProcessOutput,
  stderr: ProcessOutput,
): Promise<ProcessLook> {
  const q = shellQuote;
  const exit = q(`${root}.exit`);
  const outputs = [
    { fd: 5, ...stdout.next() },
    { fd: 6, ...stderr.next() },
  ];
  const tick = PROCESS_POLL_INTERVAL_MS / 1000;
  const waitTicks = reader.parallel ? LOOK_WAIT_TICKS : 0;
  const script = [
    ...(waitTicks > 0 ? ["exec 9<> <(:)"] : []),
    ...outputs.flatMap(({ fd, path, offset }) => [
      // Opening a FIFO would block, and a directory would read as no output.
      `if [ -p ${path} ] || [ -d ${path} ]; then exit 45; fi`,
      `exec ${fd}< ${path}`,
      ...(offset > 0 ? [`dd bs=1 skip=${offset} count=0 <&${fd}`] : []),
    ]),
    `[ -s ${q(`${root}.pid`)} ] && read -r pid < ${q(`${root}.pid`)}`,
    // Whether a stream has a byte past its offset; asking takes that byte, so a yes is kept.
    `has() { [ -n "\${new[$1]}" ] || { IFS= read -r -d '' -n 1 -u "$1" && new[$1]=1; }; }`,
    "ticks=0",
    "while",
    // The exit code lands before `.running` goes, so it is read last and never while empty.
    `  if [ ! -s ${exit} ] && [ -f ${q(`${root}.running`)} ] && { [ -z "$pid" ] || kill -0 "$pid"; }; then state=running`,
    `  elif [ -s ${exit} ]; then read -r code < ${exit}; state="done $code"`,
    "  else state=unknown; fi",
    `  [ "$state" = running ] && [ "$ticks" -lt ${waitTicks} ] && ! has 5 && ! has 6`,
    "do",
    "  ticks=$((ticks + 1))",
    // Past 128 is the timeout; anything else means this shell cannot wait on its own.
    `  read -t ${tick} -u 9; [ $? -gt 128 ] || sleep ${tick}`,
    "done",
    'echo "$state"',
    ...outputs.map(
      ({ fd, path, offset }) =>
        `if has ${fd}; then tail -c +${offset + 1} ${path} | head -c ${LOOK_STREAM_BYTES} | base64 | tr -d '\\n'; fi; echo`,
    ),
  ].join("\n");
  const result = await reader.exec(`bash -c ${q(script)} 2>/dev/null`);
  if (result.exitCode !== 0) {
    throw shellProcessError("inspect command", result);
  }
  const [status = "", out = "", err = ""] = result.stdout.split("\n");
  const [state, code = ""] = status.trim().split(" ");
  const exitCode = Number.parseInt(code, 10);

  return {
    state: state === "running" || state === "done" ? state : "unknown",
    exitCode: Number.isFinite(exitCode) ? exitCode : 1,
    stdout: new Uint8Array(Buffer.from(out, "base64")),
    stderr: new Uint8Array(Buffer.from(err, "base64")),
  };
}

/** Hands one spooled output file on as a stream, from the bytes each look brings back. */
function processOutput(
  executor: HarnessShellExecutor,
  path: string,
): ProcessOutput {
  // Unset once the reader cancels; from then on nothing is read or kept.
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let offset = 0;
  const push = (bytes: Uint8Array): void => {
    if (bytes.byteLength === 0) return;
    controller?.enqueue(bytes);
    offset += bytes.byteLength;
  };
  const stream = new ReadableStream<Uint8Array>({
    start: function (started) {
      controller = started;
    },
    cancel: function () {
      controller = undefined;
    },
  });

  return {
    stream: stream,
    close: () => controller?.close(),
    fail: (error) => controller?.error(error),
    next: () => ({
      path: shellQuote(controller ? path : "/dev/null"),
      offset: offset,
    }),
    take: async (bytes, ended): Promise<void> => {
      push(bytes);
      let full = bytes.byteLength === LOOK_STREAM_BYTES;
      while (full && controller) {
        const chunk = await readFileChunk(executor, path, offset);
        push(chunk?.bytes ?? new Uint8Array());
        full = ended && chunk?.bytes.byteLength === FILE_CHUNK_BYTES;
      }
    },
  };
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
  onAbort: () => PromiseLike<unknown>,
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

/** Sends a failed command again until the budget runs out; only for commands safe to repeat. */
function resending(
  executor: HarnessShellExecutor,
  abortSignal: AbortSignal | undefined,
): HarnessShellExecutor {
  return {
    ...executor,
    exec: async function (command, options) {
      const giveUpAt = Date.now() + READ_RETRY_BUDGET_MS;
      const mayResend = (): boolean =>
        !abortSignal?.aborted && Date.now() < giveUpAt;
      const waitToResend = async (): Promise<boolean> => {
        if (mayResend()) await delay(READ_RETRY_DELAY_MS);

        return mayResend();
      };
      for (;;) {
        try {
          const result = await executor.exec(command, options);
          if (READ_ANSWER_EXIT_CODES.has(result.exitCode)) return result;
          if (!(await waitToResend())) return result;
        } catch (error) {
          const final =
            error instanceof BudgetExhaustedError ||
            error instanceof ClientError ||
            isSandboxGoneError(error);
          if (final || !(await waitToResend())) throw error;
        }
      }
    },
  };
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
