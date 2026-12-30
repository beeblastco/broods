import { createDeepAgents } from "@ai-sdk/harness-deepagents";
import { describe, expect, it } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { type AddressInfo, connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HarnessShellProcess } from "../src/harness/sandbox/harness-shell-process.ts";

// The patched adapter against a stand-in bridge, and further down against its own.
describe("stopping a Deep Agents session it picked up", () => {
  it("waits until the bridge has saved the chat, and no longer", async () => {
    let answered = 0;
    const stopped = await stopPickedUpSession(async (socket) => {
      await Bun.sleep(50);
      answered = performance.now();
      // What a stopped turn leaves behind comes first, and the bridge exits with its answer.
      socket.send(JSON.stringify({ type: "error", error: "Aborted" }));
      socket.send(JSON.stringify({ type: "bridge-stop", data: {} }));
      socket.close(1000, "stop");
    });

    expect(stopped.error).toBeUndefined();
    expect(answered).toBeGreaterThan(0);
    expect(stopped.at - answered).toBeWithin(0, 1_000);
  });

  it.each([
    [
      "the save failed",
      (socket: BridgeSocket): void => {
        const data = { error: "Error: ENOSPC" };
        socket.send(JSON.stringify({ type: "bridge-stop", data: data }));
      },
      "was not saved: Error: ENOSPC",
    ],
    [
      "the bridge went away",
      (socket: BridgeSocket, server: Bun.Server<undefined>): void => {
        void server.stop(true);
        socket.terminate();
      },
      "was not saved",
    ],
  ])("fails when %s", async (_why, onStop, message) => {
    const stopped = await stopPickedUpSession(onStop);

    expect(String(stopped.error)).toContain(message);
  });
});

describe("a Deep Agents bridge it started", () => {
  it("still saves the chat after the stop signal of its run ended the turn", async () => {
    const run = new AbortController();
    const got: string[] = [];
    await using bridge = standInBridge((socket, type) => {
      got.push(type);
      if (type !== "stop") return;
      socket.send(JSON.stringify({ type: "bridge-stop", data: {} }));
      process.exit();
    });
    const process = bridgeProcess(() => void bridge.stop(true));
    const session = await startSession(
      { abortSignal: run.signal },
      { spawn: process.spawn, getPortEndpoint: endpointOf(bridge.port) },
    );
    const turn = await session.doPromptTurn({
      prompt: "go on",
      skills: [],
      emit: (): void => {},
      abortSignal: run.signal,
    } as never);
    run.abort(new Error("stopped by the user"));

    await expect(turn.done).rejects.toThrow("stopped by the user");
    expect(await session.doStop()).toMatchObject({ type: "resume-session" });
    expect(got).toEqual(["start", "abort", "stop"]);
  });

  it.each([
    [0, undefined],
    [1, "was not saved: the bridge ended with 1"],
  ])(
    "tells by its exit with %p whether it saved when the connection drops first",
    async (exitCode, message) => {
      await using bridge = standInBridge((socket, type, server) => {
        if (type !== "stop") return;
        void server.stop(true);
        socket.terminate();
        process.exit(exitCode);
      });
      const process = bridgeProcess(() => {});
      const session = await startSession(
        {},
        { spawn: process.spawn, getPortEndpoint: endpointOf(bridge.port) },
      );
      const failure = await session.doStop().then(
        () => undefined,
        (error: Error) => error.message,
      );

      if (message) expect(failure).toContain(message);
      else expect(failure).toBeUndefined();
    },
  );

  it("counts as saved when the look at its exit fails after that", async () => {
    await using bridge = standInBridge((socket, type) => {
      if (type === "stop")
        socket.send(JSON.stringify({ type: "bridge-stop", data: {} }));
    });
    const { spawn } = bridgeProcess(() => {});
    const session = await startSession(
      {},
      {
        spawn: async (options: object) => ({
          ...(await spawn(options)),
          wait: () => Promise.reject(new Error("the host did not answer")),
        }),
        getPortEndpoint: endpointOf(bridge.port),
      },
    );

    expect(await session.doStop()).toMatchObject({ type: "resume-session" });
  });

  it("fails to stop, and nothing else, when the bridge died during the turn", async () => {
    await using bridge = standInBridge((socket, type, server) => {
      if (type !== "start") return;
      void server.stop(true);
      socket.terminate();
      process.exit(137);
    });
    const process = bridgeProcess(() => {});
    const session = await startSession(
      {},
      { spawn: process.spawn, getPortEndpoint: endpointOf(bridge.port) },
      { reconnect: { maxElapsedMs: 200 } },
    );
    const turn = await session.doPromptTurn({
      prompt: "go on",
      skills: [],
      emit: (): void => {},
    } as never);

    await expect(turn.done).rejects.toThrow("closed before the turn finished");
    // Bun fails a test on a rejection nobody listens to.
    await expect(session.doStop()).rejects.toThrow("channel is closed");
    await Bun.sleep(10);
  });

  it("is ended before a start that fails after its launch does", async () => {
    let killed = false;
    const process = bridgeProcess(() => {
      killed = true;
    });
    const started = startSession(
      {},
      {
        spawn: process.spawn,
        getPortEndpoint: () => Promise.reject(new Error("no address")),
      },
    );

    await expect(started).rejects.toThrow("no address");
    expect(killed).toBe(true);
  });
});

