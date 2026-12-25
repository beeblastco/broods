// Event: McpHostPayload from apps/core/src/harness/mcp/hosted.ts; the two roll together.
// The child is containment, not a trust boundary: it shares our UID, so keep the role empty.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// A child aborts CHILD_GRACE_MS before this, except in a rerun; the Lambda timeout is above both.
const RUN_TIMEOUT_MS = 30_000;
const TIMED_OUT = "mcp server run timed out";
const CHILD_GRACE_MS = 2_000;
// Far below Lambda's 200 MB stream cap: every byte lands in core's memory and agent context.
const OUTPUT_LIMIT_BYTES = 16 * 1024 * 1024;

const DEFAULT_MAX_CHILD_CALLS = 64;
const DEFAULT_CHILD_IDLE_SECONDS = 300;

const IDLE_EXIT_CODE = 113;
const NOT_STARTED = Symbol("not started");
const FRAMES_FD = 4;
const START_MARKER = 0x0a;

// Matched on line prefixes so big frames are never parsed; an id-less error ends the batch.
const END_PREFIX = Buffer.from('{"t":"end"', "latin1");
const BATCH_ERROR_PREFIX = Buffer.from('{"t":"error","error"', "latin1");
const TERMINAL_PREFIX_BYTES = BATCH_ERROR_PREFIX.length;

// Lambda serializes invocations per environment, so one slot is the whole pool.
let warm = null;

const streamifyResponse =
  globalThis.awslambda?.streamifyResponse ?? ((fn) => fn);

export const handler = streamifyResponse(async (event, responseStream) => {
  if (
    !event ||
    typeof event !== "object" ||
    typeof event.toolName !== "string"
  ) {
    endWithError(responseStream, "invalid mcp runner event");

    return;
  }
  let home = null;
  let state = null;
  try {
    const deadline = Date.now() + RUN_TIMEOUT_MS;
    const key = reuseKey(event);
    let keep = NOT_STARTED;
    if (matchesWarm(key)) {
      state = warm;
      home = mkdtempSync(join(tmpdir(), "broods-mcp-"));
      keep = await runRequest(state, event, home, responseStream, deadline);
    }
    if (keep === NOT_STARTED) {
      if (warm) retire(warm);
      if (home) rmSync(home, { recursive: true, force: true });
      reapStrays();
      emptyTmp();
      if (Date.now() >= deadline) throw new Error(TIMED_OUT);
      home = mkdtempSync(join(tmpdir(), "broods-mcp-"));
      const bundle = readBundleSource(event);
      bundle.catch(() => {});
      state = spawnChild(key, home, bundle);
      keep = await runRequest(state, event, home, responseStream, deadline);
    }
    if (keep && key !== null && !state.dead && !state.drained) {
      state.callsServed += 1;
      state.lastUsedAt = Date.now();
      warm = state;
    } else {
      retire(state);
    }
  } catch (error) {
    if (state) retire(state);
    endWithError(
      responseStream,
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    if (home) rmSync(home, { recursive: true, force: true });
  }
});

async function readBundleSource(event) {
  if (typeof event.bundleUrl !== "string") {
    throw new Error("mcp runner event needs bundleUrl");
  }
  const response = await fetch(event.bundleUrl);
  if (!response.ok) {
    throw new Error(
      `mcp server bundle fetch failed with HTTP ${response.status}`,
    );
  }

  return Buffer.from(await response.arrayBuffer());
}

async function runRequest(state, event, home, responseStream, deadline) {
  return await new Promise((resolve) => {
    const { child, frames } = state;
    state.stderr = "";
    let started = false;
    let forwardedBytes = 0;
    let terminal = null;
    let settled = false;
    const linePrefix = Buffer.alloc(TERMINAL_PREFIX_BYTES);
    let linePrefixLen = 0;
    const finish = (error, keep) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      frames.removeListener("data", onFrames);
      state.onExit = null;
      if (error) endWithError(responseStream, error);
      else if (keep !== NOT_STARTED) responseStream.end();
      resolve(keep);
    };
    // Exit can beat buffered output, so a run waits for the frames to end, unless it was stopped:
    // a detached grandchild that was handed the pipe holds it open.
    const settleDead = () => {
      if (!state.dead || !(state.drained || state.stopReason)) return;
      if (terminal !== null) {
        finish(undefined, false);
      } else if (state.stopReason) {
        finish(state.stopReason, false);
      } else if (forwardedBytes === 0) {
        const reused = state.callsServed > 0;
        if (reused && !started && state.exit?.code === IDLE_EXIT_CODE)
          finish(undefined, NOT_STARTED);
        else finish(deathReason(state), false);
      } else {
        finish(undefined, false);
      }
    };
    const stopForwarding = (reason) => {
      if (settled) return;
      state.stopReason ??= reason;
      killGroup(child);
      settleDead();
    };
    const timeout = setTimeout(
      () => stopForwarding(TIMED_OUT),
      Math.max(0, deadline - Date.now()),
    );

    const onFrames = (data) => {
      if (state.stopReason || terminal !== null) return;
      const chunk =
        !started && data[0] === START_MARKER ? data.subarray(1) : data;
      started = true;
      if (chunk.length === 0) return;
      let cut = chunk.length;
      let index = 0;
      while (index < chunk.length) {
        const newline = chunk.indexOf(0x0a, index);
        const lineEnd = newline === -1 ? chunk.length : newline;
        if (linePrefixLen < TERMINAL_PREFIX_BYTES) {
          const copied = chunk.copy(
            linePrefix,
            linePrefixLen,
            index,
            Math.min(lineEnd, index + TERMINAL_PREFIX_BYTES - linePrefixLen),
          );
          linePrefixLen += copied;
        }
        if (newline === -1) break;
        const isEnd = lineStartsWith(linePrefix, linePrefixLen, END_PREFIX);
        const isError = lineStartsWith(
          linePrefix,
          linePrefixLen,
          BATCH_ERROR_PREFIX,
        );
        linePrefixLen = 0;
        index = newline + 1;
        if (isEnd || isError) {
          terminal = isEnd ? "end" : "error";
          cut = index;
          break;
        }
      }
      const forwarded = cut === chunk.length ? chunk : chunk.subarray(0, cut);
      forwardedBytes += forwarded.length;
      if (forwardedBytes > OUTPUT_LIMIT_BYTES) {
        stopForwarding("mcp server output exceeded limit");

        return;
      }
      const flushed = responseStream.write(forwarded);
      if (terminal !== null) {
        finish(undefined, terminal === "end");

        return;
      }
      if (!flushed) {
        frames.pause();
        responseStream.once("drain", () => frames.resume());
      }
    };
    frames.on("data", onFrames);
    state.onExit = () => settleDead();
    if (state.dead) {
      state.drained = true;
      settleDead();

      return;
    }

    child.stdin.write(
      `${JSON.stringify({
        ...event,
        bundleUrl: undefined,
        home: home,
      })}\n`,
    );
    if (state.bundle) {
      const bundle = state.bundle;
      state.bundle = null;
      void bundle.then(
        (bytes) => state.bundleStream.end(bytes),
        (error) => {
          stopForwarding(
            error instanceof Error ? error.message : String(error),
          );
        },
      );
    }
  });
}

