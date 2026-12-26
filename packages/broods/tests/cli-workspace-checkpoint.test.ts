import { afterEach, expect, test } from "bun:test";

const CLI = new URL("../src/cli/index.ts", import.meta.url).pathname;
const OWN_BUCKET =
  "Checkpoints are not available on a workspace in your own bucket";

const servers: Array<{ stop: () => void }> = [];

afterEach((): void => {
  for (const server of servers.splice(0)) server.stop();
});

// The config plane's workspace and checkpoint routes, recording each call.
function serveBackend(): { baseUrl: string; calls: string[] } {
  const calls: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (request): Promise<Response> => {
      const url = new URL(request.url);
      const body = request.method === "POST" ? await request.text() : "";
      calls.push(
        `${request.method} ${url.pathname}${url.search} ${body}`.trim(),
      );
      if (url.pathname === "/v1/workspaces")
        return Response.json({
          workspaces: [
            { workspaceId: "ws_docs", name: "docs" },
            { workspaceId: "ws_byo", name: "byo" },
          ],
        });
      if (url.pathname.startsWith("/v1/workspaces/ws_byo/"))
        return Response.json({ error: OWN_BUCKET }, { status: 409 });
      const leaf = url.pathname.replace("/v1/workspaces/ws_docs/", "");
      if (leaf === "checkpoints" && request.method === "GET")
        return Response.json({
          checkpoints: [
            { name: "before-merge", createdAt: "2026-12-12T10:00:00Z" },
          ],
          writers: 2,
        });
      if (leaf === "checkpoints")
        return Response.json(
          {
            checkpoint: {
              name: "before-deploy",
              createdAt: "2026-12-12T11:00:00Z",
            },
          },
          { status: 201 },
        );
      if (leaf === "checkpoints/before-merge/changes")
        return Response.json({
          changes: [
            { path: "src", change: "changed", kind: "dir" },
            { path: "src/rank.ts", change: "added", kind: "file" },
            { path: "notes/old.md", change: "removed", kind: "file" },
            {
              path: "docs",
              change: "renamed",
              from: "manual",
              kind: "dir",
            },
          ],
          truncated: false,
        });
      if (leaf === "checkpoints/before-merge/fork")
        return Response.json(
          {
            workspace: { workspaceId: "ws_try", name: "docs-try" },
            forkedFrom: { workspaceId: "ws_docs", checkpoint: "before-merge" },
          },
          { status: 201 },
        );
      if (leaf === "checkpoints/before-merge/restore")
        return Response.json({
          restored: "before-merge",
          savedAs: "before-restore-20261212-110000",
        });

      return Response.json({ deleted: true });
    },
  });
  servers.push(server);

  return { baseUrl: `http://127.0.0.1:${server.port}`, calls: calls };
}

async function runWorkspace(
  baseUrl: string,
  args: string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn({
    cmd: [process.execPath, CLI, "workspace", ...args],
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      BROODS_TOKEN: "tok",
      BROODS_BASE_URL: baseUrl,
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

test("list and create find the workspace by name and hit its checkpoints", async (): Promise<void> => {
  const { baseUrl, calls } = serveBackend();

  const listed = await runWorkspace(baseUrl, ["checkpoint", "list", "docs"]);
  const created = await runWorkspace(baseUrl, [
    "checkpoint",
    "create",
    "ws_docs",
    "before-deploy",
  ]);

  expect(listed.exitCode).toBe(0);
  expect(listed.stdout).toContain("2 writer(s) on live");
  expect(listed.stdout).toContain("before-merge");
  expect(created.stdout).toContain("Created checkpoint before-deploy");
  expect(calls).toContain("GET /v1/workspaces/ws_docs/checkpoints");
  expect(calls).toContain(
    'POST /v1/workspaces/ws_docs/checkpoints {"name":"before-deploy"}',
  );
});

test("changes prints A, M and D per file and passes --to", async (): Promise<void> => {
  const { baseUrl, calls } = serveBackend();

  const result = await runWorkspace(baseUrl, [
    "checkpoint",
    "changes",
    "docs",
    "before-merge",
    "--to",
    "v2",
    "--folder",
    "agent/fs-1",
  ]);

  expect(result.exitCode).toBe(0);
  expect(result.stdout.trim().split("\n")).toEqual([
    "A src/rank.ts",
    "D notes/old.md",
    "R manual -> docs",
  ]);
  expect(calls).toContain(
    "GET /v1/workspaces/ws_docs/checkpoints/before-merge/changes?to=v2&folder=agent%2Ffs-1",
  );
});

test("restore and delete need --yes without a terminal", async (): Promise<void> => {
  const { baseUrl, calls } = serveBackend();

  const unconfirmed = await runWorkspace(baseUrl, [
    "checkpoint",
    "restore",
    "docs",
    "before-merge",
  ]);
  const restored = await runWorkspace(baseUrl, [
    "checkpoint",
    "restore",
    "docs",
    "before-merge",
    "--yes",
  ]);
  const deleted = await runWorkspace(baseUrl, [
    "checkpoint",
    "delete",
    "docs",
    "before-merge",
    "--yes",
  ]);

  expect(unconfirmed.exitCode).toBe(1);
  expect(unconfirmed.stderr).toContain("Pass --yes");
  expect(restored.stdout).toContain(
    "The files before it are checkpoint before-restore-20261212-110000",
  );
  expect(deleted.stdout).toContain("Deleted checkpoint before-merge");
  expect(
    calls.filter((call): boolean => call.includes("/restore")),
  ).toHaveLength(1);
  expect(calls).toContain(
    "DELETE /v1/workspaces/ws_docs/checkpoints/before-merge",
  );
});

test("a workspace in its own bucket reports the server's 409", async (): Promise<void> => {
  const { baseUrl } = serveBackend();

  const result = await runWorkspace(baseUrl, ["checkpoint", "list", "byo"]);

  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toContain("409");
  expect(result.stderr).toContain(OWN_BUCKET);
});

test("fork posts the new name to the checkpoint's fork path and names the new workspace", async (): Promise<void> => {
  const { baseUrl, calls } = serveBackend();

  const forked = await runWorkspace(baseUrl, [
    "fork",
    "docs",
    "before-merge",
    "docs-try",
  ]);

  expect(forked.exitCode).toBe(0);
  expect(forked.stdout).toContain(
    "Forked docs at before-merge as docs-try (ws_try)",
  );
  expect(calls).toContain(
    'POST /v1/workspaces/ws_docs/checkpoints/before-merge/fork {"name":"docs-try"}',
  );
});
