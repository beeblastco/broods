import { afterEach, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const runnerPath = process.env.BROODS_TEST_ISOLATE_RUNNER_PATH;
// skip: without BROODS_TEST_ISOLATE_RUNNER_PATH, a runner.mjs beside node_modules/isolated-vm
const realRunnerIt = runnerPath ? it : it.skip;

describe("isolate runner", () => {
  realRunnerIt(
    "runs a trivial bundle and returns the final result",
    async () => {
      const result = await runRealRunner(
        "export default { name: 'echo', execute(input, options) { return { echo: input }; } };",
        {
          toolName: "echo",
          input: { message: "hi" },
        },
      );

      expect(result.frames).toEqual([
        { t: "final", result: { echo: { message: "hi" } } },
      ]);
    },
  );

  realRunnerIt(
    "streams async-generator chunks and repeats the last chunk as final",
    async () => {
      const result = await runRealRunner(
        "export default { name: 'streamer', async *execute() { yield { step: 1 }; yield { step: 2 }; } };",
        {
          toolName: "streamer",
        },
      );

      expect(result.frames).toEqual([
        { t: "chunk", output: { step: 1 } },
        { t: "chunk", output: { step: 2 } },
        { t: "final", result: { step: 2 } },
      ]);
    },
  );

  realRunnerIt("passes the full AI SDK execution options through", async () => {
    const result = await runRealRunner(
      `export default { name: 'opts', execute(input, options) {
         return {
           callId: options.toolCallId,
           roles: options.messages.map((m) => m.role),
           ctxKeys: Object.keys(options.context).sort(),
           experimental: options.experimental_context,
         };
       } };`,
      {
        toolName: "opts",
        toolCallId: "call_123",
        messages: [
          { role: "user", content: "first" },
          { role: "assistant", content: "second" },
        ],
        experimentalContext: { tenant: "acct_1" },
      },
    );

    expect(result.frames).toEqual([
      {
        t: "final",
        result: {
          callId: "call_123",
          roles: ["user", "assistant"],
          ctxKeys: ["config", "fetch", "state"],
          experimental: { tenant: "acct_1" },
        },
      },
    ]);
  });

  realRunnerIt("surfaces thrown tool errors", async () => {
    const result = await runRealRunner(
      "export default { name: 'boom', execute() { throw new Error('boom'); } };",
      {
        toolName: "boom",
      },
    );

    expect(result.frames).toEqual([{ t: "error", error: "boom" }]);
    expect(result.exitCode).toBe(1);
  });

  realRunnerIt("rejects sha256 mismatches", async () => {
    const result = await runRealRunner(
      "export default { name: 'bad', execute() { return 1; } };",
      {
        toolName: "bad",
        expectedSha256: "b".repeat(64),
      },
    );

    expect(result.frames).toEqual([
      {
        t: "error",
        error: "custom tool bundle hash mismatch inside isolate runner",
      },
    ]);
    expect(result.exitCode).toBe(1);
  });

  realRunnerIt("enforces timeout", async () => {
    const result = await runRealRunner(
      "export default { name: 'slow', execute() { while (true) {} } };",
      {
        toolName: "slow",
        env: { ISOLATE_RUNNER_TIMEOUT_SECONDS: "1" },
      },
    );

    expect(result.frames.at(-1)).toEqual({
      t: "error",
      error: "custom tool isolate execution timed out",
    });
    expect(result.exitCode).toBe(1);
  });

  realRunnerIt("provides the web globals a bare V8 isolate lacks", async () => {
    // zod-shaped bundles reach for TextDecoder and URL at import time.
    const result = await runRealRunner(
      `export default { name: "web_globals", execute() {
          const url = new URL("/a?x=1#f", "https://Example.com:8443");
          url.searchParams.set("y", "a b");
          const decoder = new TextDecoder();
          const bytes = new TextEncoder().encode("héllo 🌍");
          return {
            href: url.href,
            origin: url.origin,
            invalid: (() => { try { new URL("nope"); return "no-throw"; } catch (error) { return error.name; } })(),
            roundTrip: decoder.decode(bytes),
            // Split mid-codepoint: a streaming decoder must hold the tail back.
            streamed: decoder.decode(bytes.slice(0, 3), { stream: true }) + decoder.decode(bytes.slice(3)),
            base64: atob(btoa("abc")),
            uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(crypto.randomUUID()),
            random: crypto.getRandomValues(new Uint8Array(8)).length,
          };
        } };`,
      { toolName: "web_globals", input: {} },
    );

    expect(result.frames).toEqual([
      {
        t: "final",
        result: {
          href: "https://example.com:8443/a?x=1&y=a+b#f",
          origin: "https://example.com:8443",
          invalid: "TypeError",
          roundTrip: "héllo 🌍",
          streamed: "héllo 🌍",
          base64: "abc",
          uuid: true,
          random: 8,
        },
      },
    ]);
  });

  realRunnerIt(
    "reports a truncated encodeInto and refuses an oversized random buffer",
    async () => {
      // Silent-corruption cases: encodeInto overclaiming `read`, getRandomValues past the quota.
      const result = await runRealRunner(
        `export default { name: "edges", execute() {
          const encoder = new TextEncoder();
          const small = new Uint8Array(4);
          const partial = encoder.encodeInto("ab🌍cd", small);
          const exact = encoder.encodeInto("ab", new Uint8Array(8));
          let quota = "no-throw";
          try { crypto.getRandomValues(new Uint8Array(65537)); } catch (error) { quota = error.name; }
          let floats = "no-throw";
          try { crypto.getRandomValues(new Float64Array(4)); } catch (error) { floats = error.name; }
          return { partial: partial, exact: exact, quota: quota, floats: floats };
        } };`,
        { toolName: "edges", input: {} },
      );

      expect(result.frames).toEqual([
        {
          t: "final",
          result: {
            // "ab" fits; the 4-byte emoji does not, so read stops at 2 units.
            partial: { read: 2, written: 2 },
            exact: { read: 2, written: 2 },
            quota: "QuotaExceededError",
            // The spec rejects float views: raw bytes there are not uniform values.
            floats: "TypeMismatchError",
          },
        },
      ]);
    },
  );

  realRunnerIt(
    "provides timers, console, and a global fetch to the bundle",
    async () => {
      const result = await runRealRunner(
        `export default { name: "runtime_surface", async *execute(input, options) {
        console.log("hello from the isolate");
        const started = Date.now();
        await new Promise((resolve) => setTimeout(resolve, 20));
        yield { waitedMs: Date.now() - started >= 10 };
        const cancelled = setTimeout(() => { throw new Error("should not fire"); }, 5);
        clearTimeout(cancelled);
        await new Promise((resolve) => setTimeout(resolve, 15));
        yield {
          waited: true,
          hasFetch: typeof fetch === "function",
          fetchIsCtxFetch: fetch === options.context.fetch,
          hasMicrotask: typeof queueMicrotask === "function",
        };
      } };`,
        { toolName: "runtime_surface", input: {} },
      );

      expect(result.frames).toEqual([
        { t: "log", level: "log", message: "hello from the isolate" },
        { t: "chunk", output: { waitedMs: true } },
        {
          t: "chunk",
          output: {
            waited: true,
            hasFetch: true,
            fetchIsCtxFetch: true,
            hasMicrotask: true,
          },
        },
        {
          t: "final",
          result: {
            waited: true,
            hasFetch: true,
            fetchIsCtxFetch: true,
            hasMicrotask: true,
          },
        },
      ]);
      // The pooled worker discards stderr, so console must ride the frame protocol only.
      expect(result.stderr).not.toContain("hello from the isolate");
    },
  );

  realRunnerIt("supports setInterval with clearInterval", async () => {
    const result = await runRealRunner(
      `export default { name: "interval_tool", async execute() {
        let ticks = 0;
        await new Promise((resolve) => {
          const id = setInterval(() => {
            ticks += 1;
            if (ticks >= 3) { clearInterval(id); resolve(); }
          }, 5);
        });
        return { ticks };
      } };`,
      { toolName: "interval_tool", input: {} },
    );

    expect(result.frames).toEqual([{ t: "final", result: { ticks: 3 } }]);
  });

  realRunnerIt(
    "trips the in-isolate abortSignal when the host sends SIGUSR2",
    async () => {
      const result = await runRealRunner(
        `export default { name: "abortable", async execute(input, options) {
          return await new Promise((resolve) => {
            options.abortSignal.addEventListener("abort", () => resolve({ aborted: true }));
          });
        } };`,
        { toolName: "abortable", input: {}, abortAfterMs: 300 },
      );

      expect(result.frames.at(-1)).toEqual({
        t: "final",
        result: { aborted: true },
      });
    },
  );
});

describe("isolate pooled worker (--pool)", () => {
  realRunnerIt(
    "emits ready, streams chunks, meters, and returns final",
    async () => {
      const { byCall, ready } = await runPoolRunner([
        {
          callId: "1",
          tenantId: "acct_a",
          toolName: "streamer",
          source:
            "export default { name: 'streamer', async *execute() { yield { step: 1 }; yield { step: 2 }; } };",
        },
      ]);

      expect(ready).toEqual({ t: "ready" });
      const frames = byCall.get("1")!;
      expect(frames.filter((f) => f.t === "chunk")).toEqual([
        { t: "chunk", callId: "1", output: { step: 1 } },
        { t: "chunk", callId: "1", output: { step: 2 } },
      ]);
      expect(frames.find((f) => f.t === "final")).toEqual({
        t: "final",
        callId: "1",
        result: { step: 2 },
      });
      const meter = frames.find((f) => f.t === "meter");
      expect(meter?.tenantId).toBe("acct_a");
      expect(typeof meter?.cpuMs).toBe("number");
    },
  );

  realRunnerIt(
    "gives each call a fresh context on a reused tenant isolate (no state leak)",
    async () => {
      const source =
        "export default { name: 'counter', execute() { globalThis.__n = (globalThis.__n || 0) + 1; return { n: globalThis.__n }; } };";
      const { byCall } = await runPoolRunner([
        {
          callId: "1",
          tenantId: "acct_a",
          toolName: "counter",
          source: source,
        },
        {
          callId: "2",
          tenantId: "acct_a",
          toolName: "counter",
          source: source,
        },
      ]);

      // Same tenant reuses the isolate, but its fresh context must not see the first call's write.
      expect(byCall.get("1")!.find((f) => f.t === "final")).toEqual({
        t: "final",
        callId: "1",
        result: { n: 1 },
      });
      expect(byCall.get("2")!.find((f) => f.t === "final")).toEqual({
        t: "final",
        callId: "2",
        result: { n: 1 },
      });
    },
  );

  realRunnerIt("does not leak globals across tenants", async () => {
    const writer =
      "export default { name: 'w', execute() { globalThis.__secret = 'A'; return { wrote: true }; } };";
    const reader =
      "export default { name: 'r', execute() { return { secret: globalThis.__secret ?? null }; } };";
    const { byCall } = await runPoolRunner([
      { callId: "1", tenantId: "acct_a", toolName: "w", source: writer },
      { callId: "2", tenantId: "acct_b", toolName: "r", source: reader },
    ]);

    expect(byCall.get("2")!.find((f) => f.t === "final")).toEqual({
      t: "final",
      callId: "2",
      result: { secret: null },
    });
  });

  realRunnerIt(
    "surfaces thrown errors and poisoned-isolate recovery on the next call",
    async () => {
      const { byCall } = await runPoolRunner([
        {
          callId: "1",
          tenantId: "acct_a",
          toolName: "boom",
          source:
            "export default { name: 'boom', execute() { throw new Error('boom'); } };",
        },
        {
          callId: "2",
          tenantId: "acct_a",
          toolName: "ok",
          source:
            "export default { name: 'ok', execute() { return { ok: true }; } };",
        },
      ]);

      expect(byCall.get("1")!.find((f) => f.t === "error")).toEqual({
        t: "error",
        callId: "1",
        error: "boom",
      });
      // The tripped isolate is disposed + evicted; the next same-tenant call still works.
      expect(byCall.get("2")!.find((f) => f.t === "final")).toEqual({
        t: "final",
        callId: "2",
        result: { ok: true },
      });
    },
  );
});

// Stub runner, no isolated-vm: this runs on every CI run.
describe("streamIsolatePayload cross-process abort", () => {
  const created: string[] = [];
  // Restored after each test so a later file never inherits a stub runner or a shrunken pool.
  const savedEnv = [
    "ISOLATE_RUNNER_PATH",
    "ISOLATE_POOL",
    "ISOLATE_WORKER_POOL_SIZE",
    "ISOLATE_RUNNER_TIMEOUT_SECONDS",
    "ISOLATE_WORKER_READY_TIMEOUT_MS",
  ].map((key): [string, string | undefined] => [key, process.env[key]]);

  afterEach(async () => {
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    // The pool outlives this file: never hand its stub-runner workers to the next one.
    const { shutdownIsolatePool } =
      await import("../src/harness/isolate/executor.ts");
    shutdownIsolatePool();
    for (const dir of created.splice(0))
      await rm(dir, { recursive: true, force: true });
  });

  it("forwards the AI SDK abortSignal to the runner as SIGUSR2", async () => {
    const dir = await mkdtemp(join(tmpdir(), "broods-runner-stub-"));
    created.push(dir);
    const stubPath = join(dir, "stub-runner.mjs");
    const readyPath = join(dir, "ready");
    await writeFile(
      stubPath,
      [
        `import { writeFileSync } from "node:fs";`,
        "process.stdin.resume();",
        "process.stdin.on('data', () => {});",
        "process.on('SIGUSR2', () => {",
        "  process.stdout.write(JSON.stringify({ t: 'final', result: { aborted: true } }) + '\\n');",
        "  process.exit(0);",
        "});",
        `writeFileSync(${JSON.stringify(readyPath)}, "ready");`,
        "setTimeout(() => process.exit(3), 5000);",
      ].join("\n"),
      "utf8",
    );
    process.env.ISOLATE_POOL = "0"; // exercise the one-shot fallback path
    process.env.ISOLATE_RUNNER_PATH = stubPath;

    const { streamIsolatePayload } =
      await import("../src/harness/isolate/executor.ts");
    const controller = new AbortController();
    const aborted = abortWhenReady(readyPath, controller);

    const outputs: unknown[] = [];
    for await (const output of streamIsolatePayload(
      "acct_test",
      {
        bundleSourceB64: Buffer.from("export default {};").toString("base64"),
        expectedSha256: sha256("export default {};"),
        toolName: "stub",
        input: {},
        config: {},
      },
      { abortSignal: controller.signal },
    )) {
      outputs.push(output);
    }
    await aborted;

    expect(outputs).toEqual([{ aborted: true }]);
  });

  it("fails only the call when the runner dies before it reads the request", async () => {
    const dir = await mkdtemp(join(tmpdir(), "broods-runner-stub-"));
    created.push(dir);
    const stubPath = join(dir, "stub-runner.mjs");
    await writeFile(stubPath, "setTimeout(() => {}, 5000);", "utf8");
    process.env.ISOLATE_POOL = "0";
    process.env.ISOLATE_RUNNER_PATH = stubPath;
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown): void => void uncaught.push(error);
    process.on("uncaughtException", onUncaught);

    const { streamIsolatePayload } =
      await import("../src/harness/isolate/executor.ts");
    const bundle = "x".repeat(1024 * 1024);
    try {
      await expect(
        streamIsolatePayload(
          "acct_test",
          {
            bundleSourceB64: Buffer.from(bundle).toString("base64"),
            expectedSha256: sha256(bundle),
            toolName: "stub",
            input: {},
            config: {},
          },
          { abortSignal: AbortSignal.abort() },
        ).next(),
      ).rejects.toThrow("isolate runner did not return a result");
    } finally {
      process.off("uncaughtException", onUncaught);
    }

    expect(uncaught).toEqual([]);
  });

  it("forwards the abortSignal on the pooled path too", async () => {
    const dir = await mkdtemp(join(tmpdir(), "broods-pool-stub-"));
    created.push(dir);
    const stubPath = join(dir, "stub-pool-runner.mjs");
    const readyPath = join(dir, "ready");
    await writeFile(
      stubPath,
      [
        `import { writeFileSync } from "node:fs";`,
        "process.stdout.write(JSON.stringify({ t: 'ready' }) + '\\n');",
        "let callId;",
        "process.stdin.setEncoding('utf8');",
        "process.stdin.on('data', (chunk) => {",
        "  for (const line of chunk.split('\\n')) {",
        "    if (!line.trim()) continue;",
        "    try { callId = JSON.parse(line).callId; } catch {}",
        "  }",
        "});",
        "process.on('SIGUSR2', () => {",
        "  process.stdout.write(JSON.stringify({ t: 'final', callId, result: { aborted: true } }) + '\\n');",
        "  process.exit(0);",
        "});",
        `writeFileSync(${JSON.stringify(readyPath)}, "ready");`,
        "setTimeout(() => process.exit(3), 5000);",
      ].join("\n"),
      "utf8",
    );
    delete process.env.ISOLATE_POOL;
    process.env.ISOLATE_RUNNER_PATH = stubPath;

    const { shutdownIsolatePool, streamIsolatePayload } =
      await import("../src/harness/isolate/executor.ts");
    // ISOLATE_RUNNER_PATH is read only at spawn and acquireWorker takes any idle worker, so drop
    // any real-runner worker an earlier test left before this stub call.
    shutdownIsolatePool();
    const controller = new AbortController();
    const aborted = abortWhenReady(readyPath, controller);

    const outputs: unknown[] = [];
    try {
      for await (const output of streamIsolatePayload(
        "acct_pooled",
        {
          bundleSourceB64: Buffer.from("export default {};").toString("base64"),
          expectedSha256: sha256("export default {};"),
          toolName: "stub",
          input: {},
          config: {},
        },
        { abortSignal: controller.signal },
      )) {
        outputs.push(output);
      }
    } finally {
      shutdownIsolatePool();
    }
    await aborted;

    expect(outputs).toEqual([{ aborted: true }]);
  });

  it("hands the runner PATH and the ISOLATE_* keys, never core's other variables", async () => {
    const dir = await mkdtemp(join(tmpdir(), "broods-runner-env-"));
    created.push(dir);
    const stubPath = join(dir, "stub-runner.mjs");
    await writeFile(
      stubPath,
      "process.stdout.write(JSON.stringify({ t: 'final', result: Object.keys(process.env) }) + '\\n');",
      "utf8",
    );
    process.env.ISOLATE_POOL = "0";
    process.env.ISOLATE_RUNNER_PATH = stubPath;
    process.env.BROODS_TEST_CORE_SECRET = "leak";

    const { streamIsolatePayload } =
      await import("../src/harness/isolate/executor.ts");
    const outputs: unknown[] = [];
    try {
      for await (const output of streamIsolatePayload("acct_env", {
        bundleSourceB64: Buffer.from("export default {};").toString("base64"),
        expectedSha256: sha256("export default {};"),
        toolName: "stub",
        input: {},
        config: {},
      })) {
        outputs.push(output);
      }
    } finally {
      delete process.env.BROODS_TEST_CORE_SECRET;
    }

    // Not an exact list: macOS adds __CF_USER_TEXT_ENCODING to every child.
    // HOME was set before the executor loaded, the secret after it.
    expect(outputs[0]).toContain("PATH");
    expect(outputs[0]).not.toContain("HOME");
    expect(outputs[0]).not.toContain("BROODS_TEST_CORE_SECRET");
  });

  it("accepts a result over 1 MiB that stays under 1 MiB plus the request size", async () => {
    const dir = await mkdtemp(join(tmpdir(), "broods-runner-cap-"));
    created.push(dir);
    const stubPath = join(dir, "stub-runner.mjs");
    const resultLength = 1024 * 1024 + 1024;
    await writeFile(
      stubPath,
      `process.stdout.write(JSON.stringify({ t: 'final', result: 'x'.repeat(${resultLength}) }) + '\\n');`,
      "utf8",
    );
    process.env.ISOLATE_POOL = "0";
    process.env.ISOLATE_RUNNER_PATH = stubPath;

    const { streamIsolatePayload } =
      await import("../src/harness/isolate/executor.ts");
    const outputs: unknown[] = [];
    for await (const output of streamIsolatePayload("acct_cap", {
      bundleSourceB64: Buffer.from("export default {};").toString("base64"),
      expectedSha256: sha256("export default {};"),
      toolName: "stub",
      input: { text: "y".repeat(64 * 1024) },
      config: {},
    })) {
      outputs.push(output);
    }

    expect(outputs.map((output): number => String(output).length)).toEqual([
      resultLength,
    ]);
  });

  it("serves sequential calls from one worker instead of filling the pool", async () => {
    // Core's pod budgets memory for one process, not a pool of resident Node runtimes.
    const dir = await mkdtemp(join(tmpdir(), "broods-pool-count-"));
    created.push(dir);
    const marker = join(dir, "spawns.txt");
    const stubPath = join(dir, "counting-runner.mjs");
    await writeFile(
      stubPath,
      [
        `import { appendFileSync } from "node:fs";`,
        `appendFileSync(${JSON.stringify(marker)}, process.pid + "\\n");`,
        "process.stdout.write(JSON.stringify({ t: 'ready' }) + '\\n');",
        "let buffer = '';",
        "process.stdin.setEncoding('utf8');",
        "process.stdin.on('data', (chunk) => {",
        "  buffer += chunk;",
        "  let index;",
        "  while ((index = buffer.indexOf('\\n')) >= 0) {",
        "    const line = buffer.slice(0, index);",
        "    buffer = buffer.slice(index + 1);",
        "    if (!line.trim()) continue;",
        "    const request = JSON.parse(line);",
        "    process.stdout.write(JSON.stringify({ t: 'final', callId: request.callId, result: { ok: true } }) + '\\n');",
        "  }",
        "});",
      ].join("\n"),
      "utf8",
    );
    delete process.env.ISOLATE_POOL;
    process.env.ISOLATE_RUNNER_PATH = stubPath;

    const { shutdownIsolatePool, streamIsolatePayload } =
      await import("../src/harness/isolate/executor.ts");
    shutdownIsolatePool();
    try {
      for (let call = 0; call < 3; call += 1) {
        const outputs: unknown[] = [];
        for await (const output of streamIsolatePayload("acct_count", {
          bundleSourceB64: Buffer.from("export default {};").toString("base64"),
          expectedSha256: sha256("export default {};"),
          toolName: "stub",
          input: {},
          config: {},
        })) {
          outputs.push(output);
        }
        expect(outputs).toEqual([{ ok: true }]);
      }

      const spawned = (await readFile(marker, "utf8")).trim().split("\n");
      expect(spawned).toHaveLength(1);
    } finally {
      shutdownIsolatePool();
    }
  });

  it("queues past the pool cap instead of spawning past it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "broods-pool-cap-"));
    created.push(dir);
    const marker = join(dir, "spawns.txt");
    const stubPath = join(dir, "slow-runner.mjs");
    await writeFile(
      stubPath,
      [
        `import { appendFileSync } from "node:fs";`,
        `appendFileSync(${JSON.stringify(marker)}, process.pid + "\\n");`,
        "process.stdout.write(JSON.stringify({ t: 'ready' }) + '\\n');",
        "let buffer = '';",
        "process.stdin.setEncoding('utf8');",
        "process.stdin.on('data', (chunk) => {",
        "  buffer += chunk;",
        "  let index;",
        "  while ((index = buffer.indexOf('\\n')) >= 0) {",
        "    const line = buffer.slice(0, index);",
        "    buffer = buffer.slice(index + 1);",
        "    if (!line.trim()) continue;",
        "    const request = JSON.parse(line);",
        "    setTimeout(() => process.stdout.write(JSON.stringify({ t: 'final', callId: request.callId, result: { ok: true } }) + '\\n'), 120);",
        "  }",
        "});",
      ].join("\n"),
      "utf8",
    );
    delete process.env.ISOLATE_POOL;
    process.env.ISOLATE_WORKER_POOL_SIZE = "2";
    process.env.ISOLATE_RUNNER_PATH = stubPath;

    const { shutdownIsolatePool, streamIsolatePayload } =
      await import("../src/harness/isolate/executor.ts");
    shutdownIsolatePool();
    try {
      const call = async (tenant: string): Promise<unknown[]> => {
        const outputs: unknown[] = [];
        for await (const output of streamIsolatePayload(tenant, {
          bundleSourceB64: Buffer.from("export default {};").toString("base64"),
          expectedSha256: sha256("export default {};"),
          toolName: "stub",
          input: {},
          config: {},
        })) {
          outputs.push(output);
        }

        return outputs;
      };
      const results = await Promise.all(
        ["a", "b", "c", "d", "e"].map((tenant) => call(`acct_${tenant}`)),
      );

      expect(results).toEqual(Array.from({ length: 5 }, () => [{ ok: true }]));
      const spawned = (await readFile(marker, "utf8")).trim().split("\n");
      expect(spawned).toHaveLength(2);
    } finally {
      shutdownIsolatePool();
    }
  });

  it("fails calls whose runner never starts after three spawns, then recovers once it does", async () => {
    // A missing addon or broken runner exits before `ready`; the hook waiting on it must settle.
    const dir = await mkdtemp(join(tmpdir(), "broods-pool-start-"));
    created.push(dir);
    const marker = join(dir, "spawns.txt");
    const stubPath = join(dir, "broken-runner.mjs");
    await writeFile(
      stubPath,
      `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(marker)}, "x"); process.exit(1);`,
      "utf8",
    );
    delete process.env.ISOLATE_POOL;
    process.env.ISOLATE_WORKER_POOL_SIZE = "1";
    process.env.ISOLATE_RUNNER_PATH = stubPath;

    const { shutdownIsolatePool, streamIsolatePayload } =
      await import("../src/harness/isolate/executor.ts");
    shutdownIsolatePool();
    const call = async (): Promise<unknown[]> => {
      const outputs: unknown[] = [];
      for await (const output of streamIsolatePayload("acct_start", {
        bundleSourceB64: Buffer.from("export default {};").toString("base64"),
        expectedSha256: sha256("export default {};"),
        toolName: "stub",
        input: {},
        config: {},
      })) {
        outputs.push(output);
      }

      return outputs;
    };
    try {
      // Queued behind the first on a one-worker pool: must not be left waiting on the failed slot.
      const failures = await Promise.all(
        [call(), call()].map((pending) =>
          pending.then(String, (error: Error) => error.message),
        ),
      );

      expect(failures).toEqual([
        "isolate worker failed to start: isolate worker exited (1)",
        "isolate worker failed to start: isolate worker exited (1)",
      ]);
      expect(await readFile(marker, "utf8")).toBe("x".repeat(6));

      await writeFile(
        stubPath,
        [
          "process.stdout.write(JSON.stringify({ t: 'ready' }) + '\\n');",
          "process.stdin.setEncoding('utf8');",
          "process.stdin.on('data', (line) => process.stdout.write(JSON.stringify({ t: 'final', callId: JSON.parse(line).callId, result: { ok: true } }) + '\\n'));",
        ].join("\n"),
        "utf8",
      );
      expect(await call()).toEqual([{ ok: true }]);
    } finally {
      shutdownIsolatePool();
    }
  }, 10_000);

  it.each([
    [
      "a crash names the worker's stderr",
      "process.stderr.write('fatal: heap out of memory\\n'); process.exit(134);",
      "isolate worker exited (134): fatal: heap out of memory",
    ],
    ["a hang reports a timeout", "", "isolate execution timed out"],
  ])(
    "pooled: %s",
    async (_case, onCall, expected) => {
      const dir = await mkdtemp(join(tmpdir(), "broods-pool-fail-"));
      created.push(dir);
      const stubPath = join(dir, "failing-runner.mjs");
      await writeFile(
        stubPath,
        [
          "process.stdout.write(JSON.stringify({ t: 'ready' }) + '\\n');",
          `process.stdin.on("data", () => { ${onCall} });`,
          "setInterval(() => {}, 1000);",
        ].join("\n"),
        "utf8",
      );
      delete process.env.ISOLATE_POOL;
      process.env.ISOLATE_RUNNER_PATH = stubPath;
      process.env.ISOLATE_RUNNER_TIMEOUT_SECONDS = "1";

      const { shutdownIsolatePool, streamIsolatePayload } =
        await import("../src/harness/isolate/executor.ts");
      shutdownIsolatePool();
      try {
        const failure = await (async (): Promise<string> => {
          for await (const output of streamIsolatePayload("acct_fail", {
            bundleSourceB64:
              Buffer.from("export default {};").toString("base64"),
            expectedSha256: sha256("export default {};"),
            toolName: "stub",
            input: {},
            config: {},
          })) {
            return String(output);
          }

          return "no output";
        })().catch((error: Error) => error.message);

        expect(failure).toBe(expected);
      } finally {
        shutdownIsolatePool();
      }
    },
    10_000,
  );

  it("gives up on a runner that never says ready after its start deadline, not the run timeout", async () => {
    const dir = await mkdtemp(join(tmpdir(), "broods-pool-hang-"));
    created.push(dir);
    const marker = join(dir, "spawns.txt");
    const stubPath = join(dir, "silent-runner.mjs");
    await writeFile(
      stubPath,
      `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(marker)}, "x"); setInterval(() => {}, 1000);`,
      "utf8",
    );
    delete process.env.ISOLATE_POOL;
    process.env.ISOLATE_RUNNER_PATH = stubPath;
    process.env.ISOLATE_RUNNER_TIMEOUT_SECONDS = "60";
    process.env.ISOLATE_WORKER_READY_TIMEOUT_MS = "1000";

    const { shutdownIsolatePool, streamIsolatePayload } =
      await import("../src/harness/isolate/executor.ts");
    shutdownIsolatePool();
    try {
      const started = performance.now();
      const failure = await (async (): Promise<string> => {
        for await (const output of streamIsolatePayload("acct_hang", {
          bundleSourceB64: Buffer.from("export default {};").toString("base64"),
          expectedSha256: sha256("export default {};"),
          toolName: "stub",
          input: {},
          config: {},
        })) {
          return String(output);
        }

        return "no output";
      })().catch((error: Error) => error.message);

      expect(failure).toBe(
        "isolate worker failed to start: isolate worker did not become ready",
      );
      expect(await readFile(marker, "utf8")).toBe("xxx");
      // Three 1 s start deadlines plus 300 ms backoff is about 3.3 s, far under a 60 s run timeout.
      expect(performance.now() - started).toBeLessThan(10_000);
    } finally {
      shutdownIsolatePool();
    }
  }, 15_000);
});

