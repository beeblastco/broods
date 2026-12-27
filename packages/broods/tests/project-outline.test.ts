import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectEnvRefNames,
  compileProject,
  outlineProject,
} from "../src/manifest.ts";

const CLI = new URL("../src/cli/index.ts", import.meta.url).pathname;
const RESOURCES_MODULE = join(import.meta.dir, "..", "src", "resources.ts");
const BUNDLED_KEYS = new Set(["bundle", "sha256", "source", "files", "code"]);
const SERVED = `() => new Response("{}")`;
const UNSERVABLE = "42";

const servers: Array<{ stop: () => void }> = [];
const workdirs: string[] = [];

afterEach(async (): Promise<void> => {
  for (const server of servers.splice(0)) server.stop();
  for (const dir of workdirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

test("an outline is the full manifest without its version, hook rows and bundles", async (): Promise<void> => {
  const cwd = await project(SERVED);

  const outline = await outlineProject({ cwd: cwd });
  const { manifest, config } = await compileProject({ cwd: cwd });

  const unbundled = manifest.resources
    .filter((resource): boolean => resource.kind !== "hook")
    .map((resource): unknown => ({
      ...resource,
      config: withoutBundled(resource.config),
    }));
  expect(manifest.resources.map((entry): string => entry.kind)).toEqual([
    "agent",
    "hook",
    "mcp",
    "skill",
  ]);
  expect(outline.config).toEqual(config);
  // `version` is what the types ask of a manifest before `putManifest` takes it.
  expect(outline.manifest).toEqual({
    project: manifest.project,
    stage: manifest.stage,
    resources: unbundled as typeof manifest.resources,
  });
  expect(collectEnvRefNames(outline.manifest)).toEqual(
    collectEnvRefNames(manifest),
  );
  expect(collectEnvRefNames(manifest)).toEqual(["MODEL_KEY", "SEARCH_TOKEN"]);
});

test("only commands that sync or compare bundles build the MCP servers", async (): Promise<void> => {
  const cwd = await project(UNSERVABLE);
  const calls: string[] = [];
  const baseUrl = serveStage(calls);
  const cli = async (command: string[]): Promise<string> =>
    await runCli(cwd, baseUrl, command);

  const light = await Promise.all(
    [["deploys"], ["env", "list"], ["env", "sync"], ["agent", "list"]].map(cli),
  );
  const [ran, ...full] = await Promise.all(
    [["run", "support", "hi"], ["diff"], ["deploy"], ["dev", "--once"]].map(
      cli,
    ),
  );

  for (const output of [...light, ran])
    expect(output).not.toContain("must be a fetch handler");
  expect(light[3]).toContain("support");
  expect(ran).toContain("pong");
  for (const output of full)
    expect(output).toContain("must be a fetch handler");
  expect(calls.filter((call): boolean => call.startsWith("PUT /"))).toEqual([]);
}, 30_000);

function withoutBundled(config: unknown): unknown {
  return JSON.parse(
    JSON.stringify(config, (key, value: unknown): unknown =>
      BUNDLED_KEYS.has(key) ? undefined : value,
    ),
  );
}

function serveStage(calls: string[]): string {
  const server = Bun.serve({
    port: 0,
    fetch: (request): Response => {
      const { pathname } = new URL(request.url);
      calls.push(`${request.method} ${pathname}`);
      if (pathname.endsWith("/manifest"))
        return Response.json({
          manifest: {
            version: 1,
            project: "outline-app",
            stage: "x",
            resources: [],
          },
          ids: { agents: { support: "agent_1" } },
          revision: 1,
        });
      if (pathname.endsWith("/runtime-key"))
        return Response.json({ apiKey: "bsk_test", keyHint: "bsk_…test" });
      if (pathname.endsWith("/deploys")) return Response.json({ deploys: [] });
      if (pathname.endsWith("/env")) return Response.json({ variables: [] });
      if (pathname.endsWith("/stage-session"))
        return new Response("no login", { status: 401 });

      return new Response(
        [
          { type: "text-start", id: "0" },
          { type: "text-delta", id: "0", text: "pong" },
          { type: "text-end", id: "0" },
          { type: "finish", finishReason: "stop" },
        ]
          .map((part): string => `data: ${JSON.stringify(part)}\n\n`)
          .join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  servers.push(server);

  return `http://127.0.0.1:${server.port}`;
}

async function runCli(
  cwd: string,
  baseUrl: string,
  command: string[],
): Promise<string> {
  const proc = Bun.spawn({
    cmd: [process.execPath, CLI, ...command],
    cwd: cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: cwd,
      BROODS_TOKEN: "tok",
      BROODS_BASE_URL: baseUrl,
      CI: "true",
    },
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  return stdout + stderr;
}

async function project(handler: string): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "broods-outline-"));
  workdirs.push(cwd);
  await mkdir(join(cwd, "broods", "skills", "triage"), { recursive: true });
  await writeFile(
    join(cwd, "broods", "skills", "triage", "SKILL.md"),
    "---\nname: triage\ndescription: triage\n---\n",
  );
  await writeFile(
    join(cwd, "broods", "index.ts"),
    `import { defineAgent, defineBroods, defineMcp, defineSkill, env } from "${RESOURCES_MODULE}";
export default defineBroods({ project: "outline-app" });
export const triage = defineSkill({ name: "triage", path: "skills/triage" });
export const search = defineMcp({
  name: "search",
  headers: { "x-search": "\${SEARCH_TOKEN}" },
  handler: ${handler},
});
export const support = defineAgent({
  name: "support",
  model: { provider: "openai", modelId: "gpt-5-mini" },
  provider: { openai: { apiKey: env("MODEL_KEY") } },
  mcp: { search: {} },
  hooks: { onStart: () => undefined, webhooks: [{ url: "https://example.com" }] },
});
`,
  );

  return cwd;
}
