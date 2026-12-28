import { createDeepAgents } from "@ai-sdk/harness-deepagents";
import { createOpenCode } from "@ai-sdk/harness-opencode";
import { describe, expect, it, mock, spyOn } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HarnessShellProcess } from "../src/harness/sandbox/harness-shell-process.ts";

type Adapter = Pick<ReturnType<typeof createDeepAgents>, "doStart">;

const AUTH = { ANTHROPIC_API_KEY: "test" };
// Launched by the adapter it reports that; left over it prints its own pid and its engine's.
const PROGRAM = `import { spawn } from "node:child_process";
if (process.argv.includes("--workdir")) console.log("launched", process.env.p);
else console.log(process.pid, spawn("sleep", ["60"]).pid);`;
const ENGINE = `#!/bin/sh
[ "$1" = serve ] || exit 0
echo $$ > "$HOME/engine"
exec sleep 60`;
// What pnpm makes of the engine in .bin: a shell that starts it as a child.
const ENGINE_SCRIPT = `#!/bin/sh
"$(dirname "$0")/../opencode-ai/bin/opencode.exe" "$@"
exit $?`;
// In place of OpenCode's own SDK. With COMES_UP its turn hangs. Only the first abort waits for the
// save, as in OpenCode, and the save notes whether the engine still ran.
const ENGINE_SDK = `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const note = (name, text) => writeFileSync(process.env.HOME + "/" + name, text);
let engine;
let isStopping = false;
export const createOpencodeClient = () => ({
  event: {
    subscribe: async (_, { signal }) => ({
      stream: (async function* () {
        await new Promise((resolve) => signal.addEventListener("abort", resolve));
      })(),
    }),
  },
  mcp: { status: async () => ({}) },
  session: {
    abort: async () => {
      if (isStopping) return {};
      isStopping = true;
      await new Promise((resolve) => setTimeout(resolve, 300));
      note("saved", engine.killed ? "too late" : "in time");
      return {};
    },
    get: async () => ({}),
    messages: async () => ({ data: [] }),
    promptAsync: async () => {
      note("turn", "runs");
      return {};
    },
  },
  v2: { session: { context: async () => ({}) } },
});
export const createOpencodeServer = ({ signal }) => new Promise((resolve, reject) => {
  engine = spawn("opencode", ["serve"]);
  signal?.addEventListener("abort", () => { engine.kill(); reject(signal.reason); });
  if (process.env.COMES_UP) resolve({ url: "", close: () => engine.kill() });
});`;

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
            launched = (await runShell(command, home, { p: "kept" })).stdout;
            throw new Error("far enough");
          },
        },
      } as never);

      await expect(launch).rejects.toThrow("far enough");
      expect(launched).toContain("launched kept");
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