// The bridge itself on stand-in libraries, whose turns run `command` and note their input.
// skip: needs setsid and /proc, which macOS does not have.
describe.skipIf(!Bun.which("setsid"))("the real Deep Agents bridge", () => {
  it.each([
    ["ends with a turn that was cut off", "aborted", false, false],
    [
      "ends with a cut off turn of a bridge it picked up",
      "aborted",
      true,
      false,
    ],
    [
      "ends even when saving the chat fails on a picked up bridge",
      "aborted",
      true,
      true,
    ],
    ["ends with a turn that core gave up", "running", false, false],
    ["goes on after a turn that ended by itself", "ended", false, false],
  ])("a command it runs %s", async (_what, turnState, isPickedUp, failSave) => {
    const isStopped = turnState !== "ended";
    await using machine = await realBridge(
      `timeout 60 sh -c 'until [ -e stopped ]; do sleep 0.01; done; touch finished' & cat /proc/$!/stat > child.pid; touch running; ${isStopped ? "sleep 60" : "true"}`,
    );
    const run = new AbortController();
    let session = await machine.start({ abortSignal: run.signal });
    if (isPickedUp) {
      session = await machine.start({
        abortSignal: run.signal,
        resumeFrom: await session.doDetach(),
      });
    }
    const turn = await session.doPromptTurn({
      prompt: "go on",
      skills: [],
      emit: (): void => {},
      abortSignal: run.signal,
    } as never);
    const ended = Promise.allSettled([turn.done]);
    await until(() => Bun.file(`${machine.home}/running`).exists());
    if (turnState === "aborted") run.abort(new Error("stopped by the user"));
    if (turnState !== "running") await ended;
    if (failSave) await machine.blockCheckpointSave();
    // Its reply comes after core saw it exit.
    if (!isPickedUp) machine.holdReplies();
    if (failSave) {
      await expect(session.doStop()).rejects.toThrow("was not saved");
    } else {
      await session.doStop();
    }
    await Bun.write(`${machine.home}/stopped`, "");
    const isFinished = (): Promise<boolean> =>
      Bun.file(`${machine.home}/finished`).exists();
    await (isStopped ? Bun.sleep(300) : until(isFinished));

    expect(await isFinished()).toBe(!isStopped);
    expect(machine.launches()).toBe(1);
    expect(await machine.hasSavedChat()).toBe(!failSave);
  });

  it("has the skills read again on every turn", async () => {
    await using machine = await realBridge("true");
    for (const prompt of ["one", "two"]) {
      const session = await machine.start({});
      const turn = await session.doPromptTurn({
        prompt: prompt,
        skills: [{ name: "alpha", description: "one", content: "one" }],
        emit: (): void => {},
      } as never);
      await turn.done;
      await session.doStop();
    }
    const inputs = await Bun.file(`${machine.home}/inputs`).text();

    expect(
      inputs
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual(
      ["one", "two"].map((prompt) => ({
        messages: [{ role: "user", content: prompt }],
        skillsMetadata: null,
      })),
    );
  });
});

const LIBRARIES = [
  "@langchain/anthropic",
  "@langchain/core",
  "@langchain/langgraph",
  "@langchain/mcp-adapters",
  "@vscode/ripgrep",
  "deepagents",
  "langchain",
  "zod",
];
// In place of each of LIBRARIES.
const LIBRARY = `import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
class Unused {}
export { Unused as AIMessage, Unused as ChatAnthropic, Unused as Command, Unused as CompositeBackend, Unused as FilesystemBackend, Unused as LocalShellBackend, Unused as MultiServerMCPClient, Unused as Overwrite, Unused as StateBackend, Unused as ToolMessage, Unused as z };
export class MemorySaver { storage = {}; writes = {}; }
export const rgPath = "rg";
const none = () => ({});
export { none as createMemoryMiddleware, none as createMiddleware, none as createSkillsMiddleware, none as tool, none as toolStrategy };
export const createDeepAgent = () => ({
  getState: async () => ({}),
  streamEvents: async (input, { signal }) => {
    appendFileSync(process.env.HOME + "/inputs", JSON.stringify(input) + "\\n");
    const command = spawn(process.env.COMMAND, { shell: true, cwd: process.env.HOME, stdio: "ignore" });
    await new Promise((resolve, reject) => {
      command.on("exit", resolve);
      signal.addEventListener("abort", () => reject(signal.reason));
    });
    return (async function* () {})();
  },
});
`;

type BridgeSocket = Bun.ServerWebSocket<undefined>;
type BridgeServer = Bun.Server<undefined>;
type DeepAgents = ReturnType<typeof createDeepAgents>;

// A bridge's process: ready at once, and killed when its launch signal fires, as a driver does it.
function bridgeProcess(onKill: () => void): {
  exit: (exitCode?: number) => void;
  spawn: (options: { abortSignal?: AbortSignal }) => Promise<object>;
} {
  const ended = Promise.withResolvers<{ exitCode: number }>();
  const kill = (): void => {
    onKill();
    ended.resolve({ exitCode: 143 });
  };

  return {
    exit: (exitCode = 0): void => ended.resolve({ exitCode: exitCode }),
    spawn: async ({ abortSignal }) => {
      abortSignal?.addEventListener("abort", kill);

      return {
        stdout: new Response('{"type":"bridge-ready","port":4321}\n').body,
        stderr: new Response("").body,
        wait: () => ended.promise,
        kill: async (): Promise<void> => {
          await Bun.sleep(20);
          kill();
        },
      };
    },
  };
}

interface RealBridge extends AsyncDisposable {
  blockCheckpointSave: () => Promise<void>;
  hasSavedChat: () => Promise<boolean>;
  holdReplies: () => void;
  home: string;
  launches: () => number;
  start: (options: StartOptions) => ReturnType<DeepAgents["doStart"]>;
}

type StartOptions = Partial<Parameters<DeepAgents["doStart"]>[0]>;

/** A machine whose bridge is the adapter's own, and whose turns run `command`. */
async function realBridge(command: string): Promise<RealBridge> {
  const home = await mkdtemp(join(tmpdir(), "deepagents-bridge-"));
  const root = `${home}/.ai-sdk-harness/.harness-bootstrap/deepagents`;
  const adapter = dirname(
    Bun.resolveSync("@ai-sdk/harness-deepagents", import.meta.dir),
  );
  await Bun.write(
    `${root}/bridge.mjs`,
    Bun.file(`${adapter}/bridge/index.mjs`),
  );
  for (const name of LIBRARIES) {
    await Bun.write(
      `${root}/node_modules/${name}/package.json`,
      '{"type":"module","exports":{".":"./index.js","./*":"./index.js"}}',
    );
    await Bun.write(`${root}/node_modules/${name}/index.js`, LIBRARY);
  }
  const utils = Bun.resolveSync("@ai-sdk/harness/utils", adapter);
  await symlink(
    dirname(Bun.resolveSync("ws/package.json", dirname(utils))),
    `${root}/node_modules/ws`,
  );
  const env = { COMMAND: command, HOME: home };
  const started: HarnessShellProcess[] = [];
  let held: Promise<unknown> = Promise.resolve();
  let port = 0;
  const relay = createServer((core) => {
    const bridge = connect(port, "127.0.0.1");
    core.pipe(bridge);
    bridge.on("data", (data) => void held.then(() => core.write(data)));
    bridge.on("close", () => void held.then(() => core.end()));
    for (const socket of [core, bridge]) socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
  const relayPort = (relay.address() as AddressInfo).port;
  const id = crypto.randomUUID();

  return {
    home: home,
    // A directory at the checkpoint path makes rename fail with EISDIR, even as root.
    blockCheckpointSave: async (): Promise<void> => {
      const result = await shell(
        `for dir in ${home}/.ai-sdk-harness/.agent-runs/*/bridge; do mkdir -p "$dir/conversation.checkpoint"; done`,
      );
      if (result.exitCode !== 0) {
        throw new Error(`failed to block checkpoint save: ${result.stderr}`);
      }
    },
    hasSavedChat: async () =>
      (
        await shell(
          `test -f ${home}/.ai-sdk-harness/.agent-runs/*/bridge/conversation.checkpoint`,
        )
      ).exitCode === 0,
    holdReplies: (): void => {
      held = started.at(-1)!.wait();
    },
    launches: () => started.length,
    start: async (options) => {
      if (!options.resumeFrom) port = await freePort();

      return startSession(options, {
        id: id,
        ports: [port],
        getPortEndpoint: endpointOf(relayPort),
        run: ({ command: line }: { command: string }) => shell(line, env),
        readTextFile: async (file: { path: string }) => {
          const text = Bun.file(file.path);

          return (await text.exists()) ? text.text() : null;
        },
        writeTextFile: async (file: { path: string; content: string }) => {
          await Bun.write(file.path, file.content);
        },
        spawn: async (options: { command: string; env: typeof env }) => {
          const process = await HarnessShellProcess.start({
            command: options.command,
            env: { ...options.env, ...env },
            executor: { exec: (line, given) => shell(line, given?.env) },
            workingDirectory: home,
          });
          started.push(process);

          return process;
        },
      });
    },
    [Symbol.asyncDispose]: async (): Promise<void> => {
      await Bun.write(`${home}/stopped`, "").catch(() => {});
      await Promise.allSettled(started.map((process) => process.kill()));
      const pidText = await Bun.file(`${home}/child.pid`)
        .text()
        .catch(() => "");
      const original = pidText.split(" ");
      const pid = original[0];
      const childPid = Number(pid);
      if (Number.isInteger(childPid) && childPid > 0) {
        const current = await Bun.file(`/proc/${childPid}/stat`)
          .text()
          .catch(() => "");
        const fields = current.split(" ");
        if (
          fields[4] === pid &&
          fields[5] === original[5] &&
          fields[21] === original[21]
        ) {
          try {
            process.kill(-childPid, "SIGKILL");
          } catch {}
        }
        for (let i = 0; i < 50; i++) {
          try {
            process.kill(-childPid, 0);
            await Bun.sleep(10);
          } catch {
            break;
          }
        }
      }
      relay.close();
      await rm(home, { recursive: true, force: true });
    },
  };
}

// Answers the login, then hands every message to `onMessage`.
function standInBridge(
  onMessage: (
    socket: BridgeSocket,
    type: string,
    server: BridgeServer,
  ) => void | Promise<void>,
): BridgeServer {
  let authenticated = false;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request, self) =>
      self.upgrade(request) ? undefined : new Response(null, { status: 400 }),
    websocket: {
      open: (socket): void => {
        socket.send(
          JSON.stringify({
            type: "bridge-auth-challenge",
            challenge: "0".repeat(64),
          }),
        );
      },
      message: async (socket, message): Promise<void> => {
        if (!authenticated) {
          authenticated = true;
          socket.send(
            JSON.stringify({ type: "bridge-hello", state: "done", lastSeq: 0 }),
          );
        } else {
          const { type } = JSON.parse(String(message)) as { type: string };
          await onMessage(socket, type, server);
        }
      },
    },
  });

  return server;
}

