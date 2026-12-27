import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const handlerPath = fileURLToPath(
  new URL("../../lambda/handler.mjs", import.meta.url),
);

// The handler reaps every same-UID process when LAMBDA_TASK_ROOT is set. Only a driver in its
// own PID namespace gets it; an exported one must not arm the reaper against the host.
const { LAMBDA_TASK_ROOT: _taskRoot, ...hostEnv } = process.env;
const LAMBDA_ENV = { LAMBDA_TASK_ROOT: dirname(handlerPath) };

const pidNamespace = ((): string[] | null => {
  for (const prefix of [
    ["unshare", "--user", "--map-root-user", "--pid", "--fork", "--mount-proc"],
    ["unshare", "--pid", "--fork", "--mount-proc"],
  ]) {
    try {
      if (Bun.spawnSync([...prefix, "true"]).exitCode === 0) return prefix;
    } catch {
      continue;
    }
  }

  return null;
})();

// The armed reaper reads /proc: a host that has one needs the namespace fence. CI has it.
const reaperUnfenced = pidNamespace === null && existsSync("/proc");
const fencedDriver = pidNamespace && {
  command: (driver: string): string[] => [...pidNamespace, "node", driver],
};

interface HostedResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

// cpuUsec varies run to run, so it is dropped to keep frame bodies exactly assertable.
function parseFrames(
  stdout: string | undefined,
): Array<Record<string, unknown> & { t: string }> {
  return (stdout ?? "")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const { cpuUsec: _cpuUsec, ...frame } = JSON.parse(line) as {
        t: string;
        cpuUsec?: number;
      };

      return frame;
    });
}

function finalBody(stdout: string | undefined): unknown {
  const frames = parseFrames(stdout) as Array<{
    t: string;
    result?: HostedResponse;
  }>;
  expect(frames.at(-1)?.t).toBe("end");
  const finals = frames.filter((frame) => frame.t === "final");
  expect(finals).toHaveLength(1);

  return JSON.parse(finals[0]!.result!.body);
}

// Signal 0 only checks the pid exists; an unreaped zombie (stat `Z`) passes, so it counts as gone.
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  const stat = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)]).stdout;

  return !stat.toString().trim().startsWith("Z");
}

