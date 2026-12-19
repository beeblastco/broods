// Long-lived processes on a reservation: the job scripts plus stdin, a byte cursor and attach.

import { Buffer } from "node:buffer";

import {
  launchScript,
  parseJobStatus,
  statusScript,
  stopScript,
} from "./jobs.ts";
import type { SandboxExecutor, SandboxJobState } from "./types.ts";
import { shellQuote } from "./utils.ts";

const PROCESS_DIR = "/tmp/broods-processes";
const MAX_RUNNING_PROCESSES = 64;
// Per reservation, as Archil's default `max_concurrent_execs`; detached processes do not count.
export const MAX_ATTACHED_PROCESSES = 32;
export const MAX_STDIN_BYTES = 64 * 1024;
const READ_LIMIT_BYTES = 64 * 1024;
const ATTACH_WAIT_TENTHS = 100;
const CONTROL_SECONDS = 30;
export const PROCESS_ID = /^proc_[a-f0-9]{32}$/;

export type ProcessState = "running" | "exited" | "unknown";

export interface ProcessTarget {
  executor: SandboxExecutor;
  reservationKey: string;
  // One reservation; attach caps and takeovers count within it.
  scope: string;
}

export interface ProcessRead {
  processId: string;
  state: ProcessState;
  exitCode: number | null;
  output: string;
  cursor: number;
}

export type ProcessEvent =
  | { type: "started"; processId: string }
  | { type: "output"; data: string; cursor: number }
  | { type: "exit"; exitCode: number | null; cursor: number }
  | { type: "detached"; reason: string }
  | { type: "error"; message: string };

export interface AttachOptions {
  shared?: boolean;
  first?: ProcessEvent;
  onClose?: () => Promise<void>;
}

const attached = new Map<string, Set<AbortController>>();
const owners = new Map<string, AbortController>();

/** Starts `command` detached with stdin open; its output goes to a log read by byte cursor. */
export async function startProcess(
  target: ProcessTarget,
  command: string,
  options: { cwd?: string; env?: Record<string, string> } = {},
): Promise<string> {
  const processId = `proc_${crypto.randomUUID().replaceAll("-", "")}`;
  await shell(
    target,
    `mkdir -p -m 700 ${shellQuote(PROCESS_DIR)} || exit 1\n${launchScript(
      PROCESS_DIR,
      processId,
      options.cwd ?? ".",
      command,
      { maxConcurrentJobs: MAX_RUNNING_PROCESSES, stdin: true },
    )}\n${startedScript(processId)}`,
    options.env,
  );

  return processId;
}

/**
 * Streams the process's output from `cursor` as SSE until it exits or the client goes.
 * Null when the reservation already holds `MAX_ATTACHED_PROCESSES` attachments.
 */
export function attachProcess(
  target: ProcessTarget,
  processId: string,
  cursor: number,
  options: AttachOptions = {},
): ReadableStream<Uint8Array> | null {
  const ownerKey = `${target.scope}\n${processId}`;
  if (!options.shared) owners.get(ownerKey)?.abort("taken over");
  const live = attached.get(target.scope) ?? new Set<AbortController>();
  if (live.size >= MAX_ATTACHED_PROCESSES) return null;
  const controller = new AbortController();
  live.add(controller);
  attached.set(target.scope, live);
  if (!options.shared) owners.set(ownerKey, controller);
  const release = (): void => {
    live.delete(controller);
    if (live.size === 0) attached.delete(target.scope);
    if (owners.get(ownerKey) === controller) owners.delete(ownerKey);
  };
  controller.signal.addEventListener("abort", release, { once: true });
  const encoder = new TextEncoder();

  return new ReadableStream<Uint8Array>({
    start: function (sink): void {
      const send = (event: ProcessEvent): void => {
        sink.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      };
      void (async (): Promise<void> => {
        try {
          if (options.first) send(options.first);
          let at = cursor;
          while (!controller.signal.aborted) {
            const read = await readProcess(
              target,
              processId,
              at,
              ATTACH_WAIT_TENTHS,
            );
            if (controller.signal.aborted) break;
            if (read.output)
              send({ type: "output", data: read.output, cursor: read.cursor });
            else sink.enqueue(encoder.encode(": keepalive\n\n"));
            const drained = read.cursor === at;
            at = read.cursor;
            if (read.state !== "running" && drained) {
              send({ type: "exit", exitCode: read.exitCode, cursor: at });
              break;
            }
          }
          if (controller.signal.reason === "taken over")
            send({ type: "detached", reason: "another client attached" });
        } catch (error) {
          send({
            type: "error",
            message: error instanceof Error ? error.message : String(error),
          });
        } finally {
          controller.abort("closed");
          await options.onClose?.().catch((): undefined => undefined);
          try {
            sink.close();
          } catch {
            // The client already cancelled the stream.
          }
        }
      })();
    },
    cancel: function (): void {
      controller.abort("disconnected");
    },
  });
}

