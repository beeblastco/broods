import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseRunnerFrame, type RunnerFrame } from "../src/harness/frames.ts";

const handlerPath = fileURLToPath(
  new URL("../../lambda/handler.mjs", import.meta.url),
);

// An exported LAMBDA_TASK_ROOT would arm the handler's same-UID reap against the host.
const { LAMBDA_TASK_ROOT: _taskRoot, ...hostEnv } = process.env;

interface HostedResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

interface RunnerEvent {
  tenantId?: string;
  bundle: string;
  batch?: number;
  waitMs?: number;
}

// Module state is what process reuse keeps: a fresh child answers 1, a reused one counts up.
const COUNTER_BUNDLE = [
  `let calls = 0;`,
  `export default () => {`,
  `  calls += 1;`,
  `  return new Response(JSON.stringify({ calls: calls, home: process.env.TMPDIR }));`,
  `};`,
].join("\n");

// One driver process invokes the handler per event, as a warm Lambda serializes invocations.
async function invokeSequence(
  events: RunnerEvent[],
  parentEnv: Record<string, string> = {},
): Promise<{ runs: string[]; bundleFetches: number }> {
  const dir = await mkdtemp(join(tmpdir(), "broods-reuse-drv-"));
  let bundleFetches = 0;
  const server = Bun.serve({
    port: 0,
    fetch: (request) => {
      bundleFetches += 1;
      const name = new URL(request.url).pathname.slice(1);
      const event = events.find((entry) => bundleName(entry.bundle) === name);

      return new Response(event?.bundle ?? "", {
        status: event ? 200 : 404,
      });
    },
  });
  try {
    const driver = join(dir, "driver.mjs");
    const driverEvents = events.map((event) => ({
      mode: "mcp",
      toolName: "server-under-test",
      ...(event.tenantId !== undefined ? { tenantId: event.tenantId } : {}),
      ...(event.waitMs !== undefined ? { waitMs: event.waitMs } : {}),
      expectedSha256: new Bun.CryptoHasher("sha256")
        .update(event.bundle)
        .digest("hex"),
      bundleUrl: new URL(bundleName(event.bundle), server.url).href,
      requests: Array.from({ length: event.batch ?? 1 }, (_, index) => ({
        id: String(index + 1),
        mcpRequest: { method: "POST", headers: {}, body: "{}" },
      })),
    }));
    await writeFile(
      driver,
      [
        `import { PassThrough } from "node:stream";`,
        `import { handler } from ${JSON.stringify(handlerPath)};`,
        `const events = ${JSON.stringify(driverEvents)};`,
        `const runs = [];`,
        `for (const { waitMs, ...event } of events) {`,
        `  const responseStream = new PassThrough();`,
        `  let stdout = "";`,
        `  const consumed = (async () => {`,
        `    for await (const chunk of responseStream) stdout += chunk;`,
        `  })();`,
        `  await handler(event, responseStream);`,
        `  await consumed;`,
        `  runs.push(stdout);`,
        `  if (waitMs) await new Promise((resolve) => setTimeout(resolve, waitMs));`,
        `}`,
        `process.stdout.write(JSON.stringify({ runs: runs }));`,
        `process.exit(0);`,
      ].join("\n"),
    );

    const result = await new Promise<{ runs: string[] }>((resolve, reject) => {
      const child = spawn("node", [driver], {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...hostEnv, ...parentEnv },
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (chunk) => (out += chunk));
      child.stderr.on("data", (chunk) => (err += chunk));
      child.once("error", reject);
      child.once("exit", () => {
        try {
          resolve(JSON.parse(out) as { runs: string[] });
        } catch {
          reject(new Error(`driver produced no JSON: ${out}${err}`));
        }
      });
    });

    return { runs: result.runs, bundleFetches: bundleFetches };
  } finally {
    await server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
}

function bundleName(bundle: string): string {
  return `${new Bun.CryptoHasher("sha256").update(bundle).digest("hex")}.mjs`;
}

function finalBodies(run: string | undefined): unknown[] {
  return frames(run)
    .filter(
      (frame): frame is Extract<RunnerFrame, { t: "final" }> =>
        frame.t === "final",
    )
    .sort((a, b) => Number(a.id) - Number(b.id))
    .map((frame) => JSON.parse((frame.result as HostedResponse).body));
}

function finalBody(run: string | undefined): unknown {
  const bodies = finalBodies(run);
  expect(bodies).toHaveLength(1);

  return bodies[0];
}

function frames(run: string | undefined): RunnerFrame[] {
  return (run ?? "")
    .split("\n")
    .map(parseRunnerFrame)
    .filter((frame) => frame !== null);
}

function terminalFrame(run: string | undefined): RunnerFrame | undefined {
  return frames(run).at(-1);
}

describe("mcp-runner warm reuse", () => {
  it("serves a whole batch in one child and keeps it warm", async () => {
    const { runs, bundleFetches } = await invokeSequence([
      { tenantId: "acct-1", bundle: COUNTER_BUNDLE, batch: 3 },
      { tenantId: "acct-1", bundle: COUNTER_BUNDLE },
    ]);

    expect(
      finalBodies(runs[0])
        .map((body) => (body as { calls: number }).calls)
        .sort((a, b) => a - b),
    ).toEqual([1, 2, 3]);
    expect(terminalFrame(runs[0])?.t).toBe("end");
    expect((finalBody(runs[1]) as { calls: number }).calls).toBe(4);
    expect(bundleFetches).toBe(1);
  }, 30_000);

  it("gives every call a fresh TMPDIR and HOME", async () => {
    const bundle = [
      `import { writeFileSync, existsSync } from "node:fs";`,
      `import { join } from "node:path";`,
      `let previous = null;`,
      `export default () => {`,
      `  const marker = join(process.env.TMPDIR, "leak.txt");`,
      `  const body = {`,
      `    home: process.env.TMPDIR,`,
      `    sameDirAsLastCall: previous === process.env.TMPDIR,`,
      `    previousMarkerVisible: previous !== null && existsSync(join(previous, "leak.txt")),`,
      `  };`,
      `  writeFileSync(marker, "leak");`,
      `  previous = process.env.TMPDIR;`,
      `  return new Response(JSON.stringify(body));`,
      `};`,
    ].join("\n");

    const { runs } = await invokeSequence([
      { tenantId: "acct-1", bundle: bundle },
      { tenantId: "acct-1", bundle: bundle },
    ]);
    const second = finalBody(runs[1]) as {
      sameDirAsLastCall: boolean;
      previousMarkerVisible: boolean;
    };

    expect(second.sameDirAsLastCall).toBe(false);
    expect(second.previousMarkerVisible).toBe(false);
  }, 30_000);

  it("never hands a used child to another account", async () => {
    const { runs } = await invokeSequence([
      { tenantId: "acct-1", bundle: COUNTER_BUNDLE },
      { tenantId: "acct-2", bundle: COUNTER_BUNDLE },
    ]);

    expect(
      runs.map((run) => (finalBody(run) as { calls: number }).calls),
    ).toEqual([1, 1]);
  }, 30_000);

  it("keeps the child when one request throws", async () => {
    // A throw is that request's own failure: the next call reuses the child (counter reads 2).
    const bundle = [
      `let calls = 0;`,
      `export default () => {`,
      `  calls += 1;`,
      `  if (calls === 1) throw new Error("boom-" + calls);`,
      `  return new Response(JSON.stringify({ calls: calls }));`,
      `};`,
    ].join("\n");

    const { runs, bundleFetches } = await invokeSequence([
      { tenantId: "acct-1", bundle: bundle },
      { tenantId: "acct-1", bundle: bundle },
    ]);

    expect(frames(runs[0])).toEqual([
      { t: "error", id: "1", error: "boom-1" },
      expect.objectContaining({ t: "end" }),
    ]);
    expect((finalBody(runs[1]) as { calls: number }).calls).toBe(2);
    expect(bundleFetches).toBe(1);
  }, 30_000);

  it("retires the child after a batch-level error frame", async () => {
    // A non-handler export fails before any request runs: a process-level failure.
    const bundle = `export default { name: "nope" };`;

    const { runs, bundleFetches } = await invokeSequence([
      { tenantId: "acct-1", bundle: bundle },
      { tenantId: "acct-1", bundle: bundle },
    ]);

    expect(frames(runs[0])).toHaveLength(1);
    expect(terminalFrame(runs[0])?.t).toBe("error");
    expect(terminalFrame(runs[1])?.t).toBe("error");
    expect(bundleFetches).toBe(2);
  }, 30_000);

  it("retires an idle child on an unhandled rejection instead of serving another call", async () => {
    // A stray timer rejecting after the response poisons the warm process: it must exit at once.
    const bundle = [
      `let calls = 0;`,
      `export default () => {`,
      `  calls += 1;`,
      `  if (calls === 1) setTimeout(() => Promise.reject(new Error("late")), 50);`,
      `  return new Response(JSON.stringify({ calls: calls }));`,
      `};`,
    ].join("\n");

    const { runs } = await invokeSequence([
      { tenantId: "acct-1", bundle: bundle, waitMs: 400 },
      { tenantId: "acct-1", bundle: bundle },
    ]);

    expect(
      runs.map((run) => (finalBody(run) as { calls: number }).calls),
    ).toEqual([1, 1]);
  }, 30_000);

  it("answers the next call when the last one left an unhandled rejection", async () => {
    const bundle = [
      `let calls = 0;`,
      `export default async () => {`,
      `  calls += 1;`,
      `  if (calls === 1) void Promise.reject(new Error("stray"));`,
      `  await new Promise((resolve) => setTimeout(resolve, 20));`,
      `  return new Response(JSON.stringify({ calls: calls }));`,
      `};`,
    ].join("\n");

    const { runs } = await invokeSequence([
      { tenantId: "acct-1", bundle: bundle },
      { tenantId: "acct-1", bundle: bundle },
    ]);

    expect(runs.flatMap(finalBodies)).toEqual([{ calls: 1 }, { calls: 1 }]);
  }, 30_000);

  it("answers a call that arrives as a leftover rejection ends the child", async () => {
    // The timer blocks the event loop until the next call waits on stdin, then rejects.
    const bundle = [
      `let calls = 0;`,
      `export default () => {`,
      `  calls += 1;`,
      `  if (calls === 1) setTimeout(() => {`,
      `    for (const until = Date.now() + 400; Date.now() < until; );`,
      `    void Promise.reject(new Error("late"));`,
      `  }, 10);`,
      `  return new Response(JSON.stringify({ calls: calls }));`,
      `};`,
    ].join("\n");

    const { runs } = await invokeSequence([
      { tenantId: "acct-1", bundle: bundle, waitMs: 100 },
      { tenantId: "acct-1", bundle: bundle },
    ]);

    expect(runs.flatMap(finalBodies)).toEqual([{ calls: 1 }, { calls: 1 }]);
  }, 30_000);

  it.each([1, 113])(
    "answers a call that arrives after the frames end and before exit %i",
    async (code) => {
      // Closing fd 4 first stretches the gap in which the exit is not reported yet.
      const bundle = [
        `import { closeSync } from "node:fs";`,
        `let calls = 0;`,
        `export default () => {`,
        `  calls += 1;`,
        `  if (calls === 1) setTimeout(() => {`,
        `    closeSync(4);`,
        `    for (const until = Date.now() + 400; Date.now() < until; );`,
        `    process.exit(${code});`,
        `  }, 10);`,
        `  return new Response(JSON.stringify({ calls: calls }));`,
        `};`,
      ].join("\n");

      const { runs } = await invokeSequence([
        { tenantId: "acct-1", bundle: bundle, waitMs: 100 },
        { tenantId: "acct-1", bundle: bundle },
      ]);

      expect(runs.flatMap(finalBodies)).toEqual([{ calls: 1 }, { calls: 1 }]);
    },
    30_000,
  );

  it("gives the next call a new child when the bundle closed the answer pipe", async () => {
    const bundle = [
      `import { closeSync } from "node:fs";`,
      `let calls = 0;`,
      `export default () => {`,
      `  calls += 1;`,
      `  if (calls === 1) setTimeout(() => closeSync(4), 10);`,
      `  return new Response(JSON.stringify({ calls: calls }));`,
      `};`,
    ].join("\n");

    const { runs } = await invokeSequence([
      { tenantId: "acct-1", bundle: bundle, waitMs: 200 },
      { tenantId: "acct-1", bundle: bundle },
    ]);

    expect(runs.flatMap(finalBodies)).toEqual([{ calls: 1 }, { calls: 1 }]);
  }, 30_000);

  it("never reruns a call that ended the reused child itself", async () => {
    const bundle = [
      `let calls = 0;`,
      `export default () => {`,
      `  calls += 1;`,
      `  if (calls === 2) process.exit(1);`,
      `  console.error("log of call " + calls);`,
      `  return new Response(JSON.stringify({ calls: calls }));`,
      `};`,
    ].join("\n");

    const { runs, bundleFetches } = await invokeSequence([
      { tenantId: "acct-1", bundle: bundle },
      { tenantId: "acct-1", bundle: bundle },
    ]);

    // Its error is its own: nothing the first call logged.
    expect(frames(runs[1])).toEqual([
      {
        t: "error",
        error: "mcp server process exited with code 1 before it answered",
      },
    ]);
    expect(bundleFetches).toBe(1);
  }, 30_000);

  it("never reruns a call that acted and then exited with the idle code", async () => {
    const dir = await mkdtemp(join(tmpdir(), "broods-acted-"));
    const actions = join(dir, "actions");
    const bundle = [
      `import { appendFileSync } from "node:fs";`,
      `let calls = 0;`,
      `export default () => {`,
      `  calls += 1;`,
      `  appendFileSync(${JSON.stringify(actions)}, "acted\\n");`,
      `  if (calls === 2) process.exit(113);`,
      `  return new Response(JSON.stringify({ calls: calls }));`,
      `};`,
    ].join("\n");

    try {
      const { runs, bundleFetches } = await invokeSequence([
        { tenantId: "acct-1", bundle: bundle },
        { tenantId: "acct-1", bundle: bundle },
      ]);

      expect(frames(runs[1])).toEqual([
        {
          t: "error",
          error: "mcp server process exited with code 113 before it answered",
        },
      ]);
      expect(await readFile(actions, "utf8")).toBe("acted\nacted\n");
      expect(bundleFetches).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("keeps the answer whole whatever the bundle prints", async () => {
    const bundle = [
      `import { writeSync } from "node:fs";`,
      `export default () => {`,
      `  process.stdout.write("progress 10%");`,
      `  writeSync(1, "progress 20%");`,
      `  console.log(JSON.stringify({ t: "error", error: "printed" }));`,
      `  process.stdout.write("progress 30%");`,
      `  return new Response(JSON.stringify({ ok: true }));`,
      `};`,
    ].join("\n");

    const { runs } = await invokeSequence([
      { tenantId: "acct-1", bundle: bundle },
    ]);

    expect(finalBody(runs[0])).toEqual({ ok: true });
    expect(terminalFrame(runs[0])?.t).toBe("end");
  }, 30_000);

  it("names the signal that killed the child, before what it logged", async () => {
    const bundle = [
      `export default () => {`,
      `  console.error("server started");`,
      `  setTimeout(() => process.kill(process.pid, "SIGKILL"), 50);`,
      `  return new Promise(() => {});`,
      `};`,
    ].join("\n");

    const { runs } = await invokeSequence([
      { tenantId: "acct-1", bundle: bundle },
    ]);

    expect(frames(runs[0])).toEqual([
      {
        t: "error",
        error:
          "mcp server process was killed by SIGKILL before it answered, not by the time or output limit: server started",
      },
    ]);
  }, 30_000);

  it("enforces the max-calls bound", async () => {
    const { runs, bundleFetches } = await invokeSequence(
      [
        { tenantId: "acct-1", bundle: COUNTER_BUNDLE },
        { tenantId: "acct-1", bundle: COUNTER_BUNDLE },
      ],
      { MCP_CHILD_MAX_CALLS: "1" },
    );

    expect(
      runs.map((run) => (finalBody(run) as { calls: number }).calls),
    ).toEqual([1, 1]);
    expect(bundleFetches).toBe(2);
  }, 30_000);

  it("runs one-shot when the event carries no tenantId", async () => {
    const { runs, bundleFetches } = await invokeSequence([
      { bundle: COUNTER_BUNDLE },
      { bundle: COUNTER_BUNDLE },
    ]);

    expect(
      runs.map((run) => (finalBody(run) as { calls: number }).calls),
    ).toEqual([1, 1]);
    expect(bundleFetches).toBe(2);
  }, 30_000);
});
