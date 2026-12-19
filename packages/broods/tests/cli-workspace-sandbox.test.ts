import { afterEach, expect, test } from "bun:test";

const CLI = new URL("../src/cli/index.ts", import.meta.url).pathname;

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
      if (route === "GET /v1/workspaces" && url.searchParams.has("deleted"))
        return Response.json({
          workspaces: [
            { workspaceId: "ws_old", name: "old", deletedAt: "2026-12-01" },
          ],
        });
      if (route === "POST /v1/workspaces/ws_old/undelete")
        return Response.json({ workspaceId: "ws_old", name: "old" });
      if (route === "POST /v1/workspaces/ws_docs/relist")
        return Response.json({
          workspaceId: "ws_docs",
          name: "docs",
          config: {},
          status: {
            bytes: 5,
            inodes: 2,
            writers: 0,
            notMirroredCount: 1,
            notMirrored: [{ key: "a\u0001b", reason: "a control character" }],
            notImportedCount: 0,
            notImported: [],
          },
        });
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
      const filePath = url.searchParams.get("path") ?? "";
      if (route === "PUT /v1/workspaces/ws_docs/file") {
        files.set(filePath, body);

        return new Response(null, { headers: { ETag: '"v1"' } });
      }
      if (route === "POST /v1/workspaces/ws_docs/file") {
        files.set(filePath, (files.get(filePath) ?? "") + body);

        return new Response(null, { headers: { ETag: '"v2"' } });
      }
      if (route === "GET /v1/workspaces/ws_docs/file")
        return files.has(filePath)
          ? new Response(files.get(filePath))
          : Response.json({ error: "not found" }, { status: 404 });
      if (route === "DELETE /v1/workspaces/ws_docs/files") {
        const { paths } = JSON.parse(body) as { paths: string[] };

        return Response.json({
          results: paths.map((path): Record<string, unknown> =>
            files.delete(path)
              ? { path: path, deleted: true }
              : { path: path, deleted: false, error: "not found" },
          ),
        });
      }
      if (route === "POST /v1/workspaces/ws_docs/upload-links") {
        const { path } = JSON.parse(body) as { path: string };

        return Response.json({
          uploadPath: `/v1/uploads/${encodeURIComponent(path)}`,
          path: path,
          expiresInSeconds: 60,
        });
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
      if (route === "POST /v1/sandboxes/sb_1/stop")
        return Response.json({ status: "stopped" });
      if (route === "POST /v1/sandboxes/sb_1/fork")
        return Response.json({
          status: "running",
          reservationKey:
            (JSON.parse(body) as { forkKey?: string }).forkKey ?? "conv-1-fork",
          externalId: "x",
        });
      if (route === "POST /v1/sandboxes/sb_1/timeout")
        return Response.json({ idleTimeoutSeconds: 600 });
      if (route === "POST /v1/sandboxes/sb_1/network")
        return Response.json({ network: { mode: "deny-all" } });
      if (route === "PUT /v1/sandboxes/sb_1/files") {
        files.set(`sandbox:${filePath}`, body);

        return Response.json({ path: filePath, bytes: body.length });
      }
      if (route === "GET /v1/sandboxes/sb_1/files")
        return files.has(`sandbox:${filePath}`)
          ? new Response(files.get(`sandbox:${filePath}`))
          : Response.json({ error: "not found" }, { status: 404 });
      if (route === "POST /v1/workspaces/ws_docs/grep") {
        const input = JSON.parse(body) as { pattern: string };
        const hit = input.pattern === "answer";

        return Response.json({
          matches: hit
            ? [{ path: "src/a.ts", line: 1, text: "answer = 42" }]
            : [],
          stoppedReason: "completed",
          filesScanned: 1,
          filesSkipped: 0,
          durationMs: 1,
          ...(hit && "contextAfter" in input
            ? {
                groups: [
                  {
                    path: "src/a.ts",
                    lines: [
                      { line: 1, text: "answer = 42", match: true },
                      { line: 2, text: "", match: false },
                    ],
                  },
                ],
              }
            : {}),
        });
      }
      if (route === "PUT /v1/workspaces/ws_docs/immutable")
        return Response.json(JSON.parse(body));
      if (route === "POST /v1/workspaces/ws_docs/mount-tokens")
        return Response.json({
          tokenId: "mt_1",
          token: "secret-token",
          server: "byeol.example:7000",
          tls: true,
          expiresAt: 0,
          ...(JSON.parse(body) as Record<string, unknown>),
        });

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
  const proc = Bun.spawn({
    cmd: [process.execPath, CLI, ...args],
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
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

test("append adds to the end, upload-link answers a URL, rm deletes several and names the missing", async (): Promise<void> => {
  const { baseUrl } = serveBackend();
  await runCli(baseUrl, ["workspace", "put", "docs", "log.txt"], "one\n");
  await runCli(baseUrl, ["workspace", "append", "docs", "log.txt"], "two\n");
  const cat = await runCli(baseUrl, ["workspace", "cat", "docs", "log.txt"]);
  const upload = await runCli(baseUrl, [
    "workspace",
    "upload-link",
    "docs",
    "in.txt",
  ]);
  const removed = await runCli(baseUrl, [
    "workspace",
    "rm",
    "docs",
    "log.txt",
    "gone.txt",
  ]);

  expect(cat.stdout).toBe("one\ntwo\n");
  expect(JSON.parse(upload.stdout).url).toBe(`${baseUrl}/v1/uploads/in.txt`);
  expect(removed.exitCode).toBe(1);
  expect(JSON.parse(removed.stdout).results).toEqual([
    { path: "log.txt", deleted: true },
    { path: "gone.txt", deleted: false, error: "not found" },
  ]);
});

test("a missing file is an error, not empty output", async (): Promise<void> => {
  const { baseUrl } = serveBackend();

  const cat = await runCli(baseUrl, ["workspace", "cat", "docs", "nope.txt"]);

  expect(cat.exitCode).not.toBe(0);
  expect(cat.stderr).toContain("No file nope.txt");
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

test("workspace relist lists the bucket now and prints the names that stay on one side", async (): Promise<void> => {
  const { baseUrl, calls } = serveBackend();

  const relisted = await runCli(baseUrl, [
    "workspace",
    "relist",
    "docs",
    "--output",
    "text",
  ]);

  expect(calls).toContain("POST /v1/workspaces/ws_docs/relist");
  expect(relisted.stdout).toContain(
    "1 names stay on the disk, not in the bucket:\n  a\u0001b: a control character",
  );
});

test("workspace trash lists deleted ones, undelete restores by id, sandbox list filters", async (): Promise<void> => {
  const { baseUrl, calls } = serveBackend();

  const trash = await runCli(baseUrl, ["workspace", "trash"]);
  const restored = await runCli(baseUrl, [
    "workspace",
    "undelete",
    "ws_old",
    "--output",
    "text",
  ]);
  await runCli(baseUrl, [
    "sandbox",
    "list",
    "--name-prefix",
    "job-",
    "--label",
    "team=data",
    "--label",
    "tier=a=b",
  ]);

  expect(JSON.parse(trash.stdout).workspaces[0].workspaceId).toBe("ws_old");
  expect(restored.stdout.trim()).toBe("Restored old (ws_old)");
  expect(calls).toContain("GET /v1/workspaces?deleted=1");
  expect(calls).toContain(
    "GET /v1/sandboxes?namePrefix=job-&label=team%3Ddata&label=tier%3Da%3Db",
  );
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
    "GET " + baseUrl + "/v1/workspaces/ws_docs/file 200",
  );
  expect(verbose.stderr).not.toContain("x.txt");
  expect(quiet.stdout).toContain("Left it alone");
  expect(quiet.stderr).toBe("");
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
  expect(await complete("broods sandbox s")).toBe(
    "suspend snapshot stop start",
  );
  expect(await complete("broods deploy --verb")).toBe("--verbose");
});

test("workspace grep prints path:line:text and exits 1 without a match, like rg", async (): Promise<void> => {
  const { baseUrl, calls } = serveBackend();

  const found = await runCli(baseUrl, [
    "workspace",
    "grep",
    "docs",
    "answer",
    "src",
    "-i",
    "-g",
    "*.ts",
    "-g",
    "!*.d.ts",
    "--max-results",
    "5",
    "--output",
    "text",
  ]);
  const context = await runCli(baseUrl, [
    "workspace",
    "grep",
    "docs",
    "answer",
    "-C",
    "1",
    "--output",
    "text",
  ]);
  const missed = await runCli(baseUrl, [
    "workspace",
    "grep",
    "docs",
    "absent",
    "--output",
    "text",
  ]);

  expect(found.exitCode).toBe(0);
  expect(found.stdout).toBe("src/a.ts:1:answer = 42\n");
  expect(context.stdout).toBe("src/a.ts:1:answer = 42\nsrc/a.ts-2-\n");
  expect(missed.exitCode).toBe(1);
  expect(missed.stdout).toBe("");
  expect(calls).toContain("POST /v1/workspaces/ws_docs/grep");
});

test("workspace immutable on/off and token create --once --allowed-ip send the flags", async (): Promise<void> => {
  const { baseUrl } = serveBackend();

  const on = await runCli(baseUrl, ["workspace", "immutable", "docs", "on"]);
  const off = await runCli(baseUrl, [
    "workspace",
    "immutable",
    "docs",
    "off",
    "--output",
    "text",
  ]);
  const wrong = await runCli(baseUrl, [
    "workspace",
    "immutable",
    "docs",
    "yes",
  ]);
  const token = await runCli(baseUrl, [
    "workspace",
    "token",
    "create",
    "docs",
    "--once",
    "--allowed-ip",
    "10.0.0.0/8",
    "--allowed-ip",
    "192.0.2.1",
  ]);

  expect(JSON.parse(on.stdout)).toEqual({ immutable: true });
  expect(off.stdout.trim()).toBe("docs is writable");
  expect(wrong.exitCode).not.toBe(0);
  expect(JSON.parse(token.stdout)).toMatchObject({
    once: true,
    allowedIps: ["10.0.0.0/8", "192.0.2.1"],
  });
});

test("sandbox stop, fork, timeout, network, upload and download act on one reservation", async (): Promise<void> => {
  const { baseUrl } = serveBackend();
  const key = ["--key", "conv-1", "--output", "text"];

  const stopped = await runCli(baseUrl, ["sandbox", "stop", "box", ...key]);
  const forked = await runCli(baseUrl, [
    "sandbox",
    "fork",
    "box",
    "copy",
    ...key,
  ]);
  const timeout = await runCli(baseUrl, ["sandbox", "timeout", "box", ...key]);
  const network = await runCli(baseUrl, ["sandbox", "network", "box", ...key]);
  const uploaded = await runCli(
    baseUrl,
    ["sandbox", "upload", "box", "-", "/tmp/in.txt", ...key],
    "hello",
  );
  const downloaded = await runCli(baseUrl, [
    "sandbox",
    "download",
    "box",
    "/tmp/in.txt",
    ...key,
  ]);
  const missing = await runCli(baseUrl, [
    "sandbox",
    "download",
    "box",
    "/nope",
    ...key,
  ]);

  expect(stopped.stdout.trim()).toBe("box conv-1: stopped");
  expect(forked.stdout.trim()).toBe("box conv-1 forked to copy");
  expect(timeout.stdout.trim()).toBe(
    "box conv-1: idle countdown restarted (600s)",
  );
  expect(network.stdout.trim()).toBe("box conv-1: network deny-all");
  expect(uploaded.stdout.trim()).toBe("/tmp/in.txt: 5 bytes");
  expect(downloaded.stdout).toBe("hello");
  expect(missing.exitCode).not.toBe(0);
});