function spawnChild(key, home, bundle) {
  const child = spawn(process.execPath, [childRunnerPath()], {
    stdio: ["pipe", "ignore", "pipe", "pipe", "pipe"],
    env: scrubbedEnv(home),
    detached: true,
  });
  const state = {
    key: key,
    child: child,
    bundle: bundle,
    bundleStream: child.stdio[3],
    frames: child.stdio[FRAMES_FD],
    callsServed: 0,
    lastUsedAt: Date.now(),
    stderr: "",
    dead: false,
    drained: false,
    stopReason: null,
    exit: null,
    onExit: null,
  };
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    state.stderr += chunk;
    if (state.stderr.length > 16 * 1024)
      state.stderr = state.stderr.slice(-16 * 1024);
  });
  child.once("error", (error) => {
    state.dead = true;
    state.stderr ||= error instanceof Error ? error.message : String(error);
    state.onExit?.();
  });
  child.once("exit", (code, signal) => {
    state.dead = true;
    state.exit = { code: code, signal: signal };
    if (warm === state) warm = null;
    killGroup(child);
    state.onExit?.();
  });
  // Can come before `exit`, between two calls: matchesWarm must see it.
  state.frames.once("end", () => {
    state.drained = true;
    state.onExit?.();
  });
  // EPIPE from a child that exited early must not crash the handler.
  child.stdin.on("error", () => {});
  state.bundleStream.on("error", () => {});

  return state;
}

function ancestorPids() {
  const pids = new Set();
  let pid = String(process.pid);
  while (pid !== "0" && !pids.has(pid)) {
    pids.add(pid);
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      pid = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1] ?? "0";
    } catch {
      break;
    }
  }

  return pids;
}

function childRunnerPath() {
  const root = process.env.LAMBDA_TASK_ROOT;

  return root
    ? join(root, "child-runner.mjs")
    : fileURLToPath(new URL("./child-runner.mjs", import.meta.url));
}