// Abort only once the stub is ready: before its SIGUSR2 handler, the signal kills it unanswered.
async function abortWhenReady(
  readyPath: string,
  controller: AbortController,
): Promise<void> {
  const deadline = Date.now() + 4_000;
  while (!existsSync(readyPath) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  controller.abort();
}

async function runPoolRunner(
  requests: Array<{
    callId: string;
    tenantId: string;
    toolName: string;
    source: string;
    input?: unknown;
  }>,
  env?: Record<string, string>,
): Promise<{
  byCall: Map<string, Array<{ t: string; [key: string]: unknown }>>;
  ready: unknown;
  stderr: string;
}> {
  const child = spawn("node", [runnerPath!, "--pool"], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
  const frames: Array<{ t: string; [key: string]: unknown }> = [];
  let wake: (() => void) | null = null;
  let buffer = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      try {
        frames.push(JSON.parse(line));
      } catch {
        continue; // ignore any non-protocol stdout noise instead of crashing the run
      }
      wake?.();
      wake = null;
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });

  const next = async (): Promise<{ t: string; [key: string]: unknown }> => {
    while (!frames.length)
      await new Promise<void>((resolve) => (wake = resolve));

    return frames.shift()!;
  };

  try {
    const ready = await next();
    const byCall = new Map<
      string,
      Array<{ t: string; [key: string]: unknown }>
    >();
    for (const request of requests) {
      child.stdin.write(
        JSON.stringify({
          t: "run",
          callId: request.callId,
          tenantId: request.tenantId,
          payload: {
            bundleSourceB64: Buffer.from(request.source).toString("base64"),
            expectedSha256: sha256(request.source),
            toolName: request.toolName,
            input: request.input ?? {},
            config: {},
          },
        }) + "\n",
      );
      const collected: Array<{ t: string; [key: string]: unknown }> = [];
      for (;;) {
        const frame = await next();
        collected.push(frame);
        if (frame.t === "final" || frame.t === "error" || frame.t === "end")
          break;
      }
      byCall.set(request.callId, collected);
    }

    return { byCall: byCall, ready: ready, stderr: stderr };
  } finally {
    child.kill();
  }
}

