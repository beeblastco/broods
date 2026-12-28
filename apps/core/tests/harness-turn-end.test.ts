import { createDeepAgents } from "@ai-sdk/harness-deepagents";
import { createOpenCode } from "@ai-sdk/harness-opencode";
import { expect, it } from "bun:test";

type Adapter = Pick<ReturnType<typeof createDeepAgents>, "doStart">;

// Bun fails a test on a rejection nobody listens to.
it.each<[string, () => Adapter]>([
  ["Deep Agents", (): Adapter => createDeepAgents()],
  ["OpenCode", (): Adapter => createOpenCode() as Adapter],
])(
  "the end of a %s turn that never started is listened to",
  async (_name, create) => {
    await using bridge = standInBridge();
    const run = new AbortController();
    const session = await create().doStart({
      sessionId: "session-1",
      sessionWorkDir: "/workspace",
      abortSignal: run.signal,
      sandboxSession: {
        id: "machine-1",
        ports: [4321],
        getPortEndpoint: async () => ({ url: `ws://127.0.0.1:${bridge.port}` }),
        readTextFile: async () => null,
        run: async () => ({ exitCode: 0, stdout: "/root", stderr: "" }),
        spawn: async () => ({
          stdout: new Response('{"type":"bridge-ready","port":4321}\n').body,
          stderr: new Response("").body,
          wait: async () => ({ exitCode: 0 }),
          kill: async (): Promise<void> => {},
        }),
        writeTextFile: async (): Promise<void> => {},
      },
    } as never);
    await session.doDetach();
    const turn = session.doPromptTurn({
      prompt: "go on",
      skills: [],
      emit: (): void => {},
      abortSignal: run.signal,
    } as never);

    await expect(turn).rejects.toThrow("channel is closed");
    run.abort(new Error("the run ended"));
    await Bun.sleep(10);
  },
);

// Lets the adapter log in and says nothing after that.
function standInBridge(): Bun.Server<undefined> {
  let asked = false;

  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request, server) =>
      server.upgrade(request) ? undefined : new Response(null, { status: 400 }),
    websocket: {
      open: (socket): void => {
        const challenge = "0".repeat(64);
        socket.send(
          JSON.stringify({
            type: "bridge-auth-challenge",
            challenge: challenge,
          }),
        );
      },
      message: (socket): void => {
        if (asked) return;
        asked = true;
        socket.send(
          JSON.stringify({ type: "bridge-hello", state: "done", lastSeq: 0 }),
        );
      },
    },
  });
}
