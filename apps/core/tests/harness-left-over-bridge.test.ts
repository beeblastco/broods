import { createDeepAgents } from "@ai-sdk/harness-deepagents";
import { createOpenCode } from "@ai-sdk/harness-opencode";
import { describe, expect, it } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Adapter = Pick<ReturnType<typeof createDeepAgents>, "doStart">;

const AUTH = { ANTHROPIC_API_KEY: "test" };

// The patched adapters against real processes.
// skip: needs setsid and /proc, which macOS does not have.
describe.skipIf(!Bun.which("setsid")).each<[string, () => Adapter]>([
  ["deepagents", (): Adapter => createDeepAgents({ auth: AUTH })],
  [
    "opencode",
    (): Adapter =>
      createOpenCode({ provider: "anthropic", auth: AUTH }) as Adapter,
  ],
])("a %s bridge that is still on the machine", (type, create) => {
  it.each([
    ["is ended before a launch when the row has no address", false],
    ["is left alone when the row has its address", true],
  ])("%s", async (_what, hasAddress) => {
    const home = await mkdtemp(join(tmpdir(), "left-over-bridge-"));
    const script = `${home}/.ai-sdk-harness/.harness-bootstrap/${type}/bridge.mjs`;
    const started: LeftOver[] = [];
    try {
      await Bun.write(script, "read line");
      await Bun.write(`${home}/other.mjs`, "read line");
      // The child stands for the engine: same process group, another command line.
      const bridge = startGroup(
        `sleep 60 & echo $!; exec -a node bash ${script} --bridge-state-dir ${home}`,
      );
      started.push(bridge);
      const others = [
        `echo; exec -a node bash ${home}/other.mjs --bridge-state-dir ${home}`,
        `echo; exec tail -f ${script}`,
      ].map(startGroup);
      started.push(...others);
      const [engine] = await Promise.all([bridge, ...others].map(firstLine));
      const launch = create().doStart({
        sessionId: "session-1",
        sessionWorkDir: `${home}/work`,
        ...(hasAddress ? { resumeFrom: rowOf(type) } : {}),
        sandboxSession: {
          id: "machine-1",
          ports: [4321],
          getPortEndpoint: async () => ({ url: "ws://127.0.0.1:1" }),
          readTextFile: async () => null,
          writeTextFile: async (): Promise<void> => {},
          run: ({ command }: { command: string }) => runShell(command, home),
          spawn: async ({ command }: { command: string }): Promise<never> => {
            // The bridge's file is no program, so the launch itself ends at once.
            await runShell(command, home);
            throw new Error("far enough");
          },
        },
      } as never);

      await expect(launch).rejects.toThrow("far enough");
      expect([bridge.pid, Number(engine)].map(isRunning)).toEqual([
        hasAddress,
        hasAddress,
      ]);
      expect(others.map(({ pid }) => isRunning(pid))).toEqual([true, true]);
    } finally {
      for (const { pid } of started) endGroup(pid);
      await rm(home, { recursive: true, force: true });
    }
  });
});

type LeftOver = Bun.Subprocess<"pipe", "pipe", "inherit">;

function endGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Already ended.
  }
}

async function firstLine(left: LeftOver): Promise<string> {
  const { value } = await left.stdout.getReader().read();

  return new TextDecoder().decode(value).trim();
}

/** A process that ended but is not reaped yet has no command line any more. */
function isRunning(pid: number): boolean {
  try {
    return readFileSync(`/proc/${pid}/cmdline`).length > 0;
  } catch {
    return false;
  }
}

/** What a turn saved while its bridge went on, at an address nothing answers on. */
function rowOf(type: string): object {
  return {
    type: "resume-session",
    harnessId: type,
    specificationVersion: "harness-v1",
    data: {
      bridge: {
        port: 1,
        lastSeenEventId: 0,
        privateKey: generateKeyPairSync("ed25519")
          .privateKey.export({ type: "pkcs8", format: "der" })
          .toString("base64url"),
      },
    },
  };
}

async function runShell(
  command: string,
  home: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const shell = Bun.spawn(["bash", "-c", command], {
    env: { ...process.env, HOME: home },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(shell.stdout).text(),
    new Response(shell.stderr).text(),
  ]);

  return { exitCode: await shell.exited, stdout: stdout, stderr: stderr };
}

function startGroup(command: string): LeftOver {
  return Bun.spawn(["setsid", "bash", "-c", command], {
    stdin: "pipe",
    stdout: "pipe",
  });
}