async function runRealRunner(
  source: string,
  options: {
    toolName: string;
    input?: unknown;
    expectedSha256?: string;
    env?: Record<string, string>;
    config?: Record<string, unknown>;
    toolCallId?: string;
    messages?: unknown[];
    experimentalContext?: unknown;
    abortAfterMs?: number;
  },
): Promise<{ frames: unknown[]; exitCode: number | null; stderr: string }> {
  const expectedSha256 = options.expectedSha256 ?? sha256(source);
  const child = spawn("node", [runnerPath!], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      ...options.env,
    },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdin.end(
    JSON.stringify({
      bundleSourceB64: Buffer.from(source).toString("base64"),
      expectedSha256: expectedSha256,
      toolName: options.toolName,
      input: options.input ?? {},
      config: options.config ?? {},
      ...(options.toolCallId !== undefined
        ? { toolCallId: options.toolCallId }
        : {}),
      ...(options.messages !== undefined ? { messages: options.messages } : {}),
      ...(options.experimentalContext !== undefined
        ? { experimentalContext: options.experimentalContext }
        : {}),
    }) + "\n",
  );
  if (options.abortAfterMs !== undefined) {
    setTimeout(() => {
      try {
        child.kill("SIGUSR2");
      } catch {}
    }, options.abortAfterMs);
  }
  const exitCode = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => resolve(code));
  });

  return {
    frames: stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
    exitCode: exitCode,
    stderr: stderr,
  };
}

function sha256(value: string): string {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}
