import { afterEach, expect, test } from "bun:test";
import { runCliProcess } from "./fixtures/run-cli.ts";

const servers: Array<{ stop: () => void }> = [];

afterEach((): void => {
  for (const server of servers.splice(0)) server.stop();
});

// The config plane's workspace, file, download and sandbox routes over one in-memory file.
function serveBackend(): { baseUrl: string; calls: string[] } {
  const calls: string[] = [];
  const files = new Map<string, string>();
  const server = Bun.serve({
    port: 0,
    fetch: async (request): Promise<Response> => {
      const url = new URL(request.url);
      const body = request.method === "GET" ? "" : await request.text();
      calls.push(`${request.method} ${url.pathname}${url.search}`);
      const route = `${request.method} ${url.pathname}`;
      if (route === "GET /v1/workspaces")
        return Response.json({
          workspaces: [{ workspaceId: "ws_docs", name: "docs" }],
        });
      if (route === "POST /v1/workspaces")
        return Response.json(
          {
            workspaceId: "ws_new",
            ...(JSON.parse(body) as { name: string }),
          },
          { status: 201 },
        );
      if (route === "POST /v1/workspaces/ws_docs/files") {
        const upload = JSON.parse(body) as {
          path: string;
          contentBase64: string;
        };
        files.set(
          upload.path,
          Buffer.from(upload.contentBase64, "base64").toString(),
        );

        return Response.json(
          { file: { path: upload.path, name: upload.path, isFolder: false } },
          { status: 201 },
        );
      }
      if (route === "POST /v1/workspaces/ws_docs/download-links") {
        const { path } = JSON.parse(body) as { path: string };
        if (!files.has(path))
          return Response.json({ error: "not found" }, { status: 404 });

        return Response.json({
          downloadPath: `/v1/downloads/${encodeURIComponent(path)}`,
          path: path,
          expiresInSeconds: 60,
        });
      }
      if (url.pathname.startsWith("/v1/downloads/"))
        return new Response(
          files.get(decodeURIComponent(url.pathname.slice(14))) ?? "",
        );
      if (route === "DELETE /v1/workspaces/ws_docs")
        return Response.json({ deleted: true });
      if (
        route === "GET /v1/sandboxes" &&
        url.searchParams.get("view") === "instances"
      )
        return Response.json({
          instances:
            url.searchParams.get("stage") === "empty"
              ? []
              : [
                  {
                    instanceId: "one",
                    name: "box",
                    provider: "lambda",
                    status: "running",
                    sandboxId: "sb_1",
                    reservationKey: "key1",
                  },
                  {
                    instanceId: "two",
                    name: "temp",
                    provider: "lambda",
                    status: "running",
                    ephemeral: true,
                  },
                ],
        });
      if (route === "GET /v1/sandboxes")
        return Response.json({
          sandboxes: [
            {
              sandboxId: "sb_1",
              name: "box",
              config: { provider: "daytona" },
            },
          ],
        });
      if (route === "POST /v1/sandboxes/sb_1/suspend")
        return Response.json({ status: "suspended" });

      return Response.json({ error: "unexpected" }, { status: 500 });
    },
  });
  servers.push(server);

  return { baseUrl: `http://127.0.0.1:${server.port}`, calls: calls };
}

async function runCli(
  baseUrl: string,
  args: string[],
  stdin?: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return await runCliProcess(args, {
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      BROODS_TOKEN: "tok",
      BROODS_BASE_URL: baseUrl,
      NO_COLOR: "1",
    },
  });
}

test("create, put from stdin, cat, link and delete a workspace by name", async (): Promise<void> => {
  const { baseUrl, calls } = serveBackend();

  const created = await runCli(baseUrl, ["workspace", "create", "notes"]);
  const put = await runCli(
    baseUrl,
    ["workspace", "put", "docs", "a/hello.txt"],
    "hi there\n",
  );
  const cat = await runCli(baseUrl, [
    "workspace",
    "cat",
    "docs",
    "a/hello.txt",
  ]);
  const link = await runCli(baseUrl, [
    "workspace",
    "link",
    "docs",
    "a/hello.txt",
    "--output",
    "text",
  ]);
  const deleted = await runCli(baseUrl, [
    "workspace",
    "delete",
    "docs",
    "--yes",
  ]);

  expect(JSON.parse(created.stdout)).toMatchObject({
    workspaceId: "ws_new",
    name: "notes",
  });
  expect(put.exitCode).toBe(0);
  expect(cat.stdout).toBe("hi there\n");
  expect(await (await fetch(link.stdout.trim())).text()).toBe("hi there\n");
  expect(JSON.parse(deleted.stdout)).toEqual({
    deleted: true,
    workspaceId: "ws_docs",
  });
  expect(calls).toContain("DELETE /v1/workspaces/ws_docs");
});

