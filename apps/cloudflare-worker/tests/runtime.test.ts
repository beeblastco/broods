import { afterAll, beforeAll, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { buildRuntime } from "../scripts/build-runtime.ts";
import type { SandboxExecAnswer } from "../../core/src/shared/domain/sandbox-config.ts";
import type { WorkerExecRequest } from "../src/contract.ts";
import { fakeFileSystem } from "./fake-file-system.ts";
import { compressState, emptyFs, packState } from "../src/vfs-state.ts";

const API_KEY = "local-key";
const FILE_SYSTEM_ORIGIN = "https://file-system.test";
const DISK_TOKEN = "disk-token";
const fileSystem = fakeFileSystem("fs-shared", DISK_TOKEN);

let runtime: Miniflare;
let runtimeUrl: URL;
let outboundHits = 0;

beforeAll(async (): Promise<void> => {
  await buildRuntime();
  const build = await Bun.build({
    entrypoints: [new URL("../src/index.ts", import.meta.url).pathname],
    format: "esm",
    target: "browser",
    external: ["cloudflare:workers"],
  });
  if (!build.success) throw new Error(build.logs.map(String).join("\n"));
  runtime = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: await build.outputs[0]!.text(),
      compatibilityDate: "2026-09-30",
      workerLoaders: { LOADER: {} },
      r2Buckets: ["STATE"],
      bindings: { WORKER_API_KEY: API_KEY },
      outboundService: async (request: Request): Promise<Response> => {
        if (request.url.startsWith(FILE_SYSTEM_ORIGIN))
          return fileSystem.handle(request);
        outboundHits++;

        return new Response("public-ok");
      },
    }),
  );
  // Bun's fetch, not dispatchFetch: Bun ignores the undici dispatcher it relies on.
  runtimeUrl = new URL(await runtime.ready);
});

afterAll(async (): Promise<void> => {
  await runtime.dispose();
});

it("refuses a wrong bearer", async (): Promise<void> => {
  const response = await send("sb-auth", { script: "echo hi" }, "wrong");

  expect(response.status).toBe(401);
});

it("runs a script with its positionals in the requested directory", async (): Promise<void> => {
  const result = await exec("sb-run", {
    script: 'echo "$1+$2" "$PWD" "$GREETING"; echo oops >&2; exit 3',
    args: ["a b", "c'd"],
    cwd: "/workspace/app",
    env: { GREETING: "hello" },
  });

  expect(result).toMatchObject({
    ok: false,
    exit_code: 3,
    timed_out: false,
    stdout: "a b+c'd /workspace/app hello\n",
    stderr: "oops\n",
    truncated: false,
  });
});

it("keeps a reserved sandbox's files between calls and refuses it once released", async (): Promise<void> => {
  expect(await exists("sb-keep")).toBe(false);
  await exec("sb-keep", { script: "ls", persist: true });
  expect(await exists("sb-keep")).toBe(false);
  await exec("sb-keep", {
    script: "mkdir -p src && echo 'const a = 1' > src/a.ts",
    persist: true,
  });
  expect(await exists("sb-keep")).toBe(true);

  const read = await exec("sb-keep", { script: "cat src/a.ts", persist: true });

  expect(read.stdout).toBe("const a = 1\n");
  expect((await send("sb-keep", undefined, API_KEY, "DELETE")).status).toBe(
    204,
  );
  expect(await exists("sb-keep")).toBe(false);
  const gone = await send("sb-keep", { script: "cat src/a.ts", persist: true });
  expect(gone.status).toBe(410);
});

it("keeps a call that outlives its sandbox's release from storing a disk", async (): Promise<void> => {
  const late = send("sb-released", {
    script: "sleep 1; echo a > a.txt",
    persist: true,
  });
  await Bun.sleep(200);
  expect((await send("sb-released", undefined, API_KEY, "DELETE")).status).toBe(
    204,
  );

  expect((await late).status).toBe(409);
  expect(await exists("sb-released")).toBe(false);
});

