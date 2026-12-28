// Follows every background job that can be read: ships its output to Loki as it is printed and
// settles the job when it ends, so one whose network blocks the callback still reports back.

import type { FunctionArgs, FunctionReturnType } from "convex/server";
import type { internal } from "@broods/convex/_generated/api";
import { stripVTControlCharacters } from "node:util";
import { runtime } from "../shared/convex/runtime.ts";
import { optionalEnv } from "../shared/env.ts";
import { toErrorMessage } from "../shared/errors.ts";
import { logInfo, logWarn, redactSensitiveText } from "../shared/log.ts";
import {
  getObservabilityContext,
  postOtlpLogs,
  type OtlpLogLine,
} from "../shared/otel.ts";
import type { ResolvedWorkspace } from "../shared/workspaces.ts";
import type { AsyncToolResultRecord } from "./async-tool-result.ts";
import { createSandboxExecutor } from "./sandbox/index.ts";
import type {
  ReservedSandbox,
  SandboxExecutor,
  SandboxExecutorConfig,
  SandboxJobRead,
  SandboxJobUsage,
} from "./sandbox/types.ts";
import { SandboxGoneError, sandboxReservationKey } from "./sandbox/utils.ts";
import { sandboxJobRef } from "./tools/async-status.tool.ts";
import { hashTraceContent } from "./trace-content.ts";

export const JOB_LOG_CAP_BYTES = 5_000_000;
export const JOB_READ_BYTES = 128 * 1024;

const CHECKPOINT_MS = 20_000;
const CLAIM_LIMIT = 50;
const COMMAND_CHARS = 200;
const EXIT_DRAIN_MS = 5 * 60_000;
const MAX_READS_IN_FLIGHT = 16;
// The shared scrubber skips anything shorter.
const MIN_SECRET_LINE_CHARS = 4;
// An idle web server uses about 0.3 s of CPU in this time, light steady work over 30 s.
const QUIET_CPU_SECONDS = 9;
const QUIET_MS = 15 * 60_000;
const READ_MIN_MS = 2_000;
const READ_MAX_MS = 10_000;
// The workdir client has no timeout of its own, and a hung read holds one of the slots.
const READ_TIMEOUT_MS = 45_000;
const RETRY_MAX_MS = 30_000;
const SETTLED_LOG_BYTES = 32 * 1024;
const TICK_MS = 500;
// How long a resting job is followed again after something used its machine.
const USED_FOLLOW_MS = 2 * 60_000;
// Reading keeps a machine awake, so even a busy job is let go after a day.
const WATCH_MAX_MS = 24 * 60 * 60_000;

/** What `bindAsyncToolResultSandbox` stores, so another pod can take the job over. */
export type JobWatchRecord = NonNullable<
  FunctionArgs<typeof internal.runtime.bindAsyncToolResultSandbox>["jobWatch"]
>;

export interface JobSettlement {
  resultId: string;
  status: "completed" | "failed";
  response?: { exitCode: number | null; logs: string };
  error?: string;
  secretValues: readonly string[];
}

export interface JobWatcherHooks {
  /** Rebuilds what a job claimed from another pod ran with. */
  loadRuntime: (
    row: AsyncToolResultRecord,
  ) => Promise<{ secretValues: string[]; workspaces: ResolvedWorkspace[] }>;
  settle: (settlement: JobSettlement) => Promise<void>;
}

interface JobWatch {
  resultId: string;
  jobId: string;
  accountId: string;
  agentId: string | undefined;
  command: string;
  startedAt: number;
  sandbox: ReservedSandbox;
  executor: SandboxExecutor;
  labels: Pick<JobWatchRecord, "project" | "stage" | "sandboxName" | "traceId">;
  mountRoot: string | undefined;
  secretValues: readonly string[];
  redactValues: readonly string[];
  ship: boolean;
  /** Asked on every read: the run may turn sensitive after it launched the job. */
  isSensitive: () => boolean;
  /** From then on `isSensitive` cannot change. */
  isRunOver: () => boolean;
  /** False once the secrets differ from the launch's, so its output cannot be cleaned. */
  canRedact: boolean;
  offset: number;
  droppingLine: boolean;
  lastReadAt: number;
  nextAt: number;
  waitMs: number;
  reading: boolean;
  exitedAt?: number;
  ended?: boolean;
  isFailing?: boolean;
  /** What the job had used when it last did something. */
  quiet?: SandboxJobUsage & { since: number };
  /** Idle or paused. Past `QUIET_MS` nothing runs on the machine, so the provider pauses it. */
  resting: boolean;
  /** Moves when anything but this watch uses the machine. */
  reservedUntil?: number;
}