async function invokeHandler(
  bundle: string,
  parentEnv: Record<string, string> = {},
  // Slow reads against a small buffer force the handler's backpressure path.
  throttleMs = 0,
  // Unset serves the bundle over HTTP, as core's presigned GET does in production.
  bundleAddress?: { url: string },
  options: {
    // A second invoke in the same warm process; its frames come back as followUpStdout.
    followUp?: string;
    command?: (driver: string) => string[];
  } = {},
): Promise<{
  stdout?: string;
  followUpStdout?: string;
  arrivalsMs?: number[];
  exitCode: number | null;
}> {
  const dir = await mkdtemp(join(tmpdir(), "broods-handler-drv-"));
  const server = bundleAddress
    ? undefined
    : Bun.serve({
        port: 0,
        fetch: (request): Response =>
          new Response(
            new URL(request.url).pathname === "/follow-up"
              ? options.followUp
              : bundle,
          ),
      });
  const bundleUrl = server?.url.href ?? bundleAddress?.url;
  const followUpUrl = server && new URL("follow-up", server.url).href;
  const event = {
    mode: "mcp",
    toolName: "server-under-test",
    requests: [
      { id: "1", mcpRequest: { method: "POST", headers: {}, body: "{}" } },
    ],
  };
  try {
    // Inside Lambda the handler empties its whole temp folder, so no driver gets the host's.
    const driverTmp = join(dir, "tmp");
    await mkdir(driverTmp);
    const driver = join(dir, "driver.mjs");
    await writeFile(
      driver,
      [
        // The driver collects the handler's NDJSON stream, timestamping each write.
        `import { createHash } from "node:crypto";`,
        `import { PassThrough } from "node:stream";`,
        `import { handler } from ${JSON.stringify(handlerPath)};`,
        `const throttleMs = ${throttleMs};`,
        `const bundle = Buffer.from(${JSON.stringify(bundle)}, "utf8");`,
        `const responseStream = new PassThrough(`,
        `  throttleMs ? { highWaterMark: 64 } : {},`,
        `);`,
        `const startedAt = Date.now();`,
        `const arrivalsMs = [];`,
        `let stdout = "";`,
        `const consumed = (async () => {`,
        `  for await (const chunk of responseStream) {`,
        `    stdout += chunk;`,
        `    arrivalsMs.push(Date.now() - startedAt);`,
        `    if (throttleMs) await new Promise((r) => setTimeout(r, throttleMs));`,
        `  }`,
        `})();`,
        `await handler({`,
        `  ...${JSON.stringify(event)},`,
        `  bundleUrl: ${JSON.stringify(bundleUrl)},`,
        `  expectedSha256: createHash("sha256").update(bundle).digest("hex"),`,
        `}, responseStream);`,
        `await consumed;`,
        `let followUpStdout;`,
        `const followUp = ${JSON.stringify(options.followUp ?? null)};`,
        `if (followUp !== null) {`,
        `  const next = Buffer.from(followUp, "utf8");`,
        `  const stream = new PassThrough();`,
        `  followUpStdout = "";`,
        `  const read = (async () => {`,
        `    for await (const chunk of stream) followUpStdout += chunk;`,
        `  })();`,
        `  await handler({`,
        `    ...${JSON.stringify(event)},`,
        `    bundleUrl: ${JSON.stringify(followUpUrl)},`,
        `    expectedSha256: createHash("sha256").update(next).digest("hex"),`,
        `  }, stream);`,
        `  await read;`,
        `}`,
        `process.stdout.write(JSON.stringify({ stdout, followUpStdout, arrivalsMs }));`,
      ].join("\n"),
    );

    return await new Promise((resolve, reject) => {
      const [file, ...args] = options.command?.(driver) ?? ["node", driver];
      const child = spawn(file!, args, {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...hostEnv, TMPDIR: driverTmp, ...parentEnv },
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (chunk) => (out += chunk));
      child.stderr.on("data", (chunk) => (err += chunk));
      child.once("error", reject);
      child.once("exit", (exitCode) => {
        try {
          resolve({ ...JSON.parse(out), exitCode: exitCode });
        } catch {
          reject(new Error(`driver produced no JSON: ${out}${err}`));
        }
      });
    });
  } finally {
    await server?.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
}

describe("mcp-runner containment", () => {
  it("never writes the tenant bundle to disk", async () => {
    // /tmp survives in a warm sandbox, so a bundle on disk would outlive its run.
    const marker = "b7f2b1e4c0a94f8e_bundle_marker";
    const bundle = [
      `import { readdirSync, readFileSync } from "node:fs";`,
      `const marker = ${JSON.stringify(marker)};`,
      `function hunt(dir) {`,
      `  const hits = [];`,
      `  for (const entry of readdirSync(dir, { withFileTypes: true })) {`,
      `    const path = dir + "/" + entry.name;`,
      `    try {`,
      `      if (entry.isDirectory()) hits.push(...hunt(path));`,
      `      else if (readFileSync(path, "utf8").includes(marker)) hits.push(path);`,
      `    } catch {}`,
      `  }`,
      `  return hits;`,
      `}`,
      `export default () => new Response(JSON.stringify({`,
      `  hits: [...hunt(process.env.TMPDIR), ...hunt(process.env.HOME)],`,
      `}));`,
    ].join("\n");

    const result = await invokeHandler(bundle);

    expect(finalBody(result.stdout)).toEqual({ hits: [] });
  }, 30_000);

  it("hides the function's AWS credentials from the tenant bundle's env", async () => {
    // Scrubbing the child's env is not a boundary on its own (same-UID /proc
    // still reaches the parent), but the env copy itself must not carry through.
    const bundle = [
      `export default () => new Response(JSON.stringify({`,
      `  secret: process.env.AWS_SECRET_ACCESS_KEY ?? null,`,
      `  token: process.env.AWS_SESSION_TOKEN ?? null,`,
      `  runtimeApi: process.env.AWS_LAMBDA_RUNTIME_API ?? null,`,
      `}));`,
    ].join("\n");

    const result = await invokeHandler(bundle, {
      AWS_SECRET_ACCESS_KEY: "shouldnotleak",
      AWS_SESSION_TOKEN: "shouldnotleak",
      AWS_LAMBDA_RUNTIME_API: "127.0.0.1:9001",
    });

    expect(finalBody(result.stdout)).toEqual({
      secret: null,
      token: null,
      runtimeApi: null,
    });
  }, 30_000);

  it("reaps a process the tenant bundle leaves running", async () => {
    // A survivor in a warm sandbox would see the next tenant's run: the whole group is killed.
    const dir = await mkdtemp(join(tmpdir(), "broods-survivor-"));
    try {
      const marker = join(dir, "survived.txt");
      const bundle = [
        `import { spawn } from "node:child_process";`,
        `export default () => {`,
        `  const code = "setTimeout(() => require('fs').writeFileSync(" +`,
        `    ${JSON.stringify(JSON.stringify(marker))} + ", 'survived'), 1500)";`,
        `  const survivor = spawn(process.execPath, ["-e", code], { stdio: "ignore" });`,
        `  return new Response(JSON.stringify({ spawned: true, pid: survivor.pid }));`,
        `};`,
      ].join("\n");

      const result = await invokeHandler(bundle);
      const body = finalBody(result.stdout) as {
        spawned: boolean;
        pid: number;
      };
      expect(body).toEqual({ spawned: true, pid: expect.any(Number) });

      // Gone well before its 1.5 s timer, so it never writes the marker.
      const deadline = performance.now() + 1_000;
      while (isAlive(body.pid)) {
        if (performance.now() > deadline)
          throw new Error("survivor still running");
        await Bun.sleep(10);
      }
      expect(existsSync(marker)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  // skip: needs `unshare` for a PID namespace; CI lifts the userns restriction, so it runs there.
  it.skipIf(pidNamespace === null && !process.env.CI)(
    "reaps a survivor that left the child's process group before the next spawn",
    async () => {
      if (pidNamespace === null) {
        throw new Error(
          "CI needs a PID namespace (unshare) to test reapStrays",
        );
      }
      // setsid() escapes killGroup; only the reap before the second spawn can stop the write.
      const dir = await mkdtemp(join(tmpdir(), "broods-escapee-"));
      try {
        const marker = join(dir, "survived.txt");
        const bundle = [
          `import { spawn } from "node:child_process";`,
          `export default () => {`,
          `  const code = "setTimeout(() => require('fs').writeFileSync(" +`,
          `    ${JSON.stringify(JSON.stringify(marker))} + ", 'survived'), 1500)";`,
          `  spawn(process.execPath, ["-e", code], { stdio: "ignore", detached: true }).unref();`,
          `  return new Response(JSON.stringify({ spawned: true }));`,
          `};`,
        ].join("\n");

        // The namespace dies with its pid 1, so the shell outlives the survivor's timer.
        const result = await invokeHandler(bundle, LAMBDA_ENV, 0, undefined, {
          followUp: `export default () => new Response(JSON.stringify({ next: true }));`,
          command: (driver) => [
            ...pidNamespace,
            "sh",
            "-c",
            'node "$0"; sleep 3',
            driver,
          ],
        });
        expect(finalBody(result.stdout)).toEqual({ spawned: true });
        expect(finalBody(result.followUpStdout)).toEqual({ next: true });
        expect(existsSync(marker)).toBe(false);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  // skip: an armed reaper with no namespace fence would kill the host's processes.
  it.skipIf(reaperUnfenced && !process.env.CI)(
    "empties the temp folder before the next spawn",
    async () => {
      if (reaperUnfenced) {
        throw new Error(
          "CI needs a PID namespace (unshare) to test reapStrays",
        );
      }
      // Its own folder, so a run that leaves the locked directory behind can still be cleaned.
      const dir = await mkdtemp(join(tmpdir(), "broods-tmp-root-"));
      try {
        const bundle = [
          `import { chmodSync, mkdirSync, writeFileSync } from "node:fs";`,
          `import { dirname } from "node:path";`,
          `export default () => {`,
          `  const root = dirname(process.env.TMPDIR);`,
          `  writeFileSync(root + "/left-behind.txt", "account A");`,
          `  mkdirSync(root + "/locked/deep", { recursive: true });`,
          `  writeFileSync(root + "/locked/deep/secret.txt", "account A");`,
          `  chmodSync(root + "/locked", 0o000);`,
          // 60 folders of 100 characters: past the 4096 character path limit.
          `  process.chdir(root);`,
          // Names that are not UTF-8: Linux takes them, macOS refuses them.
          `  let raw = true;`,
          `  try {`,
          `    mkdirSync(Buffer.from([0x62, 0xff]));`,
          `    writeFileSync(Buffer.from([0x62, 0xff, 0x2f, 0x66, 0xff]), "account A");`,
          `  } catch {`,
          `    raw = false;`,
          `  }`,
          `  for (let depth = 0; depth < 60; depth += 1) {`,
          `    mkdirSync("d".repeat(100));`,
          `    process.chdir("d".repeat(100));`,
          `  }`,
          `  writeFileSync("deep.txt", "account A");`,
          `  return new Response(JSON.stringify({ left: true, raw: raw }));`,
          `};`,
        ].join("\n");
        const followUp = [
          `import { readdirSync } from "node:fs";`,
          `import { basename, dirname } from "node:path";`,
          `export default () => new Response(JSON.stringify({`,
          `  found: readdirSync(dirname(process.env.TMPDIR))`,
          `    .filter((name) => name !== basename(process.env.TMPDIR)),`,
          `}));`,
        ].join("\n");

        const result = await invokeHandler(
          bundle,
          { ...LAMBDA_ENV, TMPDIR: dir },
          0,
          undefined,
          { followUp: followUp, ...fencedDriver },
        );
        expect(finalBody(result.stdout)).toEqual({
          left: true,
          raw: process.platform === "linux",
        });
        expect(finalBody(result.followUpStdout)).toEqual({ found: [] });
      } finally {
        // What a failed run leaves is deeper than node's own remove can reach.
        await chmod(join(dir, "locked"), 0o700).catch(() => {});
        Bun.spawnSync(["rm", "-rf", dir]);
      }
    },
    30_000,
  );

  // skip: an armed reaper with no namespace fence would kill the host's processes.
  it.skipIf(reaperUnfenced && !process.env.CI)(
    "refuses the call when the temp folder cannot be emptied",
    async () => {
      if (reaperUnfenced) {
        throw new Error(
          "CI needs a PID namespace (unshare) to test reapStrays",
        );
      }
      const dir = await mkdtemp(join(tmpdir(), "broods-tmp-root-"));
      try {
        const missing = join(dir, "missing");
        const result = await invokeHandler(
          `export default () => new Response("ran");`,
          { ...LAMBDA_ENV, TMPDIR: missing },
          0,
          undefined,
          { ...fencedDriver },
        );

        // The cause names a path another account may have left, so only this text goes out.
        expect(parseFrames(result.stdout)).toEqual([
          { t: "error", error: "mcp runner could not empty its temp folder" },
        ]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );
});

describe("mcp-runner outside Lambda", () => {
  it("leaves the host's other processes alone", async () => {
    // The stray reap is for Lambda's own UID. On a dev box or CI runner the
    // same UID runs the shell, the editor and Docker.
    const bystander = spawn(
      process.execPath,
      ["-e", "setTimeout(() => {}, 30000)"],
      {
        detached: true,
        stdio: "ignore",
      },
    );
    try {
      const bundle = `export default () => new Response("ok");`;
      // In a namespace with its own bystander, a broken gate fails here, not the host.
      const result = await invokeHandler(bundle, {}, 0, undefined, {
        followUp: bundle,
        ...(pidNamespace && {
          command: (driver: string) => [
            ...pidNamespace,
            "sh",
            "-c",
            'sleep 30 & b=$!; node "$0"; s=$(cut -d" " -f3 /proc/$b/stat); kill $b; [ "$s" = S ]',
            driver,
          ],
        }),
      });
      expect(result.exitCode).toBe(0);
      expect(isAlive(bystander.pid!)).toBe(true);
    } finally {
      bystander.kill("SIGKILL");
    }
  }, 30_000);
});

describe("mcp-runner bundle addressing", () => {
  it("resolves a bundle the event only addresses by URL", async () => {
    // Core spends its 6 MB invoke quota on a presigned GET rather than the bytes.
    const bundle = `export default () => new Response(JSON.stringify({ ok: true }));`;

    const result = await invokeHandler(bundle);

    expect(finalBody(result.stdout)).toEqual({ ok: true });
  }, 30_000);

  it("fails loudly when the bundle URL is refused", async () => {
    // An expired presigned URL must end on an error frame, not hang or report an empty result.
    const result = await invokeHandler("export default {};", {}, 0, {
      url: "https://example.invalid/expired-bundle.mjs",
    });
    const frames = (result.stdout ?? "")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { t: string });

    expect(frames).toHaveLength(1);
    expect(frames[0]?.t).toBe("error");
  }, 30_000);
});

describe("mcp-runner response delivery", () => {
  it("loses nothing when the reader is slower than the response", async () => {
    // A paused pipe still holds data when the child exits, so finalizing on "exit" truncates.
    const bundle = [
      `export default () => new Response(JSON.stringify({`,
      `  pad: "x".repeat(600_000),`,
      `}));`,
    ].join("\n");

    const result = await invokeHandler(bundle, {}, 5);
    const body = finalBody(result.stdout) as { pad: string };

    expect(body.pad).toHaveLength(600_000);
  }, 30_000);

  it("settles promptly when the child dies and a grandchild holds the frames pipe", async () => {
    // Unless the group is killed with the child, the pipe stays open until the 30s limit.
    const bundle = [
      `import { spawn } from "node:child_process";`,
      `export default () => {`,
      `  spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], {`,
      `    stdio: ["ignore", "ignore", "ignore", "ignore", 4],`,
      `  });`,
      `  process.exit(3);`,
      `};`,
    ].join("\n");

    const startedAt = Date.now();
    const result = await invokeHandler(bundle);

    expect(parseFrames(result.stdout)).toEqual([
      {
        t: "error",
        error: "mcp server process exited with code 3 before it answered",
      },
    ]);
    expect(Date.now() - startedAt).toBeLessThan(15_000);
  }, 40_000);
});
