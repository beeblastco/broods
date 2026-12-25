import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createBroodsSandbox } from "@broods/ai-sdk-sandbox";
import { createWorkdirHarnessAgent } from "../src/harness/ai-sdk-harness/index.ts";
import { createSandboxExecutor } from "../src/harness/sandbox/index.ts";
import { createWorkdirHarnessDriver } from "../src/harness/sandbox/workdir-harness-driver.ts";
import type { SandboxExecutorConfig } from "../src/harness/sandbox/types.ts";
import { useLiveReservations } from "./helpers/live-reservations.ts";
import { allowNetwork } from "./helpers/no-network.ts";

const KEY = process.env.WORKDIR_TEST_KEY ?? "";
const URL = process.env.WORKDIR_TEST_URL;
const originalWorkdirApiKey = process.env.WORKDIR_API_KEY;
const originalWorkdirUrl = process.env.WORKDIR_URL;
const reservations = useLiveReservations();
if (URL) allowNetwork();

beforeEach(() => {
  if (URL?.startsWith("http://")) {
    process.env.WORKDIR_URL = URL;
    process.env.WORKDIR_API_KEY = KEY;
  }
});

afterEach(() => {
  restoreEnvironment("WORKDIR_API_KEY", originalWorkdirApiKey);
  restoreEnvironment("WORKDIR_URL", originalWorkdirUrl);
});

// skip: opt-in live run against a real Workdir server, set WORKDIR_TEST_URL
describe.skipIf(!URL)("Broods Workdir Harness integration (live)", () => {
  it("creates, executes, reads, writes, resumes, and destroys a real sandbox", async () => {
    const reservationKey = `broods-harness-live-${randomUUID()}`;
    const identity = `live-${randomUUID()}`;
    const sandbox = createBroodsSandbox({
      driver: createWorkdirHarnessDriver({
        reservationKey: reservationKey,
        bootstrapIdentity: identity,
        config: {
          provider: "sandbox",
          persistent: true,
          size: "tiny",
          network: { mode: "allow-all" },
          envVars: { BROODS_LIVE_DEFAULT: "configured" },
          ...(URL!.startsWith("https://")
            ? { options: { workdirUrl: URL!, apiKey: KEY } }
            : {}),
          controlPlane: {
            accountId: "workdir-live-test",
            name: "Workdir Harness live test",
            specs: { vcpu: 0.25, memoryMb: 512, storageGb: 8 },
          },
        },
      }),
    });
    const session = await sandbox.createSession({ identity: identity });
    let cleanup = session;

    try {
      const command = await session.run({
        command:
          "printf 'hello-workdir:%s' \"$BROODS_LIVE_DEFAULT\" && printf 'to-stderr' >&2",
      });
      expect(command).toEqual({
        exitCode: 0,
        stdout: "hello-workdir:configured",
        stderr: "to-stderr",
      });

      const path = `${session.defaultWorkingDirectory}/broods-harness-live.txt`;
      await session.writeTextFile({ path: path, content: "live-file-content" });
      await expect(session.readTextFile({ path: path })).resolves.toBe(
        "live-file-content",
      );

      await session.stop();
      const resumed = await sandbox.resumeSession!({ sessionId: session.id });
      cleanup = resumed;
      await expect(
        resumed.run({ command: "printf 'resumed' && exit 7" }),
      ).resolves.toEqual({ exitCode: 7, stdout: "resumed", stderr: "" });
    } finally {
      await cleanup.destroy!();
    }

    expect(reservations.has(reservationKey)).toBe(false);
  }, 120_000);

  it.each(["deepagents", "opencode"] as const)(
    "bootstraps and connects the real %s Harness bridge",
    async (type) => {
      const compute = liveCompute();
      const created = createWorkdirHarnessAgent({
        type: type,
        reservationKey: `broods-harness-${type}-${randomUUID()}`,
        compute: compute,
        harnessSettings: { startupTimeoutMs: 180_000 },
      });
      let sandboxSession: Awaited<
        ReturnType<typeof created.sandbox.createSession>
      > | null = null;
      let session: Awaited<
        ReturnType<typeof created.agent.createSession>
      > | null = null;

      try {
        sandboxSession = await created.sandbox.createSession();
        session = await created.agent.createSession({
          sessionId: `live-${type}-${randomUUID()}`,
          sandboxSession: sandboxSession,
        });
        expect(session.sessionId).toStartWith(`live-${type}-`);
      } finally {
        try {
          if (session && !("runId" in session)) await session.destroy();
        } finally {
          if (sandboxSession) {
            await sandboxSession.destroy();
          } else {
            await createSandboxExecutor(compute).release?.({
              reservationKey: created.reservationKey,
            });
          }
        }
      }

      expect(reservations.has(created.reservationKey)).toBe(false);
    },
    240_000,
  );
});

function liveCompute(): SandboxExecutorConfig & {
  provider: "sandbox";
  persistent: true;
} {
  return {
    provider: "sandbox",
    persistent: true,
    size: "small",
    network: { mode: "allow-all" },
    ...(URL!.startsWith("https://")
      ? { options: { workdirUrl: URL!, apiKey: KEY } }
      : {}),
    controlPlane: {
      accountId: "workdir-live-test",
      name: "Workdir Harness live test",
      specs: { vcpu: 1, memoryMb: 2_048, storageGb: 8 },
    },
  };
}

function restoreEnvironment(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
