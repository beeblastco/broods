import { afterEach, expect, test } from "bun:test";
import type { StopRunResult } from "../src/types.ts";
import { runCliProcess } from "./fixtures/run-cli.ts";

let server: ReturnType<typeof Bun.serve> | undefined;

afterEach(async (): Promise<void> => {
  await server?.stop(true);
});

test("runs stop sends the run on a stage ticket and says whether anything stopped", async (): Promise<void> => {
  const stops: { body: unknown; token: string | null }[] = [];
  let answer: StopRunResult = {
    runId: "run_1",
    stopping: true,
    status: "processing",
  };
  server = Bun.serve({
    port: 0,
    fetch: async (request): Promise<Response> => {
      const { pathname } = new URL(request.url);
      if (pathname === "/v1/account/stage-session")
        return Response.json({ token: "bdts_ticket" });
      if (pathname.endsWith("/manifest"))
        return Response.json({
          manifest: { version: 1, project: "app", stage: "dev", resources: [] },
          ids: { agents: { support: "agent_1" } },
          revision: 1,
        });
      if (pathname !== "/v1/runs/stop")
        return new Response("not found", { status: 404 });
      stops.push({
        body: await request.json(),
        token: request.headers.get("authorization"),
      });

      return Response.json(answer);
    },
  });
  const stop = async (...args: string[]): Promise<string> => {
    const { stdout } = await runCliProcess(["runs", "stop", ...args], {
      env: {
        PATH: process.env.PATH ?? "",
        BROODS_TOKEN: "bcli_test",
        BROODS_BASE_URL: `http://127.0.0.1:${server?.port}`,
        BROODS_PROJECT: "app",
        BROODS_STAGE: "dev",
      },
    });

    return stdout.trim();
  };

  const runId = `run_${"a".repeat(32)}`;
  expect(await stop("run_1")).toBe("Stopping at the next model step.");
  answer = { ...answer, stopping: false, status: "queued" };
  expect(await stop("slack:evt-1", "--agent", "support")).toContain(
    "Not stopped: the run is still queued",
  );
  expect(await stop("run_custom", "--agent", "support")).toContain(
    "Not stopped: the run is still queued",
  );
  expect(await stop(runId, "--agent", "support")).toContain(
    "Not stopped: the run is still queued",
  );
  answer = { ...answer, status: "processing", joinedRunId: "run_2" };
  expect(await stop("run_1")).toContain("Stop that run instead");
  expect(JSON.parse(await stop("run_1", "--json"))).toEqual(answer);
  expect(stops).toEqual(
    [
      { runId: "run_1" },
      { agentId: "agent_1", eventId: "slack:evt-1" },
      { agentId: "agent_1", eventId: "run_custom" },
      { runId: runId },
      { runId: "run_1" },
      { runId: "run_1" },
    ].map((body): object => ({ body: body, token: "Bearer bdts_ticket" })),
  );
});
