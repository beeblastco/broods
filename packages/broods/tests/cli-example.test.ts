import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import packageJson from "../package.json" with { type: "json" };

const CLI = join(import.meta.dir, "../src/cli/index.ts");
const GITHUB = join(import.meta.dir, "fixtures/github-demos.ts");

let home = "";
let cwd = "";

beforeEach(async (): Promise<void> => {
  home = await mkdtemp(join(tmpdir(), "broods-example-"));
  cwd = join(home, "project");
  await mkdir(cwd);
});

afterEach(async (): Promise<void> => {
  await rm(home, { recursive: true, force: true });
});

test("copies a demo that runs without the repo", async (): Promise<void> => {
  const { exitCode, stdout } = await initExample(["--example=basic-stream"]);

  expect(exitCode).toBe(0);
  expect(stdout).toContain("cd basic-stream");
  expect(stdout).toContain("bun run start");
  const copied = await readdir(join(cwd, "basic-stream"), { recursive: true });
  expect(copied).toContain("broods/agents.ts");
  expect(copied).toContain(".env.example");
  expect((await read("basic-stream/.gitignore")).split("\n")).toEqual(
    expect.arrayContaining(["node_modules", ".env*.local"]),
  );
  expect(copied).not.toContain("bun.lock");
  const manifest = JSON.parse(await read("basic-stream/package.json"));
  expect(manifest.dependencies.broods).toBe(`^${packageJson.version}`);
  expect(manifest.devDependencies.typescript).toBeDefined();
  const config = JSON.parse(await read("basic-stream/tsconfig.json"));
  expect(config.extends).toBeUndefined();
  expect(config.compilerOptions).toMatchObject({
    strict: true,
    types: ["bun"],
  });
});

test("points the copy at the server and region of the init flags", async (): Promise<void> => {
  await initExample([
    "--example",
    "channel-zalo",
    "--dashboard-url",
    "https://dashboard.example.com",
    "--region",
    "ap-southeast-1",
  ]);

  const settings = await read("channel-zalo/.env.local");
  expect(settings).toContain(
    'BROODS_DASHBOARD_URL="https://dashboard.example.com"',
  );
  expect(settings).toContain('BROODS_REGION="ap-southeast-1"');
  expect(settings).toContain('BROODS_PROJECT="channel-zalo"');
});

test("lists the demos with no name and refuses an unknown one", async (): Promise<void> => {
  for (const args of [["--example"], ["--example", "--force"]]) {
    const list = await initExample(args);
    expect(list.exitCode).toBe(0);
    expect(list.stdout.split("\n")).toContain("harness");
  }

  for (const name of ["nope", "../harness"]) {
    const unknown = await initExample(["--example", name]);
    expect(unknown.exitCode).toBe(1);
    expect(unknown.stderr).toContain(`No example ${name}`);
    expect(unknown.stderr).toContain("basic-stream");
  }
  expect(await readdir(cwd)).toEqual([]);
});

test("leaves an existing folder alone unless forced", async (): Promise<void> => {
  await mkdir(join(cwd, "basic-stream"));
  await writeFile(join(cwd, "basic-stream/index.ts"), "mine");

  const refused = await initExample(["--example", "basic-stream"]);
  expect(refused.stderr).toContain("already exists");
  expect(await read("basic-stream/index.ts")).toBe("mine");

  await initExample(["--example", "basic-stream", "--force"]);
  expect(await read("basic-stream/index.ts")).not.toBe("mine");
});

test("writes nothing when one file cannot be read", async (): Promise<void> => {
  const { exitCode, stderr } = await initExample(
    ["--example", "basic-stream"],
    { BROKEN_FILE: "index.ts" },
  );

  expect(exitCode).toBe(1);
  expect(stderr).toContain("GitHub answered 503");
  expect(await readdir(cwd)).toEqual([]);
});

async function initExample(
  args: string[],
  env: Record<string, string> = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn({
    cmd: [process.execPath, "--preload", GITHUB, CLI, "init", ...args],
    cwd: cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH ?? "", HOME: home, ...env },
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  return { exitCode: exitCode, stdout: stdout, stderr: stderr };
}

function read(path: string): Promise<string> {
  return readFile(join(cwd, path), "utf8");
}