interface PrintedLine {
  /** Byte position in the job's output. */
  at: number;
  text: string;
}

const owner = crypto.randomUUID();
const watches = new Map<string, JobWatch>();
const settling = new Set<Promise<void>>();
let hooks: JobWatcherHooks | undefined;
let timer: ReturnType<typeof setInterval> | undefined;
let checkpointAt = 0;
let checkpointing = false;
let readsInFlight = 0;

export function startJobWatcher(watcherHooks: JobWatcherHooks): void {
  if (timer) return;
  hooks = watcherHooks;
  checkpointAt = 0;
  timer = setInterval(tick, TICK_MS);
  timer.unref();
}

/** Hands every job to the next pod, then waits for the results being stored right now. */
export async function stopJobWatcher(): Promise<void> {
  if (!timer) return;
  clearInterval(timer);
  timer = undefined;
  const held = [...watches.values()];
  watches.clear();
  await saveWatches(held, true).catch((error: unknown): void => {
    logWarn("Background jobs not handed over; their leases lapse instead", {
      jobs: held.length,
      error: toErrorMessage(error),
    });
  });
  await Promise.allSettled(settling);
}

/**
 * Prepares to follow a job the caller just launched: store `record` on its row, then `start`.
 * Undefined when the job cannot be followed. A pod that is stopping leaves it to the next one.
 */
export function watchLaunchedJob(job: {
  resultId: string;
  jobId: string;
  command: string;
  sandboxName: string;
  config: SandboxExecutorConfig;
  sandbox: ReservedSandbox;
  mountRoot: string | undefined;
  isSensitive: () => boolean;
  isRunOver: () => boolean;
}): { record: JobWatchRecord; start: () => void } | undefined {
  const accountId = job.config.controlPlane?.accountId;
  const executor = createSandboxExecutor(job.config);
  if (!hooks || !accountId || !executor.readJob) return undefined;
  const context = getObservabilityContext();
  const secretValues = context?.secretValues ?? [];
  const labels = {
    project: context?.project ?? "",
    stage: context?.stage ?? "",
    sandboxName: job.sandboxName,
    ...(context?.traceId ? { traceId: context.traceId } : {}),
  };
  const watch = {
    resultId: job.resultId,
    jobId: job.jobId,
    accountId: accountId,
    agentId: context?.agentId,
    command: job.command,
    startedAt: Date.now(),
    sandbox: job.sandbox,
    executor: executor,
    labels: labels,
    mountRoot: job.mountRoot,
    secretValues: secretValues,
    isSensitive: job.isSensitive,
    isRunOver: job.isRunOver,
    canRedact: true,
    offset: 0,
    droppingLine: false,
    resting: false,
  };

  return {
    record: {
      ...labels,
      ...(job.mountRoot ? { mountRoot: job.mountRoot } : {}),
      owner: owner,
      secretsHash: secretsHash(accountId, secretValues),
    },
    start: (): void => {
      if (timer) addWatch(watch);
    },
  };
}

/** Whole lines of `chunk` and the bytes they span; at the end of the output, all of it. */
export function completeLines(
  chunk: Buffer,
  isLast: boolean,
): { text: string; bytes: number } {
  const end = isLast
    ? chunk.length
    : Math.max(chunk.lastIndexOf(10), chunk.lastIndexOf(13)) + 1;

  return { text: chunk.subarray(0, end).toString("utf8"), bytes: end };
}

/** A multi-line secret is printed one line per record, so each of its lines is hidden too. */
export function secretLines(secretValues: readonly string[]): string[] {
  return secretValues.flatMap((value) =>
    /[\r\n]/.test(value)
      ? [
          value,
          ...value
            .split(/[\r\n]+/)
            .filter((line) => line.trim().length >= MIN_SECRET_LINE_CHARS),
        ]
      : [value],
  );
}