test("a missing file is an error, not empty output", async (): Promise<void> => {
  const { baseUrl } = serveBackend();

  const cat = await runCli(baseUrl, ["workspace", "cat", "docs", "nope.txt"]);

  expect(cat.exitCode).not.toBe(0);
  expect(cat.stderr).toContain("No file nope.txt");
});

test("instance text labels keys and read-only rows", async (): Promise<void> => {
  const { baseUrl } = serveBackend();
  const args = [
    "sandbox",
    "instances",
    "--output",
    "text",
    "--project",
    "demo",
    "--stage",
  ];
  const live = await runCli(baseUrl, [...args, "dev"]);
  expect(live.stdout).toContain("instance=one  sandbox=sb_1  key=key1");
  expect(live.stdout).toContain("instance=two  read-only");
  expect((await runCli(baseUrl, [...args, "empty"])).stdout).toContain(
    "No sandbox instances in this stage.",
  );
});

test("sandbox verbs print JSON when piped and text on request", async (): Promise<void> => {
  const { baseUrl } = serveBackend();

  const listed = await runCli(baseUrl, ["sandbox", "list"]);
  const suspended = await runCli(baseUrl, [
    "sandbox",
    "suspend",
    "box",
    "--key",
    "conv-1",
    "--output",
    "text",
  ]);
  const keyless = await runCli(baseUrl, ["sandbox", "resume", "box"]);

  expect(JSON.parse(listed.stdout).sandboxes[0].sandboxId).toBe("sb_1");
  expect(suspended.stdout.trim()).toBe("box conv-1: suspended");
  expect(keyless.exitCode).not.toBe(0);
  expect(keyless.stderr).toContain("Missing --key");
});

test("sandbox takes ls and rm like the other commands", async (): Promise<void> => {
  const { baseUrl, calls } = serveBackend();

  const listed = await runCli(baseUrl, ["sandbox", "ls"]);
  const removed = await runCli(baseUrl, ["sandbox", "rm", "box"]);

  expect(JSON.parse(listed.stdout).sandboxes[0].sandboxId).toBe("sb_1");
  expect(removed.stderr).toContain("Pass --yes");
  expect(calls).not.toContain("DELETE /v1/sandboxes/sb_1");
});

test("a bad --output is refused before anything changes", async (): Promise<void> => {
  const { baseUrl, calls } = serveBackend();

  const created = await runCli(baseUrl, [
    "workspace",
    "create",
    "notes",
    "--output",
    "yaml",
  ]);
  const suspended = await runCli(baseUrl, [
    "sandbox",
    "suspend",
    "box",
    "--key",
    "conv-1",
    "--output",
    "yaml",
  ]);

  expect(created.stderr).toContain("--output takes json or text");
  expect(suspended.stderr).toContain("--output takes json or text");
  expect(calls).toEqual([]);
});

test("--verbose traces requests without the download token, --quiet drops notices", async (): Promise<void> => {
  const { baseUrl } = serveBackend();
  await runCli(baseUrl, ["workspace", "put", "docs", "x.txt"], "secret");

  const verbose = await runCli(baseUrl, [
    "--verbose",
    "workspace",
    "cat",
    "docs",
    "x.txt",
  ]);
  const quiet = await runCli(baseUrl, [
    "workspace",
    "delete",
    "docs",
    "--quiet",
  ]);

  expect(verbose.stdout).toBe("secret");
  expect(verbose.stderr).toContain(
    "POST " + baseUrl + "/v1/workspaces/ws_docs/download-links 200",
  );
  expect(verbose.stderr).toContain("/v1/downloads/… 200");
  expect(verbose.stderr).not.toContain("x.txt");
  expect(quiet.exitCode).toBe(1);
  expect(quiet.stderr).toContain("Pass --yes");
});

test("an option the command does not have stops it, before anything is deleted", async (): Promise<void> => {
  const { baseUrl, calls } = serveBackend();

  const refused = await runCli(baseUrl, [
    "workspace",
    "delete",
    "docs",
    "--",
    "--yes",
    "--dry-run",
  ]);

  expect(refused.exitCode).toBe(1);
  expect(refused.stderr).toContain("Unknown option --dry-run");
  expect(calls).toEqual([]);
});

test("bash completion offers commands, then the command's verbs", async (): Promise<void> => {
  const script = await runCli("http://127.0.0.1:1", ["completion", "bash"]);
  const complete = async (line: string): Promise<string> => {
    const words = line.split(" ");
    const proc = Bun.spawn({
      cmd: [
        "bash",
        "-c",
        `${script.stdout}\nCOMP_WORDS=(${words.join(" ")}); COMP_CWORD=${words.length - 1}; _broods; echo "\${COMPREPLY[*]}"`,
      ],
      stdout: "pipe",
    });

    return (await new Response(proc.stdout).text()).trim();
  };

  expect(await complete("broods work")).toBe("workspace");
  expect(await complete("broods sandbox s")).toBe("suspend snapshot");
  expect(await complete("broods machine n")).toBe("no-sleep");
  expect(await complete("broods deploy --verb")).toBe("--verbose");
});
