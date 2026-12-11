import { afterEach, expect, test } from "bun:test";

const CLI = new URL("../src/cli/index.ts", import.meta.url).pathname;

const STAGES = [
  {
    id: "stg_dev",
    name: "Development",
    kind: "development",
    isDefault: true,
    agentCount: 1,
    variableCount: 0,
    updatedAt: 1,
  },
  {
    id: "stg_staging",
    name: "staging",
    kind: "custom",
    isDefault: false,
    agentCount: 1,
    variableCount: 2,
    updatedAt: 2,
  },
];

const servers: Array<{ stop: () => void }> = [];

afterEach((): void => {
  for (const server of servers.splice(0)) server.stop();
});

function serveBackend(): { baseUrl: string; deletes: string[] } {
  const deletes: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: (request): Response => {
      const url = new URL(request.url);
      if (url.pathname !== "/v1/account/stages") {
        return new Response("not found", { status: 404 });
      }
      if (request.method !== "DELETE") return Response.json({ stages: STAGES });
      const stageId = url.searchParams.get("stageId") ?? "";
      deletes.push(stageId);

      return stageId === "stg_dev"
        ? Response.json(
            { error: "The default stage cannot be deleted." },
            { status: 409 },
          )
        : Response.json({ deleted: STAGES[1] });
    },
  });
  servers.push(server);

  return { baseUrl: `http://127.0.0.1:${server.port}`, deletes: deletes };
}

async function runStageDelete(
  baseUrl: string,
  args: string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn({
    cmd: [process.execPath, CLI, "stage", "delete", ...args],
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      BROODS_TOKEN: "tok",
      BROODS_BASE_URL: baseUrl,
      BROODS_PROJECT: "demo-app",
      NO_COLOR: "1",
    },
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);

  return { exitCode: exitCode, stdout: stdout, stderr: stderr };
}

test("stage delete --yes deletes the named stage by its id", async (): Promise<void> => {
  const { baseUrl, deletes } = serveBackend();

  const result = await runStageDelete(baseUrl, ["STAGING", "--yes"]);

  expect(result.exitCode).toBe(0);
  expect(deletes).toEqual(["stg_staging"]);
  expect(result.stdout).toContain("Deleted stage staging");
});

test("stage delete without --yes and without a terminal deletes nothing", async (): Promise<void> => {
  const { baseUrl, deletes } = serveBackend();

  const result = await runStageDelete(baseUrl, ["staging"]);

  expect(deletes).toEqual([]);
  expect(result.stdout).toContain("Left it alone");
});

test("stage delete reports the server's refusal of the default stage", async (): Promise<void> => {
  const { baseUrl, deletes } = serveBackend();

  const result = await runStageDelete(baseUrl, ["development", "--yes"]);

  expect(result.exitCode).not.toBe(0);
  expect(deletes).toEqual(["stg_dev"]);
  expect(result.stderr).toContain("The default stage cannot be deleted.");
});

test("stage delete names the existing stages when the name is unknown", async (): Promise<void> => {
  const { baseUrl, deletes } = serveBackend();

  const result = await runStageDelete(baseUrl, ["nope", "--yes"]);

  expect(result.exitCode).not.toBe(0);
  expect(deletes).toEqual([]);
  expect(result.stderr).toContain("Existing: Development, staging");
});