function addWatch(
  watch: Pick<
    JobWatch,
    | "resultId"
    | "jobId"
    | "accountId"
    | "agentId"
    | "command"
    | "startedAt"
    | "sandbox"
    | "executor"
    | "labels"
    | "mountRoot"
    | "secretValues"
    | "isSensitive"
    | "isRunOver"
    | "canRedact"
    | "offset"
    | "droppingLine"
    | "resting"
    | "reservedUntil"
  >,
): void {
  const now = Date.now();
  watches.set(watch.resultId, {
    ...watch,
    redactValues: secretLines(watch.secretValues),
    // A run outside a deployment has no stage, so nobody could open its lines.
    ship:
      watch.canRedact &&
      optionalEnv("OTEL_EXPORTER_OTLP_ENDPOINT") !== undefined &&
      watch.labels.project !== "" &&
      watch.labels.stage !== "",
    lastReadAt: now,
    nextAt: now,
    waitMs: READ_MIN_MS,
    reading: false,
    // Rested on the pod before this one: a read now would restart the machine's idle time.
    ...(watch.resting
      ? {
          quiet: {
            cpuSeconds: 0,
            outputBytes: watch.offset,
            since: now - QUIET_MS,
          },
        }
      : {}),
  });
}

async function checkpoint(): Promise<void> {
  if (checkpointing) return;
  checkpointing = true;
  checkpointAt = Date.now() + CHECKPOINT_MS;
  try {
    const saved = [...watches.values()];
    const held = new Map(
      (await saveWatches(saved, false)).map((row) => [row.resultId, row]),
    );
    for (const watch of saved) {
      const row = held.get(watch.resultId);
      if (row) noteUse(watch, row.reservedUntil);
      else watches.delete(watch.resultId);
    }
    if (!timer) return;
    const claimed = await runtime.mutate("claimJobWatches", {
      owner: owner,
      limit: CLAIM_LIMIT,
    });
    await Promise.all(
      claimed.map((row) =>
        resumeWatch(row).catch((error: unknown): void => {
          logWarn("Background job not taken over", {
            resultId: row.resultId,
            error: toErrorMessage(error),
          });
        }),
      ),
    );
  } catch (error) {
    logWarn("Background job checkpoint failed", {
      error: toErrorMessage(error),
    });
  } finally {
    checkpointing = false;
  }
}

async function follow(watch: JobWatch): Promise<void> {
  const room = ships(watch)
    ? Math.max(0, Math.min(JOB_READ_BYTES, JOB_LOG_CAP_BYTES - watch.offset))
    : 0;
  const leftAlone = isLeftAlone(watch);
  const read = await readOutput(watch, watch.offset, room, leftAlone);
  // Another pod holds it now, and it reads the same bytes.
  if (!watches.has(watch.resultId)) return;
  if (read.state === "suspended") {
    watch.waitMs = RETRY_MAX_MS;
    // Time paused is not time the job did nothing. However it is resumed, it is followed again.
    if (watch.resting) followAgain(watch);
    else watch.quiet = undefined;
    watch.resting = true;

    return;
  }
  if (leftAlone) {
    watch.waitMs = RETRY_MAX_MS;
    watch.isFailing = false;

    return;
  }
  const isDrained = read.chunk.length < room || room === 0;
  if (read.state !== "running" && watch.exitedAt === undefined) {
    const settled = settle(watch, read);
    settling.add(settled);
    await settled.finally((): boolean => settling.delete(settled));
    watch.exitedAt = Date.now();
  }
  const isLast = watch.exitedAt !== undefined && isDrained;
  const bytes = await ship(watch, read, isLast, room);
  watch.lastReadAt = Date.now();
  watch.isFailing = false;
  const rests = isResting(watch, read);
  if (isLast) watch.ended = true;
  else if (!isDrained) watch.waitMs = 0;
  else if (rests) watch.waitMs = RETRY_MAX_MS;
  else if (bytes > 0) watch.waitMs = READ_MIN_MS;
  else watch.waitMs = Math.min(Math.max(watch.waitMs, 1_000) * 2, READ_MAX_MS);
}

function isLeftAlone(watch: JobWatch): boolean {
  return (
    watch.resting &&
    watch.quiet !== undefined &&
    Date.now() - watch.quiet.since >= QUIET_MS
  );
}

