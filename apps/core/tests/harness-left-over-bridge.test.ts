import { createDeepAgents } from "@ai-sdk/harness-deepagents";
import { createOpenCode } from "@ai-sdk/harness-opencode";
import { describe, expect, it, mock } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Adapter = Pick<ReturnType<typeof createDeepAgents>, "doStart">;

const AUTH = { ANTHROPIC_API_KEY: "test" };
// Launched by the adapter it reports that; left over it prints its own pid and its engine's.
const PROGRAM = `import { spawn } from "node:child_process";
if (process.argv.includes("--workdir")) console.log("launched");
else console.log(process.pid, spawn("sleep", ["60"]).pid);`;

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
      await Bun.write(script, PROGRAM);
      await Bun.write(`${home}/other.mjs`, PROGRAM);
      // A shell leads the group, as when core launches a bridge.
      const bridge = startGroup(`node ${script}; true`);
      const other = startGroup(`node ${home}/other.mjs ${script} node node`);
      const reader = startGroup(`exec tail ${script} -f`);
      started.push(bridge, other, reader);
      const [bridgePids = [], otherPids = []] = await Promise.all(
        [bridge, other, reader].map(firstPids),
      );
      let launched = "";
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
            launched = (await runShell(command, home)).stdout;
            throw new Error("far enough");
          },
        },
      } as never);

      await expect(launch).rejects.toThrow("far enough");
      expect(launched).toContain("launched");
      // The engine gets the same signal but nothing waits for it.
      for (let i = 0; !hasAddress && i < 40; i++) {
        if (!bridgePids.some(isRunning)) break;
        await Bun.sleep(50);
      }
      expect(bridgePids.map(isRunning)).toEqual([hasAddress, hasAddress]);
      expect([...otherPids, reader.pid].map(isRunning)).toEqual([
        true,
        true,
        true,
      ]);
    } finally {
      for (const { pid } of started) endGroup(pid);
      await rm(home, { recursive: true, force: true });
    }
  });
});

it("ends an opencode bridge that is stopped before core is connected", async () => {
  const stop = new AbortController();
  const kill = mock(async (): Promise<void> => {});
  const spawn = mock(async (_options: { abortSignal?: AbortSignal }) => {
    setTimeout(() => stop.abort(new Error("stopped")), 50);

    return {
      stdout: new Response('{"type":"bridge-ready","port":4321}\n').body,
      stderr: new ReadableStream(),
      wait: () => new Promise(() => {}),
      kill: kill,
    };
  });
  const launch = createOpenCode({ provider: "anthropic", auth: AUTH }).doStart({
    sessionId: "session-1",
    sessionWorkDir: "/work",
    abortSignal: stop.signal,
    sandboxSession: {
      id: "machine-1",
      ports: [4321],
      getPortEndpoint: async () => ({ url: "ws://127.0.0.1:1" }),
      readTextFile: async () => null,
      writeTextFile: async (): Promise<void> => {},
      run: async () => ({ exitCode: 0, stdout: "/home/user", stderr: "" }),
      spawn: spawn,
    },
  } as never);

  await expect(launch).rejects.toThrow();
  expect(kill).toHaveBeenCalledTimes(1);
  // With the signal, a stop later in the turn would kill the bridge before it can save.
  expect(spawn.mock.calls[0]?.[0].abortSignal).toBeUndefined();
});

type LeftOver = Bun.Subprocess<"pipe", "pipe", "inherit">;

function endGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Already ended.
  }
}

/** The pids PROGRAM prints, which also says that it runs by now. */
async function firstPids(left: LeftOver): Promise<number[]> {
  const { value } = await left.stdout.getReader().read();

  return new TextDecoder().decode(value).split(" ").map(Number);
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