// skip: needs setsid and /proc, which macOS does not have.
describe.skipIf(!Bun.which("setsid"))("a stop of an opencode bridge", () => {
  it.each([
    ["while a turn runs", "turn"],
    ["while its engine starts", "engine"],
    ["before any turn", undefined],
    ["on a machine that freezes after the answer", "frozen"],
  ])("%s keeps the chat and leaves no process", async (_what, when) => {
    const isFrozen = when === "frozen";
    const awaited = isFrozen ? undefined : when;
    const home = await mkdtemp(join(tmpdir(), "stopped-bridge-"));
    const modules = `${home}/.ai-sdk-harness/.harness-bootstrap/opencode/node_modules`;
    const adapter = Bun.resolveSync(
      "@ai-sdk/harness-opencode",
      import.meta.dir,
    );
    const port = await freePort();
    let bridge: HarnessShellProcess | undefined;
    let engine = 0;
    try {
      await Promise.all([
        Bun.write(
          `${modules}/../bridge.mjs`,
          Bun.file(join(dirname(adapter), "bridge/index.mjs")),
        ),
        Bun.write(
          `${modules}/@opencode-ai/sdk/package.json`,
          '{"type":"module","exports":{"./v2":"./v2.js"}}',
        ),
        Bun.write(`${modules}/@opencode-ai/sdk/v2.js`, ENGINE_SDK),
        Bun.write(
          `${modules}/@vscode/ripgrep/index.js`,
          'exports.rgPath = "rg";',
        ),
        Bun.write(`${modules}/opencode-ai/bin/opencode.exe`, ENGINE),
        Bun.write(`${modules}/.bin/opencode`, ENGINE_SCRIPT),
      ]);
      const utils = Bun.resolveSync("@ai-sdk/harness/utils", dirname(adapter));
      await symlink(
        dirname(Bun.resolveSync("ws/package.json", dirname(utils))),
        `${modules}/ws`,
      );
      const harness = createOpenCode({ provider: "anthropic", auth: AUTH });
      const setup = await harness.getBootstrap!();
      const programs = `${modules}/.bin/opencode ${modules}/opencode-ai/bin/opencode.exe`;
      for (const { command } of setup.commands) {
        const { exitCode } = await runShell(
          `cd ${modules}/..; pnpm() { chmod +x ${programs}; }; ${command}`,
          home,
        );
        expect(exitCode).toBe(0);
      }
      const session = await harness.doStart({
        sessionId: "session-1",
        sessionWorkDir: `${home}/work`,
        resumeFrom: {
          type: "resume-session",
          harnessId: "opencode",
          specificationVersion: "harness-v1",
          data: { openCodeSessionId: "ses_1" },
        },
        sandboxSession: {
          id: "machine-1",
          ports: [port],
          getPortEndpoint: async () => ({ url: `ws://127.0.0.1:${port}` }),
          readTextFile: async () => null,
          writeTextFile: async ({
            path,
            content,
          }: {
            path: string;
            content: string;
          }) => Bun.write(path, content),
          run: ({ command }: { command: string }) => runShell(command, home),
          spawn: async ({
            command,
            env,
          }: {
            command: string;
            env: Record<string, string>;
          }) => {
            bridge = await HarnessShellProcess.start({
              command: command,
              env: env,
              executor: {
                exec: (line, options) =>
                  runShell(line, home, {
                    ...options?.env,
                    ...(awaited === "turn" ? { COMES_UP: "1" } : {}),
                  }),
              },
              workingDirectory: home,
            });

            if (!isFrozen) return bridge;
            const { stdout, stderr } = bridge;
            const hangs = (): Promise<never> => new Promise(() => {});

            return { stdout: stdout, stderr: stderr, wait: hangs, kill: hangs };
          },
        },
      } as never);
      if (awaited) {
        const stop = new AbortController();
        const turn = await session.doPromptTurn({
          abortSignal: stop.signal,
          emit: (): void => {},
          prompt: "go",
          skills: [],
        } as never);
        let failure: unknown;
        void Promise.resolve(turn.done).catch((error: unknown): void => {
          failure = error;
        });
        for (let i = 0; i < 200; i++) {
          if (failure) throw failure;
          if (Bun.file(`${home}/${awaited}`).size > 0) break;
          await Bun.sleep(20);
        }
        expect(await Bun.file(`${home}/${awaited}`).exists()).toBe(true);
        engine = Number(await Bun.file(`${home}/engine`).text());
        expect(isRunning(engine)).toBe(true);
        // Core aborts a stopped turn before it stops the session.
        stop.abort(new Error("stopped by the user"));
      }

      if (isFrozen) {
        const { setTimeout: start } = globalThis;
        // Each limit of a stop is 5 seconds.
        spyOn(globalThis, "setTimeout").mockImplementation(((
          run: () => void,
          ms?: number,
        ) => start(run, ms === 5_000 ? 500 : ms)) as typeof setTimeout);
      }
      const { data } = await session.doStop();

      expect(data).toMatchObject({ openCodeSessionId: "ses_1" });
      if (awaited === "turn") {
        expect(await Bun.file(`${home}/saved`).text()).toBe("in time");
      }
      // The engine gets a signal but nothing waits for it.
      for (let i = 0; engine > 0 && isRunning(engine) && i < 40; i++) {
        await Bun.sleep(50);
      }
      expect(engine > 0 && isRunning(engine)).toBe(false);
    } finally {
      mock.restore();
      await bridge?.kill();
      if (engine > 0 && isRunning(engine)) process.kill(engine, "SIGKILL");
      await rm(home, { recursive: true, force: true });
    }
  });
});