// A machine that cannot report usage is followed as if the job were busy.
function isResting(watch: JobWatch, read: SandboxJobRead): boolean {
  const { quiet } = watch;
  const { usage } = read;
  const now = Date.now();
  if (
    !usage ||
    !quiet ||
    usage.outputBytes !== quiet.outputBytes ||
    // Either way: the time of a child nobody waited for leaves the total.
    Math.abs(usage.cpuSeconds - quiet.cpuSeconds) >= QUIET_CPU_SECONDS
  ) {
    watch.quiet = usage && { ...usage, since: now };
    watch.resting = false;

    return false;
  }
  if (now - quiet.since < QUIET_MS) return false;
  if (!watch.resting) {
    logInfo("Background job is idle; its machine may pause", {
      resultId: watch.resultId,
      jobId: watch.jobId,
    });
  }
  watch.resting = true;

  return true;
}

function noteUse(watch: JobWatch, reservedUntil: number | undefined): void {
  const isUsed =
    watch.resting &&
    watch.reservedUntil !== undefined &&
    reservedUntil !== undefined &&
    reservedUntil > watch.reservedUntil;
  watch.reservedUntil = reservedUntil;
  if (!isUsed) return;
  followAgain(watch);
  watch.waitMs = READ_MIN_MS;
  watch.nextAt = Date.now();
}

function followAgain(watch: JobWatch): void {
  if (watch.quiet) watch.quiet.since = Date.now() - QUIET_MS + USED_FOLLOW_MS;
}

async function readOnce(watch: JobWatch): Promise<void> {
  watch.reading = true;
  readsInFlight += 1;
  try {
    await follow(watch);
  } catch (error) {
    // Only the provider's own word: a 404 from a proxy on the way is no proof.
    if (error instanceof SandboxGoneError && (await settleLost(watch))) {
      watch.ended = true;
    } else {
      watch.waitMs = Math.min(Math.max(watch.waitMs, 1_000) * 2, RETRY_MAX_MS);
      if (!watch.isFailing) {
        logWarn("Background job read failed; retrying", {
          resultId: watch.resultId,
          jobId: watch.jobId,
          error: toErrorMessage(error),
        });
      }
      watch.isFailing = true;
    }
  } finally {
    const now = Date.now();
    const isStuck =
      watch.exitedAt !== undefined && now - watch.exitedAt > EXIT_DRAIN_MS;
    if (isStuck || now - watch.startedAt > WATCH_MAX_MS) watch.ended = true;
    watch.nextAt = now + watch.waitMs;
    watch.reading = false;
    readsInFlight -= 1;
  }
}