it("stores only the first of two calls that raced on one disk and answers the other 409", async (): Promise<void> => {
  const [first, second] = await Promise.all([
    send("sb-race", { script: "sleep 1; echo one > one.txt", persist: true }),
    send("sb-race", { script: "echo two > two.txt", persist: true }),
  ]);

  expect([first.status, second.status]).toEqual([409, 200]);
  const files = await exec("sb-race", { script: "ls", persist: true });
  expect(files.stdout).toBe("two.txt\n");
});

it("answers 409 to a write that raced with a call emptying the disk", async (): Promise<void> => {
  await exec("sb-wipe", { script: "echo a > a.txt", persist: true });
  const [wipe, write] = await Promise.all([
    send("sb-wipe", { script: "sleep 1; rm -rf /workspace", persist: true }),
    send("sb-wipe", { script: "echo b > b.txt", persist: true }),
  ]);

  expect([wipe.status, write.status]).toEqual([409, 200]);
  const files = await exec("sb-wipe", { script: "ls", persist: true });
  expect(files.stdout).toBe("a.txt\nb.txt\n");
});

it("keeps what a command wrote before it timed out", async (): Promise<void> => {
  const result = await exec("sb-late", {
    script: "echo kept > kept.txt; sleep 10",
    persist: true,
    timeoutMs: 500,
  });

  expect(result).toMatchObject({ ok: false, exit_code: null, timed_out: true });
  const files = await exec("sb-late", {
    script: "cat kept.txt",
    persist: true,
  });
  expect(files.stdout).toBe("kept\n");
});

it("answers 413 and says the old files stay when a command leaves a disk past the cap", async (): Promise<void> => {
  const bucket = await runtime.getR2Bucket("STATE");
  const fs = emptyFs();
  await fs.writeFile("/workspace/big", randomBytes(15 * 1024 * 1024));
  const packed = await packState(fs, "/workspace");
  await bucket.put("sandboxes/sb-cap", compressState(packed!));

  const response = await send("sb-cap", {
    script: "head -c 2000000 big | base64 > more; ls",
    persist: true,
  });

  expect(response.status).toBe(413);
  expect(await response.text()).toContain("keeps the files it had before");
  const files = await exec("sb-cap", { script: "ls", persist: true });
  expect(files.stdout).toBe("big\n");
}, 20_000);

it("answers a runtime failure with its message", async (): Promise<void> => {
  const bucket = await runtime.getR2Bucket("STATE");
  await bucket.put("sandboxes/sb-corrupt", new Uint8Array([1, 2, 3, 4, 5]));

  const response = await send("sb-corrupt", { script: "ls", persist: true });

  expect(response.status).toBe(500);
  expect(await response.text()).toContain("the sandbox's isolate failed");
});

it("gives an ephemeral call an empty disk every time", async (): Promise<void> => {
  await exec("sb-once", { script: "echo x > x.txt" });

  expect((await exec("sb-once", { script: "ls" })).stdout).toBe("");
  expect(await exists("sb-once")).toBe(false);
});

it("has no network unless the sandbox allows internet", async (): Promise<void> => {
  const offline = await exec("sb-net", {
    script: "curl -s https://api.example.com/",
  });

  expect(offline.exit_code).toBe(127);
  expect(outboundHits).toBe(0);

  const online = await exec("sb-net", {
    script: "curl -s https://api.example.com/",
    enableInternet: true,
  });

  expect(online).toMatchObject({ ok: true, stdout: "public-ok" });
  expect(outboundHits).toBe(1);
});