function childTimeoutSeconds() {
  const graceBound = Math.floor((RUN_TIMEOUT_MS - CHILD_GRACE_MS) / 1000);
  const override = Number(process.env.TOOL_RUNNER_TIMEOUT_SECONDS);
  const seconds =
    Number.isFinite(override) && override > 0
      ? Math.min(graceBound, override)
      : graceBound;

  return String(Math.max(1, seconds));
}

function deathReason({ exit, stderr }) {
  const logged = stderr.trim();
  if (exit?.signal) {
    const reason = `mcp server process was killed by ${exit.signal} before it answered, not by the time or output limit`;

    return logged ? `${reason}: ${logged}` : reason;
  }

  return (
    logged ||
    `mcp server process exited with code ${exit?.code ?? "unknown"} before it answered`
  );
}

// Empties the working directory against a hostile bundle: names are read as bytes and a folder
// is renamed before it is entered (a name need not be UTF-8, chdir takes a string), the walk is
// by chdir with its own stack (deeper than the path limit or call stack), and modes are reset.
function emptyDir() {
  const list = () =>
    readdirSync(".", { withFileTypes: true, encoding: "buffer" });
  const open = [{ entries: list() }];
  for (;;) {
    const entry = open.at(-1).entries.pop();
    if (entry?.isDirectory()) {
      const name = randomUUID();
      renameSync(entry.name, name);
      chmodSync(name, 0o700);
      process.chdir(name);
      open.push({ name: name, entries: list() });
    } else if (entry) {
      unlinkSync(entry.name);
    } else {
      const { name } = open.pop();
      if (name === undefined) return;
      process.chdir("..");
      rmdirSync(name);
    }
  }
}

// /tmp outlives the child: what one account's bundle left is gone before the next child starts.
// A failure refuses the call under a fixed message: the cause names another account's file.
function emptyTmp() {
  if (!process.env.LAMBDA_TASK_ROOT) return;
  const cwd = process.cwd();
  try {
    process.chdir(tmpdir());
    emptyDir();
  } catch {
    throw new Error("mcp runner could not empty its temp folder");
  } finally {
    process.chdir(cwd);
  }
}

function endWithError(responseStream, error) {
  responseStream.write(`${JSON.stringify({ t: "error", error: error })}\n`);
  responseStream.end();
}

function killGroup(child) {
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {}
  }
}

function lineStartsWith(linePrefix, linePrefixLen, prefix) {
  return (
    linePrefixLen >= prefix.length &&
    linePrefix.subarray(0, prefix.length).equals(prefix)
  );
}

function matchesWarm(key) {
  if (!warm || warm.dead || warm.drained || warm.key !== key) return false;
  if (
    warm.callsServed >=
    positiveEnvInt("MCP_CHILD_MAX_CALLS", DEFAULT_MAX_CHILD_CALLS)
  ) {
    return false;
  }
  const idleSeconds = positiveEnvInt(
    "MCP_CHILD_IDLE_SECONDS",
    DEFAULT_CHILD_IDLE_SECONDS,
  );

  return Date.now() - warm.lastUsedAt <= idleSeconds * 1000;
}

function positiveEnvInt(name, fallback) {
  const value = Number(process.env[name]);

  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

// A bundle can setsid() out of killGroup's reach and live on beside the next account's child, so
// every same-UID process but our ancestors dies before a spawn (a Lambda extension would too).
// Only inside Lambda: anywhere else that UID owns the host's shell and everything else.
function reapStrays() {
  if (!process.env.LAMBDA_TASK_ROOT) return;
  let pids;
  try {
    pids = readdirSync("/proc").filter((name) => /^\d+$/.test(name));
  } catch {
    return;
  }
  const uid = process.getuid?.();
  const keep = ancestorPids();
  for (const pid of pids) {
    if (keep.has(pid)) continue;
    try {
      if (statSync(`/proc/${pid}`).uid !== uid) continue;
      process.kill(Number(pid), "SIGKILL");
    } catch {}
  }
}

function retire(state) {
  if (warm === state) warm = null;
  killGroup(state.child);
  state.frames.destroy();
}

function reuseKey(event) {
  if (process.env.MCP_CHILD_REUSE === "0") return null;
  if (
    typeof event.tenantId !== "string" ||
    typeof event.expectedSha256 !== "string"
  ) {
    return null;
  }

  return `${event.tenantId}:${event.expectedSha256}`;
}

// No AWS_* or Lambda vars: user code must not reach the execution role.
function scrubbedEnv(home) {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: home,
    TMPDIR: home,
    NODE_ENV: "production",
    TOOL_RUNNER_TIMEOUT_SECONDS: childTimeoutSeconds(),
  };
}