async function readOutput(
  watch: JobWatch,
  offset: number,
  maxBytes: number,
  machineOnly = false,
): Promise<SandboxJobRead> {
  const expired = Promise.withResolvers<never>();
  const timeout = setTimeout((): void => {
    expired.reject(new Error("job read timed out"));
  }, READ_TIMEOUT_MS);
  try {
    return await Promise.race([
      watch.executor.readJob!({
        jobId: watch.jobId,
        reservationKey: watch.sandbox.reservationKey,
        externalId: watch.sandbox.externalId,
        ...(watch.mountRoot ? { mountRoot: watch.mountRoot } : {}),
        offset: offset,
        maxBytes: maxBytes,
        ...(machineOnly ? { machineOnly: true } : {}),
      }),
      expired.promise,
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

async function resumeWatch(row: AsyncToolResultRecord): Promise<void> {
  const job = sandboxJobRef(row.input);
  if (!job || !row.jobWatch || !row.sandbox || !hooks) return;
  if (watches.has(row.resultId)) return;
  if (Date.now() - Date.parse(row.createdAt) > WATCH_MAX_MS) {
    await runtime.mutate("checkpointJobWatches", {
      owner: owner,
      watches: [
        {
          resultId: row.resultId,
          shippedBytes: row.jobWatch.shippedBytes,
          ended: true,
        },
      ],
    });

    return;
  }
  const { secretValues, workspaces } = await hooks.loadRuntime(row);
  // Stopped meanwhile: the next pod takes the row once its lease lapses.
  if (!timer) return;
  const { reservationKey } = row.sandbox;
  // Two sandboxes on one workspace have a machine each.
  const config = workspaces.find(
    ({ namespace, sandbox }) =>
      sandbox &&
      `${job.namespace}/`.startsWith(`${namespace}/`) &&
      sandboxReservationKey({ namespace: job.namespace }, sandbox) ===
        reservationKey,
  )?.sandbox;
  const accountId = config?.controlPlane?.accountId;
  if (!config || !accountId) return;
  const executor = createSandboxExecutor(config);
  if (!executor.readJob) return;
  // Secrets changed since the launch: the old ones cannot be hidden, so nothing more ships.
  const canRedact =
    row.jobWatch.secretsHash === secretsHash(accountId, secretValues);
  // Without this mark the run may have turned sensitive unseen, so nothing more ships.
  const isKnownClean = row.jobWatch.isRunClean === true;
  logInfo("Background job taken over", {
    resultId: row.resultId,
    ships: canRedact && isKnownClean,
  });
  addWatch({
    resultId: row.resultId,
    jobId: job.jobId,
    accountId: accountId,
    agentId: config.controlPlane?.agentId,
    command: job.command,
    startedAt: Date.parse(row.createdAt),
    sandbox: row.sandbox,
    executor: executor,
    labels: row.jobWatch,
    mountRoot: row.jobWatch.mountRoot,
    secretValues: secretValues,
    isSensitive: (): boolean => !isKnownClean,
    isRunOver: (): boolean => true,
    canRedact: canRedact,
    offset: row.jobWatch.shippedBytes,
    droppingLine: row.jobWatch.droppingLine === true,
    resting: row.jobWatch.restingReservedUntil !== undefined,
    reservedUntil: row.jobWatch.restingReservedUntil,
  });
}

function saveWatches(
  saved: JobWatch[],
  handOver: boolean,
): Promise<FunctionReturnType<typeof internal.runtime.checkpointJobWatches>> {
  if (saved.length === 0) return Promise.resolve([]);

  return runtime.mutate("checkpointJobWatches", {
    owner: owner,
    handOver: handOver,
    watches: saved.map((watch) => ({
      resultId: watch.resultId,
      shippedBytes: watch.offset,
      ...(watch.droppingLine ? { droppingLine: true } : {}),
      ...(watch.ended ? { ended: true } : {}),
      // Just used, or paused: the next pod must read the job once to know what it does now.
      ...((handOver ? isLeftAlone(watch) : watch.resting)
        ? { resting: true }
        : {}),
      ...(watch.isRunOver() && !watch.isSensitive()
        ? { isRunClean: true }
        : {}),
    })),
  });
}

function secretsHash(
  accountId: string,
  secretValues: readonly string[],
): string {
  return hashTraceContent(accountId, [...new Set(secretValues)].sort());
}

async function settle(watch: JobWatch, read: SandboxJobRead): Promise<void> {
  if (read.state === "unknown") {
    if (!(await settleLost(watch))) throw new Error("job result not stored");

    return;
  }
  const exitCode = read.exitCode ?? null;
  // Through `readJob`: `jobLogs` would resume a machine paused meanwhile. The exit code is known,
  // so a machine that can no longer be read does not change the result.
  const logs = watch.canRedact
    ? await settledLogs(watch)
    : "[output left out: a secret changed while the job ran]";
  await hooks?.settle({
    resultId: watch.resultId,
    status: read.state === "completed" ? "completed" : "failed",
    response: { exitCode: exitCode, logs: logs },
    ...(read.state === "completed"
      ? {}
      : {
          error: `Background job exited with code ${exitCode ?? "unknown"}\n${logs}`,
        }),
    secretValues: watch.secretValues,
  });
}

// A stored result is final, so output that cannot be read must not pass for no output.
async function settledLogs(watch: JobWatch): Promise<string> {
  const readTail = (): Promise<SandboxJobRead> =>
    readOutput(watch, -SETTLED_LOG_BYTES, SETTLED_LOG_BYTES);
  const tail = await readTail()
    .catch(readTail)
    .catch((): null => null);

  return tail === null || tail.state === "suspended"
    ? "[output could not be read]"
    : tail.chunk.toString("utf8");
}

// False when the result could not be stored, so the caller tries again.
async function settleLost(watch: JobWatch): Promise<boolean> {
  if (watch.exitedAt !== undefined) return true;
  try {
    await hooks?.settle({
      resultId: watch.resultId,
      status: "failed",
      error: watch.resting
        ? "The sandbox was released while the background job was idle or paused; its result is unknown"
        : "The sandbox was gone before the background job finished",
      secretValues: watch.secretValues,
    });

    return true;
  } catch {
    return false;
  }
}

// Returns the bytes shipped. A refused push throws, so the same bytes are read again.
async function ship(
  watch: JobWatch,
  read: SandboxJobRead,
  isLast: boolean,
  room: number,
): Promise<number> {
  if (!ships(watch)) return 0;
  const isWholeRoom = read.chunk.length > 0 && read.chunk.length === room;
  const whole = completeLines(read.chunk, isLast);
  const isLongLine = isWholeRoom && whole.bytes === 0;
  const isAtCap = watch.offset + read.chunk.length >= JOB_LOG_CAP_BYTES;
  const bytes = isLongLine ? read.chunk.length : whole.bytes;
  const lines = isLongLine
    ? watch.droppingLine || isAtCap
      ? []
      : [
          {
            at: watch.offset,
            text: `[line over ${JOB_READ_BYTES / 1024} KB left out]`,
          },
        ]
    : printedLines(watch, whole.text);
  const end = watch.offset + bytes;
  if (end >= JOB_LOG_CAP_BYTES && bytes > 0) {
    lines.push({
      at: end,
      text: `[output past ${JOB_LOG_CAP_BYTES / 1_000_000} MB is not kept]`,
    });
  }
  const exitCode = isLast ? (read.exitCode ?? null) : null;
  if (exitCode !== null) lines.push({ at: end + 1, text: `exit ${exitCode}` });
  if (lines.length > 0) {
    const isTaken = await postOtlpLogs(
      {
        "service.name": "broods-sandbox",
        account_id: watch.accountId,
        project: watch.labels.project,
        stage: watch.labels.stage,
      },
      logLines(watch, lines, exitCode),
    );
    if (!isTaken) {
      logWarn("Background job lines refused by the collector and dropped", {
        resultId: watch.resultId,
        lines: lines.length,
      });
    }
  }
  if (bytes > 0) watch.droppingLine = isLongLine;
  watch.offset += bytes;

  return bytes;
}

// The rest of a line already reported as left out is skipped.
function printedLines(watch: JobWatch, text: string): PrintedLine[] {
  let at = watch.offset;

  return text
    .split(/(?<=\r\n|\n|\r(?!\n))/)
    .map((raw) => {
      const line = { at: at, text: raw };
      at += Buffer.byteLength(raw);

      return line;
    })
    .slice(watch.droppingLine ? 1 : 0)
    .map((line) => ({
      at: line.at,
      text: redactSensitiveText(
        stripVTControlCharacters(line.text.replace(/[\r\n]+$/, "")),
        watch.redactValues,
      ),
    }))
    .filter((line) => line.text.trim() !== "");
}

// Lines carry no time of their own, so they are spread over the stretch they were printed in.
function logLines(
  watch: JobWatch,
  lines: PrintedLine[],
  exitCode: number | null,
): OtlpLogLine[] {
  const now = Date.now();
  // Not further back: Loki refuses lines much older than a stream's newest.
  const from = Math.max(watch.lastReadAt, now - RETRY_MAX_MS);
  const step = (now - from) / lines.length;
  const shared = {
    source: "sandbox-job",
    provider: watch.sandbox.provider,
    sandbox_name: watch.labels.sandboxName,
    job_id: watch.jobId,
    job_command: redactSensitiveText(watch.command, watch.redactValues).slice(
      0,
      COMMAND_CHARS,
    ),
    ...(watch.agentId ? { agent_id: watch.agentId } : {}),
    ...(watch.labels.traceId ? { trace_id: watch.labels.traceId } : {}),
  };

  return lines.map((line, index) => ({
    body: line.text,
    timeMs: from + step * (index + 1),
    attributes: {
      ...shared,
      // Where the line starts in the output, so a repeated read gives it the same id.
      log_id: `${watch.jobId}:${line.at}`,
      line: String(line.at),
      ...(exitCode !== null && index === lines.length - 1
        ? { exit_code: String(exitCode) }
        : {}),
    },
  }));
}

function ships(watch: JobWatch): boolean {
  return watch.ship && !watch.isSensitive();
}

function tick(): void {
  const now = Date.now();
  if (now >= checkpointAt) void checkpoint();
  // Longest due first, so busy or hung machines cannot keep the others waiting.
  const due = [...watches.values()]
    .filter((watch) => !watch.reading && !watch.ended && watch.nextAt <= now)
    .sort((a, b) => a.nextAt - b.nextAt);
  for (const watch of due.slice(0, MAX_READS_IN_FLIGHT - readsInFlight)) {
    void readOnce(watch);
  }
}
