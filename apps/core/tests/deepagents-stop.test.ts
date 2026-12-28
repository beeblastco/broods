import { createDeepAgents } from "@ai-sdk/harness-deepagents";
import { describe, expect, it } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HarnessShellProcess } from "../src/harness/sandbox/harness-shell-process.ts";

// The patched adapter against a stand-in bridge.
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

  it.each([
    ["ends with a turn that was cut off", true],
    ["goes on after a turn that ended by itself", false],
  ])("a command it runs %s", async (_what, isStopped) => {
    const dir = await mkdtemp(join(tmpdir(), "deepagents-stop-"));
    const run = new AbortController();
    try {
      await using bridge = standInBridge(async (socket, type) => {
        if (type === "start" && !isStopped)
          socket.send(JSON.stringify(FINISHED_TURN));
        if (type !== "stop") return;
        await Bun.write(`${dir}/saved`, "");
        socket.send(JSON.stringify({ type: "bridge-stop", data: {} }));
      });
      let savedAtKill: boolean | undefined;
      const session = await startSession(
        { abortSignal: run.signal },
        {
          spawn: async () => {
            const process = await HarnessShellProcess.start({
              executor: { exec: shell },
              command: `until_there() { for i in $(seq 500); do [ -e $1 ] && return; sleep 0.01; done; false; }; (until_there stopped && touch finished) & echo '{"type":"bridge-ready","port":4321}'; until_there saved`,
              workingDirectory: dir,
            });
            const kill = process.kill.bind(process);
            process.kill = async (): Promise<void> => {
              savedAtKill ??= await Bun.file(`${dir}/saved`).exists();
              await kill();
            };

            return process;
          },
          getPortEndpoint: endpointOf(bridge.port),
        },
      );
      const turn = await session.doPromptTurn({
        prompt: "go on",
        skills: [],
        emit: (): void => {},
        abortSignal: run.signal,
      } as never);
      if (isStopped) run.abort(new Error("stopped by the user"));
      await Promise.allSettled([turn.done]);
      await session.doStop();
      await Bun.write(`${dir}/stopped`, "");
      await Bun.sleep(300);

      expect(await Bun.file(`${dir}/finished`).exists()).toBe(!isStopped);
      expect(savedAtKill).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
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

const FINISHED_TURN = {
  type: "finish",
  finishReason: { unified: "stop" },
  totalUsage: { inputTokens: {}, outputTokens: {} },
};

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
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const result = await Bun.$`bash -c ${command}`.quiet().nothrow();

  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function endpointOf(port: number | undefined) {
  return async (): Promise<{ url: string }> => ({
    url: `ws://127.0.0.1:${port}`,
  });
}