/** With `resumeFrom` it picks a running bridge up, without it starts `process`. */
function startSession(
  options: Partial<Parameters<DeepAgents["doStart"]>[0]>,
  sandbox: object,
  settings: Parameters<typeof createDeepAgents>[0] = {},
): ReturnType<DeepAgents["doStart"]> {
  return createDeepAgents(settings).doStart({
    sessionId: "session-1",
    sessionWorkDir: "/workspace",
    sandboxSession: {
      id: crypto.randomUUID(),
      ports: [4321],
      run: async () => ({ exitCode: 0, stdout: "/root", stderr: "" }),
      readTextFile: async () => null,
      writeTextFile: async () => {},
      ...sandbox,
    },
    ...options,
  } as never);
}

/** What a turn saved while its bridge went on at `port`. */
function rowOf(port: number | undefined): never {
  return {
    type: "resume-session",
    harnessId: "deepagents",
    specificationVersion: "harness-v1",
    data: {
      bridge: {
        port: port,
        lastSeenEventId: 0,
        privateKey: generateKeyPairSync("ed25519")
          .privateKey.export({ type: "pkcs8", format: "der" })
          .toString("base64url"),
      },
    },
  } as never;
}

async function stopPickedUpSession(
  onStop: (socket: BridgeSocket, server: BridgeServer) => void | Promise<void>,
): Promise<{ at: number; error?: unknown }> {
  await using bridge = standInBridge((socket, _type, server) =>
    onStop(socket, server),
  );
  const session = await startSession(
    {
      resumeFrom: rowOf(bridge.port),
    },
    { getPortEndpoint: endpointOf(bridge.port) },
    { reconnect: { maxElapsedMs: 200 } },
  );
  const error = await session.doStop().then(
    () => undefined,
    (failure: unknown) => failure,
  );

  return { at: performance.now(), error: error };
}

async function shell(
  command: string,
  env: Record<string, string> = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const result = await Bun.$`bash -c ${command}`
    .env({ ...process.env, ...env })
    .quiet()
    .nothrow();

  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

async function until(isDone: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (await isDone()) return;
    await Bun.sleep(10);
  }
  throw new Error("Not done within 3 seconds");
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));

  return port;
}

function endpointOf(port: number | undefined) {
  return async (): Promise<{ url: string }> => ({
    url: `ws://127.0.0.1:${port}`,
  });
}
