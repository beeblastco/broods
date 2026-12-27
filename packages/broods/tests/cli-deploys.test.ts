import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatDeploys } from "../src/cli/output.ts";
import type { CliStageDeploy } from "../src/sync.ts";

const CLI = new URL("../src/cli/index.ts", import.meta.url).pathname;
const RESOURCES_MODULE = join(import.meta.dir, "..", "src", "resources.ts");
const NOW = 1_800_000_000_000;
const DEPLOYS: CliStageDeploy[] = [
  {
    id: "d3",
    number: 3,
    status: "failed",
    origin: "cli",
    by: "Bob",
    title: "Add weekly digest cron",
    error: "cron weekly-digest: schedule is not valid",
    changes: [],
    createdAt: NOW - 60 * 60_000,
  },
  {
    id: "d2",
    number: 2,
    status: "live",
    origin: "github",
    by: "ci-key",
    commitSha: "4f70d21aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    dirty: true,
    title: "Tighten triage prompt",
    changes: [
      { change: "changed", kind: "agent", name: "triage", fields: ["agent"] },
      { change: "added", kind: "sandbox", name: "browser" },
    ],
    createdAt: NOW - 3 * 60 * 60_000,
  },
];

const servers: Array<{ stop: () => void }> = [];
const workdirs: string[] = [];

afterEach(async (): Promise<void> => {
  for (const server of servers.splice(0)) server.stop();
  for (const dir of workdirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

test("deploys are listed one per line with what each changed", (): void => {
  expect(formatDeploys(DEPLOYS, NOW).split("\n")).toEqual([
    "#3  failed  1 h ago  Bob     laptop  -         Add weekly digest cron",
    "    cron weekly-digest: schedule is not valid",
    "#2  live    3 h ago  ci-key  CI      4f70d21+  Tighten triage prompt",
    "    changed agent triage (agent)",
    "    added sandbox browser",
  ]);
});

test("deploy says it is a deploy and prints its link; deploys lists the stage's", async (): Promise<void> => {
  const sent: unknown[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (request): Promise<Response> => {
      const url = new URL(request.url);
      if (url.pathname.endsWith("/manifest") && request.method === "PUT") {
        sent.push(((await request.json()) as { deploy?: unknown }).deploy);

        return Response.json({
          manifest: {
            version: 1,
            project: "demo-app",
            stage: "x",
            resources: [],
          },
          ids: {
            agents: {},
            workspaces: {},
            sandboxes: {},
            crons: {},
            skills: {},
            hooks: {},
            mcp: {},
          },
          deployNumber: 7,
        });
      }
      if (url.pathname.endsWith("/production/deploys"))
        return Response.json({ deploys: DEPLOYS });

      return new Response("not found", { status: 404 });
    },
  });
  servers.push(server);
  const cwd = await mkdtemp(join(tmpdir(), "broods-deploys-"));
  workdirs.push(cwd);
  await mkdir(join(cwd, "broods"), { recursive: true });
  await writeFile(
    join(cwd, "broods", "agents.ts"),
    `import { defineAgent } from "${RESOURCES_MODULE}";
export const support = defineAgent({
  name: "support",
  model: { provider: "openai", modelId: "gpt-5-mini" },
});
`,
  );
  await writeFile(join(cwd, ".env.local"), 'BROODS_PROJECT="demo-app"\n');
  const run = async (...command: string[]): Promise<string> => {
    const proc = Bun.spawn({
      cmd: [process.execPath, CLI, ...command],
      cwd: cwd,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        BROODS_TOKEN: "tok",
        BROODS_BASE_URL: `http://127.0.0.1:${server.port}`,
        CI: "true",
      },
    });
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    return stdout + stderr;
  };

  const deployed = await run("deploy", "--overwrite");
  const listed = await run("deploys");

  expect(sent).toHaveLength(1);
  expect(sent[0]).toBeObject();
  expect(deployed).toContain(
    "Deploy #7: https://dashboard.broods.app?project=demo-app&stage=production&deploys=1",
  );
  expect(listed).toContain("#2  live");
  expect(listed).toContain("changed agent triage (agent)");
});