it.each([
  ["the launch is held up", "launch"],
  ["the address of the bridge is looked up", "address"],
  ["core connects to the bridge", "connection"],
])("a stop while %s leaves no opencode bridge", async (_what, held) => {
  const stop = new AbortController();
  const reached = Promise.withResolvers<void>();
  // Takes the connection and never answers it.
  const silent = createServer((): void => reached.resolve());
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  const { port } = silent.address() as { port: number };
  const ended = Promise.withResolvers<{ exitCode: number }>();
  const kill = mock(async (): Promise<void> => {
    ended.resolve({ exitCode: 143 });
  });
  const wait = mock(() => ended.promise);
  const spawn = mock(async ({ abortSignal }: { abortSignal: AbortSignal }) => {
    if (held === "launch") {
      reached.resolve();
      await new Promise((_resolve, reject) =>
        abortSignal.addEventListener("abort", () => reject(abortSignal.reason)),
      );
    }

    return {
      stdout: new Response('{"type":"bridge-ready","port":4321}\n').body,
      stderr: new ReadableStream(),
      wait: wait,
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
      getPortEndpoint: async () => {
        if (held === "address") {
          reached.resolve();
          await new Promise(() => {});
        }

        return { url: `ws://127.0.0.1:${port}` };
      },
      readTextFile: async () => null,
      writeTextFile: async (): Promise<void> => {},
      run: async () => ({ exitCode: 0, stdout: "/home/user", stderr: "" }),
      spawn: spawn,
    },
  } as never);
  void reached.promise.then(() => stop.abort(new Error("stopped by the user")));

  try {
    await expect(launch).rejects.toThrow("stopped by the user");
    const isLaunched = held !== "launch";
    expect(kill).toHaveBeenCalledTimes(isLaunched ? 1 : 0);
    // Only a wait removes the files of a process, and core suspends the machine next.
    expect(wait).toHaveBeenCalledTimes(isLaunched ? 1 : 0);
    // A signal that stays on would kill the bridge at a later stop, before it can save.
    expect(spawn.mock.calls[0]![0].abortSignal.aborted).toBe(!isLaunched);
  } finally {
    silent.close();
  }
});

it("launches no opencode bridge once the run is stopped", async () => {
  const stop = new AbortController();
  const exec = mock(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
  const launch = createOpenCode({ provider: "anthropic", auth: AUTH }).doStart({
    sessionId: "session-1",
    sessionWorkDir: "/work",
    abortSignal: stop.signal,
    sandboxSession: {
      id: "machine-1",
      ports: [4321],
      getPortEndpoint: async () => ({ url: "ws://127.0.0.1:1" }),
      readTextFile: async () => null,
      // The last step before the launch, and the SDK ignores its failure.
      writeTextFile: async (): Promise<never> => {
        stop.abort(new Error("stopped by the user"));
        throw stop.signal.reason;
      },
      run: async () => ({ exitCode: 0, stdout: "/home/user", stderr: "" }),
      spawn: (options: { command: string; abortSignal: AbortSignal }) =>
        HarnessShellProcess.start({
          ...options,
          executor: { exec: exec },
          workingDirectory: "/work",
        }),
    },
  } as never);

  await expect(launch).rejects.toThrow("stopped by the user");
  expect(exec).not.toHaveBeenCalled();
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

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));

  return port;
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
  env?: Record<string, string>,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const shell = Bun.spawn(["bash", "-c", command], {
    env: { ...process.env, ...env, HOME: home },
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
