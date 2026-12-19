import { afterAll, describe, expect, it } from "bun:test";
import { readFileSync, rmSync } from "node:fs";

import { lifecycleScript } from "../src/harness/sandbox/jobs.ts";
import {
  ensureServicesScript,
  parseServiceStatus,
  readServices,
  serviceDir,
  type SandboxServiceStatus,
} from "../src/harness/sandbox/services.ts";
import type {
  SandboxExecutor,
  SandboxExecutorConfig,
  SandboxRunRequest,
  SandboxRunResult,
} from "../src/harness/sandbox/types.ts";

// The scripts run in this host's bash, as a machine sandbox would run them.
const config: SandboxExecutorConfig = {
  provider: "machine",
  services: [{ name: "flappy", command: "sh -c 'echo up; exit 1'" }],
  controlPlane: {
    accountId: "acct",
    name: "services-test",
    specs: { vcpu: 1, memoryMb: 1024 },
    sandboxConfigId: `test-${crypto.randomUUID()}`,
  },
};
const dir = serviceDir(config);

const executor: SandboxExecutor = {
  run: async (request: SandboxRunRequest): Promise<SandboxRunResult> => {
    const child = Bun.spawn(["bash", "-c", request.code], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);

    return {
      ok: exitCode === 0,
      runtime: "bash",
      exitCode: exitCode,
      stdout: stdout,
      stderr: stderr,
      durationMs: 0,
      provider: "machine",
    };
  },
};

afterAll(async (): Promise<void> => {
  await executor.run(run(ensureServicesScript(dir, [])));
  rmSync(dir, { recursive: true, force: true });
});

describe("the shell service supervisor", () => {
  it("restarts an exiting service with backoff, and starts it again once its supervisor is gone", async () => {
    await ensure();
    const supervisor = readFileSync(`${dir}/flappy.sup`, "utf8");
    await Bun.sleep(3_500);
    const [flapping] = await status();
    // Exits at 0 s, 1 s and 3 s: the waits are 1 s then 2 s.
    expect(flapping?.restarts).toBeGreaterThanOrEqual(2);
    expect(["running", "backoff"]).toContain(flapping?.state ?? "");
    expect(readFileSync(`${dir}/flappy.log`, "utf8")).toStartWith("up\nup\n");

    await ensure();
    expect(readFileSync(`${dir}/flappy.sup`, "utf8")).toBe(supervisor);

    const pid = Number(supervisor.split(" ")[0]);
    process.kill(-pid, "SIGKILL");
    await Bun.sleep(100);
    expect((await status())[0]?.state).toBe("stopped");

    await ensure();
    await Bun.sleep(1_500);
    const [again] = await status();
    expect(again?.state).not.toBe("stopped");
    expect(again?.restarts).toBeGreaterThanOrEqual(1);
  }, 15_000);

  it("stops and forgets a service no longer declared", async () => {
    await ensure();
    const pid = Number(readFileSync(`${dir}/flappy.sup`, "utf8").split(" ")[0]);
    await executor.run(run(ensureServicesScript(dir, [])));
    await Bun.sleep(200);
    expect(alive(pid)).toBe(false);
    expect(await Bun.file(`${dir}/flappy.sup`).exists()).toBe(false);
  });
});

describe("services in the lifecycle hooks", () => {
  it("start after onCreate and onResume, and only when declared", () => {
    expect(lifecycleScript("/w")).toBeUndefined();
    const script = lifecycleScript("/w", ["make"], ["sync"], {
      dir: "/tmp/broods-services",
      list: [{ name: "web", command: "serve" }],
    });
    expect(script?.indexOf("sync")).toBeLessThan(
      script?.indexOf("__sd='/tmp/broods-services'") ?? -1,
    );
  });

  it("reads a status line per service", () => {
    expect(parseServiceStatus("web\trunning\t3\nworker\tbogus\tx\n")).toEqual<
      SandboxServiceStatus[]
    >([
      { name: "web", state: "running", restarts: 3 },
      { name: "worker", state: "stopped", restarts: 0 },
    ]);
  });
});

async function ensure(): Promise<void> {
  const result = await executor.run(
    run(ensureServicesScript(dir, config.services ?? [])),
  );
  expect(result.exitCode).toBe(0);
}

async function status(): Promise<SandboxServiceStatus[]> {
  return await readServices(executor, config, "r");
}

function run(code: string): SandboxRunRequest {
  return { code: code, timeoutSeconds: 30, outputLimitBytes: 65_536 };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
}
