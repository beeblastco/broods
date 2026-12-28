import { createDeepAgents } from "@ai-sdk/harness-deepagents";
import { createOpenCode } from "@ai-sdk/harness-opencode";
import { describe, expect, it } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Adapter = Pick<ReturnType<typeof createDeepAgents>, "doStart">;

const AUTH = { ANTHROPIC_API_KEY: "test" };

// The patched adapters against real processes.
describe.each<[string, () => Adapter]>([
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
    const scripts = [
      `${home}/.ai-sdk-harness/.harness-bootstrap/${type}/bridge.mjs`,
      `${home}/other.mjs`,
    ];
    await Promise.all(scripts.map((script) => Bun.write(script, "read line")));
    const [bridge, other] = scripts.map((script) =>
      Bun.spawn(
        // The child stands for the engine: same process group, another command line.
        [
          "setsid",
          "bash",
          "-c",
          `sleep 60 & echo $!; exec -a node bash ${script} --port 4321`,
        ],
        { stdin: "pipe", stdout: "pipe" },
      ),
    ) as [LeftOver, LeftOver];
    const engine = Number(await firstLine(bridge));
    const atLaunch = Promise.withResolvers<boolean[]>();
    try {
      const started = create().doStart({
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
          spawn: async (): Promise<never> => {
            atLaunch.resolve(
              await Promise.all([bridge.pid, engine].map(staysAlive)),
            );
            throw new Error("far enough");
          },
        },
      } as never);

      await expect(started).rejects.toThrow("far enough");
      expect(await atLaunch.promise).toEqual([hasAddress, hasAddress]);
      expect(isRunning(other.pid)).toBe(true);
    } finally {
      for (const { pid } of [bridge, other]) endGroup(pid);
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

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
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

/** Gives a killed process up to half a second to be reaped. */
async function staysAlive(pid: number): Promise<boolean> {
  for (let i = 0; i < 50 && isRunning(pid); i++) await Bun.sleep(10);

  return isRunning(pid);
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