it("mounts the workspace disk in an isolate with no internet, stores none of it, and never shows it the token", async (): Promise<void> => {
  fileSystem.write("notes/hello.txt", "from another agent\n");
  const hitsBefore = outboundHits;
  const workspace = {
    path: "/workspace/fs-shared",
    url: `${FILE_SYSTEM_ORIGIN}/v1/file-system`,
    disk: "fs-shared",
    token: DISK_TOKEN,
  };
  const result = await exec("sb-ws", {
    script: "cat notes/hello.txt > copy.txt && echo scratch > /tmp/s && env",
    cwd: workspace.path,
    persist: true,
    workspace: workspace,
  });
  const refused = await send("sb-ws-bad", {
    script: "ls",
    cwd: workspace.path,
    workspace: { ...workspace, token: "wrong" },
  });

  expect(result).toMatchObject({ ok: true, exit_code: 0 });
  expect(result.stdout).not.toContain(DISK_TOKEN);
  expect(fileSystem.read("copy.txt")).toBe("from another agent\n");
  expect(outboundHits).toBe(hitsBefore);
  const scratch = await exec("sb-ws", {
    script: "cat /tmp/s; ls",
    persist: true,
  });
  expect(scratch.stdout).toBe("scratch\n");
  expect(refused.status).toBe(500);
  expect(await refused.text()).toContain("File server list failed (401)");
});

it.each([429, 502, 503])(
  "fails the whole command when a file call answers %i, and never writes a default over the file",
  async (status): Promise<void> => {
    fileSystem.write("config.json", '{"kept":true}\n');
    fileSystem.failWith = (call): number | undefined =>
      call === "GET file config.json" ? status : undefined;
    const result = await exec("sb-fail", {
      script:
        "cat config.json || echo '{}' > config.json; touch after.txt; echo done",
      cwd: "/workspace/fs-shared",
      workspace: {
        path: "/workspace/fs-shared",
        url: `${FILE_SYSTEM_ORIGIN}/v1/file-system`,
        disk: "fs-shared",
        token: DISK_TOKEN,
      },
    }).finally((): void => {
      fileSystem.failWith = undefined;
    });

    expect(fileSystem.read("config.json")).toBe('{"kept":true}\n');
    expect(fileSystem.read("after.txt")).toBeNull();
    expect(result.ok).toBe(false);
    expect(result.exit_code).not.toBe(0);
    expect(result.stderr).toContain("The workspace could not be reached");
  },
);

it("caps each stream at the output limit on a character boundary", async (): Promise<void> => {
  const result = await exec("sb-big", {
    script: "yes | head -c 5000",
    outputLimitBytes: 1024,
  });
  const wide = await exec("sb-wide", {
    script: "printf '€%.0s' $(seq 1 400)",
    outputLimitBytes: 1024,
  });

  const huge = await exec("sb-huge", {
    script:
      "awk 'BEGIN{for(i=0;i<60000;i++) print \"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\"}'",
    outputLimitBytes: 64 * 1024,
  });

  expect(result.truncated).toBe(true);
  expect(result.stdout).toHaveLength(1024);
  expect(wide.truncated).toBe(true);
  expect(wide.stdout).toBe("€".repeat(341));
  expect(huge).toMatchObject({ ok: true, exit_code: 0, truncated: true });
  expect(huge.stdout).toHaveLength(64 * 1024);
});

async function exec(
  id: string,
  request: Partial<WorkerExecRequest>,
): Promise<SandboxExecAnswer> {
  const response = await send(id, request);
  if (response.status !== 200)
    throw new Error(`exec ${response.status}: ${await response.text()}`);

  return (await response.json()) as SandboxExecAnswer;
}

async function exists(id: string): Promise<boolean> {
  const response = await send(id, undefined, API_KEY, "GET");
  const { exists } = (await response.json()) as { exists: boolean };

  return exists;
}

function send(
  id: string,
  request: Partial<WorkerExecRequest> | undefined,
  key: string = API_KEY,
  method: "DELETE" | "GET" | "POST" = "POST",
): Promise<Response> {
  const body: WorkerExecRequest | undefined =
    request === undefined
      ? undefined
      : {
          script: "true",
          args: [],
          cwd: "/workspace",
          env: {},
          timeoutMs: 10_000,
          outputLimitBytes: 64 * 1024,
          enableInternet: false,
          persist: false,
          ...request,
        };

  return fetch(
    new URL(
      `/v1/sandboxes/${id}${method === "POST" ? "/exec" : ""}`,
      runtimeUrl,
    ),
    {
      method: method,
      headers: { Authorization: `Bearer ${key}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );
}
