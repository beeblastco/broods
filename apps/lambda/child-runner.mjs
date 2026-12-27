// The bundle arrives once on fd 3; each stdin NDJSON line is one batch. On fd 4 a batch writes its
// start marker, id-tagged frames, then `end`; an untagged error frame instead retires the process.

import { createHash } from "node:crypto";
import { createReadStream, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const BUNDLE_FD = 3;
const FRAMES_FD = 4;
const START_MARKER = "\n";
// Tells handler.mjs no batch was running, so a waiting one may go to a new child; keep in step.
const IDLE_EXIT_CODE = 113;
const DEFAULT_TIMEOUT_SECONDS = 30;

// Served from memory by the loader hook, yet it must be a file URL: bundlers emit
// `createRequire(import.meta.url)`, which throws on a data: URL.
const BUNDLE_URL = pathToFileURL(
  join(process.env.LAMBDA_TASK_ROOT ?? process.cwd(), "broods-mcp-bundle.mjs"),
).href;

let settled = true;
let poisoned = false;
process.on("unhandledRejection", (reason) => {
  console.error("[mcp-runner] unhandled rejection:", reason);
  poisoned = true;
  if (settled) process.exit(IDLE_EXIT_CODE);
});

await runRequestLoop();

async function runRequestLoop() {
  let bundle = await readBundleBytes();
  const actualSha = createHash("sha256").update(bundle).digest("hex");
  let fetchLike;
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === "") continue;
    settled = false;
    writeFileSync(FRAMES_FD, START_MARKER);
    const cpuBaseline = process.cpuUsage();
    const controller = new AbortController();
    const timeout = setTimeout(() => {
      const reason = new Error("mcp server run timed out");
      controller.abort(reason);
      emitTerminal({ t: "error", error: reason.message }, cpuBaseline, 1);
    }, runTimeoutMs());
    try {
      const payload = parsePayload(JSON.parse(line));
      if (payload.expectedSha256 !== actualSha) {
        throw new Error("bundle hash mismatch inside mcp runner");
      }
      // A fresh scratch dir per batch: no invocation sees what another wrote to HOME/TMPDIR.
      if (payload.home !== undefined) {
        process.env.HOME = payload.home;
        process.env.TMPDIR = payload.home;
      }
      if (fetchLike === undefined) {
        fetchLike = resolveFetchHandler(await importBundle(bundle));
        bundle = null;
      }
      await Promise.all(
        payload.requests.map(async (request) => {
          try {
            const result = await runMcpRequest(
              fetchLike,
              request.mcpRequest,
              controller.signal,
            );
            emitRequestFrame({ t: "final", id: request.id, result: result });
          } catch (error) {
            emitRequestFrame({
              t: "error",
              id: request.id,
              error: errorMessage(error),
            });
          }
        }),
      );
      clearTimeout(timeout);
      emitTerminal({ t: "end" }, cpuBaseline, poisoned ? IDLE_EXIT_CODE : null);
    } catch (error) {
      clearTimeout(timeout);
      emitTerminal({ t: "error", error: errorMessage(error) }, cpuBaseline, 1);
    }
  }
  process.exit(0);
}

function resolveFetchHandler(module) {
  const handler = module.default;
  const fetchLike =
    handler && typeof handler.fetch === "function"
      ? handler.fetch.bind(handler)
      : typeof handler === "function"
        ? handler
        : null;
  if (!fetchLike) {
    throw new Error(
      "mcp server bundle default export must be a fetch handler (createMcpHandler)",
    );
  }

  return fetchLike;
}

async function runMcpRequest(fetchLike, mcp, abortSignal) {
  const request = new Request("http://mcp-hosted.internal/mcp", {
    method: mcp.method,
    headers: mcp.headers,
    ...(mcp.body !== undefined && mcp.method !== "GET"
      ? { body: mcp.body }
      : {}),
    signal: abortSignal,
  });
  const response = await fetchLike(request);
  const body = await response.text();

  return {
    status: response.status,
    headers: Object.fromEntries(response.headers.entries()),
    body: body,
  };
}

async function readBundleBytes() {
  const chunks = [];
  for await (const chunk of createReadStream(null, { fd: BUNDLE_FD })) {
    chunks.push(chunk);
  }

  return Buffer.concat(chunks);
}

// Never on disk: /tmp survives in a warm Lambda sandbox, readable by later processes.
async function importBundle(source) {
  registerHooks({
    load: (url, context, next) =>
      url === BUNDLE_URL
        ? { format: "module", source: source, shortCircuit: true }
        : next(url, context),
    resolve: (specifier, context, next) =>
      specifier === BUNDLE_URL
        ? { url: BUNDLE_URL, format: "module", shortCircuit: true }
        : next(specifier, context),
  });

  return await import(BUNDLE_URL);
}

// Every frame leads with `t` (then `id` when tagged): handler.mjs classifies lines by prefix.
function emitRequestFrame(frame) {
  if (settled) return;
  writeFrameSync(frame);
}

function emitTerminal(frame, cpuBaseline, exitCode) {
  if (settled) return;
  settled = true;
  const cpu = process.cpuUsage(cpuBaseline);
  writeFrameSync({ ...frame, cpuUsec: cpu.user + cpu.system });
  if (exitCode !== null) process.exit(exitCode);
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function parsePayload(payload) {
  if (!payload || typeof payload !== "object" || payload.mode !== "mcp") {
    throw new Error("invalid mcp runner payload");
  }
  if (typeof payload.expectedSha256 !== "string") {
    throw new Error("mcp runner payload missing expectedSha256");
  }
  if (typeof payload.toolName !== "string") {
    throw new Error("mcp runner payload missing toolName");
  }
  if (!Array.isArray(payload.requests) || payload.requests.length === 0) {
    throw new Error("mcp runner payload missing requests");
  }

  return {
    mode: "mcp",
    expectedSha256: payload.expectedSha256,
    toolName: payload.toolName,
    ...(typeof payload.home === "string" ? { home: payload.home } : {}),
    requests: payload.requests.map(parseRequest),
  };
}

function parseRequest(request) {
  const mcp = request?.mcpRequest;
  if (typeof request?.id !== "string" || request.id === "") {
    throw new Error("mcp runner request missing id");
  }
  if (!mcp || typeof mcp !== "object" || typeof mcp.method !== "string") {
    throw new Error("mcp runner request missing mcpRequest");
  }

  return {
    id: request.id,
    mcpRequest: {
      method: mcp.method,
      headers:
        mcp.headers && typeof mcp.headers === "object" ? mcp.headers : {},
      body: typeof mcp.body === "string" ? mcp.body : undefined,
    },
  };
}

function writeFrameSync(frame) {
  writeFileSync(FRAMES_FD, `${JSON.stringify(frame)}\n`);
}

function runTimeoutMs() {
  const value = Number(process.env.TOOL_RUNNER_TIMEOUT_SECONDS);
  const seconds =
    Number.isFinite(value) && value > 0 ? value : DEFAULT_TIMEOUT_SECONDS;

  return seconds * 1000;
}
