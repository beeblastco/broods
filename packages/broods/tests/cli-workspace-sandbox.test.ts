import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLI, runCliProcess } from "./fixtures/run-cli.ts";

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
      if (route === "DELETE /v1/workspaces/ws_old")
        return Response.json({ deleted: true });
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
      if (route === "POST /v1/workspaces/ws_docs/mount-tokens")
        return Response.json({
          tokenId: "mt_1",
          token: "secret-token",
          server: "file-system.example:7000",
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
  expect(cat.stderr).toContain("No file nope.txt: not found");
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

test("workspace trash lists deleted ones and undelete restores by id", async (): Promise<void> => {
  const { baseUrl, calls } = serveBackend();

  const trash = await runCli(baseUrl, ["workspace", "trash"]);
  const restored = await runCli(baseUrl, [
    "workspace",
    "undelete",
    "ws_old",
    "--output",
    "text",
  ]);

  expect(JSON.parse(trash.stdout).workspaces[0].workspaceId).toBe("ws_old");
  expect(restored.stdout.trim()).toBe("Restored old (ws_old)");
  expect(calls).toContain("GET /v1/workspaces?deleted=1");
});

test("workspace delete --purge reaches one in the trash, by its id only", async (): Promise<void> => {
  const { baseUrl, calls } = serveBackend();
  const remove = (
    needle: string,
    ...flags: string[]
  ): ReturnType<typeof runCli> =>
    runCli(baseUrl, ["workspace", "delete", needle, "--yes", ...flags]);

  const purged = await remove("ws_old", "--purge");
  const refused = [await remove("old", "--purge"), await remove("ws_old")];

  expect(purged.exitCode).toBe(0);
  expect(refused.map(({ exitCode }): number => exitCode)).toEqual([1, 1]);
  expect(calls.filter((call): boolean => call.startsWith("DELETE"))).toEqual([
    "DELETE /v1/workspaces/ws_old?purge=1",
  ]);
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

test.each([
  ["--output last", ["workspace", "create", "notes", "--output"]],
  ["--output=", ["workspace", "create", "notes", "--output="]],
])("%s without a value is refused", async (_name, args): Promise<void> => {
  const { baseUrl, calls } = serveBackend();

  const created = await runCli(baseUrl, args);

  expect(created.exitCode).toBe(1);
  expect(created.stderr).toContain("--output takes json or text");
  expect(calls).toEqual([]);
});

test.each([
  ["workspace", "delete", "docs", "notes", "--yes"],
  ["workspace", "create", "my", "notes"],
  ["workspace", "checkpoint", "delete", "docs", "v1", "v2", "--yes"],
  ["workspace", "token", "revoke", "docs", "tok_1", "tok_2"],
  ["workspace", "fork", "docs", "v1", "my", "copy"],
  ["workspace", "list", "docs"],
  ["workspace", "trash", "docs"],
  ["workspace", "ls", "docs", "a", "b"],
  ["workspace", "put", "docs", "a.md", "README.md", "b.md"],
  ["workspace", "append", "docs", "a.md", "README.md", "b.md"],
  ["workspace", "cat", "docs", "a.md", "b.md"],
  ["workspace", "link", "docs", "a.md", "b.md"],
  ["workspace", "upload-link", "docs", "a.md", "b.md"],
  ["workspace", "mv", "docs", "a.md", "b.md", "c.md"],
  ["workspace", "mount", "docs", "one", "two"],
  ["workspace", "checkpoint", "list", "docs", "v1"],
  ["workspace", "token", "create", "docs", "laptop"],
  ["workspace", "token", "list", "docs", "tok_1"],
  ["sandbox", "delete", "box", "other", "--yes"],
  ["sandbox", "list", "box"],
])(
  "%s %s refuses an argument it would ignore",
  async (...args): Promise<void> => {
    const { baseUrl, calls } = serveBackend();

    const refused = await runCli(baseUrl, args);

    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("Unexpected argument");
    expect(calls).toEqual([]);
  },
);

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
  expect(quiet.exitCode).toBe(1);
  expect(quiet.stderr).toContain("Pass --yes");
});

test("Ctrl-C on workspace mount waits for file-system to stop, then drops the token file and revokes the token", async (): Promise<void> => {
  const { baseUrl, calls } = serveBackend();
  const scratch = mkdtempSync(join(tmpdir(), "cli-mount-"));
  const fileSystem = join(scratch, "file-system");
  writeFileSync(
    fileSystem,
    `#!/bin/sh\ntrap 'sleep 0.3; echo shipped > ${scratch}/shipped; exit 0' TERM INT\necho "$@" > ${scratch}/args\nwhile :; do sleep 0.05; done\n`,
    { mode: 0o755 },
  );
  const dir = join(scratch, "docs");
  try {
    const proc = Bun.spawn({
      cmd: [
        process.execPath,
        CLI,
        "workspace",
        "mount",
        "docs",
        dir,
        "--file-system",
        fileSystem,
      ],
      stdout: "ignore",
      stderr: "ignore",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        BROODS_TOKEN: "tok",
        BROODS_BASE_URL: baseUrl,
      },
    });
    while (!existsSync(join(scratch, "args"))) await Bun.sleep(20);
    expect(readFileSync(join(scratch, "args"), "utf8")).toContain(
      "--no-writeback-cache",
    );
    proc.kill("SIGINT");

    expect(await proc.exited).toBe(0);
    expect(existsSync(join(scratch, "shipped"))).toBe(true);
    expect(existsSync(`${dir}.token`)).toBe(false);
    expect(JSON.stringify(calls)).toContain("mount-tokens/mt_1");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("workspace mount refuses a folder with files in it, before it makes a token", async (): Promise<void> => {
  const { baseUrl, calls } = serveBackend();
  const dir = mkdtempSync(join(tmpdir(), "cli-mount-"));
  writeFileSync(join(dir, "two.txt"), "two\n");
  try {
    const refused = await runCli(baseUrl, ["workspace", "mount", "docs", dir]);

    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain(`${dir} is not empty (two.txt)`);
    expect(refused.stderr).toContain("Move them away");
    expect(JSON.stringify(calls)).not.toContain("mount-tokens");
    expect(existsSync(join(dir, "two.txt"))).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("workspace mount takes the folder it made away once the mount ended, and names what is left in it", async (): Promise<void> => {
  const { baseUrl } = serveBackend();
  const scratch = mkdtempSync(join(tmpdir(), "cli-mount-"));
  const fileSystem = join(scratch, "file-system");
  const endWith = (last: string): void =>
    writeFileSync(fileSystem, `#!/bin/sh\n${last}\nexit 1\n`, { mode: 0o755 });
  const mount = async (dir: string): Promise<string> => {
    const args = [
      "workspace",
      "mount",
      "docs",
      dir,
      "--file-system",
      fileSystem,
    ];

    return (await runCli(baseUrl, args)).stderr;
  };
  const [own, made, late] = ["own", "made", "late"].map((name): string =>
    join(scratch, name),
  ) as [string, string, string];
  mkdirSync(own);
  try {
    endWith("");
    await mount(own);
    await mount(made);
    endWith(`echo late > ${late}/late.txt`);
    const told = await mount(late);

    expect(existsSync(own)).toBe(true);
    expect(existsSync(made)).toBe(false);
    expect(existsSync(join(late, "late.txt"))).toBe(true);
    expect(told).toContain(`${late} stays`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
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