/** Stops the whole process group and answers its final state. */
export async function killProcess(
  target: ProcessTarget,
  processId: string,
): Promise<Omit<ProcessRead, "output" | "cursor">> {
  const pid = shellQuote(`${PROCESS_DIR}/${processId}.pid`);
  const stdout = await shell(
    target,
    `if [ -f ${pid} ]; then ${stopScript(PROCESS_DIR, processId)}; fi\n${statusScript(PROCESS_DIR, processId)}`,
  );
  const status = parseJobStatus(processId, stdout);

  return {
    processId: processId,
    state: processState(status.state),
    exitCode: status.exitCode ?? null,
  };
}

/** Output from `cursor`, waiting up to `waitTenths` for some; never ends mid-character. */
export async function readProcess(
  target: ProcessTarget,
  processId: string,
  cursor: number,
  waitTenths: number,
): Promise<ProcessRead> {
  const f = (ext: string): string =>
    shellQuote(`${PROCESS_DIR}/${processId}.${ext}`);
  const stdout = await shell(
    target,
    [
      `n=0`,
      `if [ -f ${f("log")} ]; then`,
      `while [ ! -f ${f("exit")} ] && kill -0 "$(cat ${f("pid")} 2>/dev/null)" 2>/dev/null && [ "$(($(wc -c < ${f("log")})))" -le ${cursor} ] && [ "$n" -lt ${waitTenths} ]; do sleep 0.1; n=$((n + 1)); done`,
      `fi`,
      statusScript(PROCESS_DIR, processId),
      `tail -c +${cursor + 1} ${f("log")} 2>/dev/null | head -c ${READ_LIMIT_BYTES} | base64`,
    ].join("\n"),
    undefined,
    CONTROL_SECONDS + waitTenths / 10,
  );
  const newline = stdout.indexOf("\n");
  const status = parseJobStatus(
    processId,
    newline < 0 ? stdout : stdout.slice(0, newline),
  );
  const bytes = Buffer.from(
    newline < 0 ? "" : stdout.slice(newline + 1),
    "base64",
  );
  const done = status.state !== "running" && bytes.length < READ_LIMIT_BYTES;
  const kept = done ? bytes.length : completeUtf8Length(bytes);

  return {
    processId: processId,
    state: processState(status.state),
    exitCode: status.exitCode ?? null,
    output: bytes.subarray(0, kept).toString("utf8"),
    cursor: cursor + kept,
  };
}

/** Appends to the process's stdin, and closes it when `close`; answers its state then. */
export async function writeProcessStdin(
  target: ProcessTarget,
  processId: string,
  data: string,
  close: boolean,
): Promise<"written" | "exited" | "closed" | "unknown"> {
  const f = (ext: string): string =>
    shellQuote(`${PROCESS_DIR}/${processId}.${ext}`);
  const stdout = await shell(
    target,
    [
      `if [ -f ${f("exit")} ]; then echo exited`,
      `elif [ -f ${f("eof")} ]; then echo closed`,
      `elif [ ! -f ${f("stdin")} ]; then echo unknown`,
      `else`,
      ...(data
        ? [
            `printf %s ${shellQuote(Buffer.from(data, "utf8").toString("base64"))} | base64 -d >> ${f("stdin")} || exit 1`,
          ]
        : []),
      ...(close
        ? [`: > ${f("eof")}`, `kill "$(cat ${f("tail")})" 2>/dev/null`]
        : []),
      `echo written`,
      `fi`,
    ].join("\n"),
  );
  const answer = stdout.trim();

  return answer === "exited" || answer === "closed" || answer === "unknown"
    ? answer
    : "written";
}

// Answers once the detached wrapper has written its pid, so a kill right after reaches it.
function startedScript(processId: string): string {
  const pid = shellQuote(`${PROCESS_DIR}/${processId}.pid`);

  return `n=0; until [ -s ${pid} ] || [ "$n" -ge 50 ]; do sleep 0.1; n=$((n + 1)); done`;
}

function processState(state: SandboxJobState): ProcessState {
  if (state === "unknown" || state === "running") return state;

  return "exited";
}

async function shell(
  target: ProcessTarget,
  code: string,
  env?: Record<string, string>,
  timeoutSeconds = CONTROL_SECONDS,
): Promise<string> {
  const result = await target.executor.run({
    code: code,
    reservationKey: target.reservationKey,
    timeoutSeconds: timeoutSeconds,
    outputLimitBytes: READ_LIMIT_BYTES * 2,
    ...(env ? { env: env } : {}),
  });
  if (result.exitCode !== 0)
    throw new Error(
      result.stderr.trim() || `the process command exited ${result.exitCode}`,
    );

  return result.stdout;
}

// Bytes up to the last whole UTF-8 character, so a later read starts on a character.
function completeUtf8Length(bytes: Uint8Array): number {
  for (let back = 1; back <= Math.min(3, bytes.length); back++) {
    const byte = bytes[bytes.length - back] ?? 0;
    if ((byte & 0xc0) === 0x80) continue;
    const width = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;

    return width > back ? bytes.length - back : bytes.length;
  }

  return bytes.length;
}
