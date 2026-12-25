import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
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
import { copyExample, type CopiedExample } from "../src/cli/example.ts";

const REPO_ROOT = join(import.meta.dir, "../../..");
const RAW = "/beeblastco/broods/broods-v9.8.7/";
const TREES = "/repos/beeblastco/broods/git/trees/broods-v9.8.7:packages/demos";

let cwd = "";
let broken: string | undefined;
const fetchSpy = spyOn(globalThis, "fetch");

beforeEach(async (): Promise<void> => {
  cwd = await mkdtemp(join(tmpdir(), "broods-example-"));
  broken = undefined;
  fetchSpy.mockImplementation((async (url: string): Promise<Response> =>
    github(new URL(url))) as typeof fetch);
});

afterEach(async (): Promise<void> => {
  fetchSpy.mockReset();
  await rm(cwd, { recursive: true, force: true });
});

test("copies a demo that runs without the repo", async (): Promise<void> => {
  const { files, scripts } = await copy("basic-stream");

  expect(files).toContain("broods/agents.ts");
  expect(files).not.toContain("bun.lock");
  expect(scripts).toContain("start");
  const manifest = await readFile(
    join(cwd, "basic-stream/package.json"),
    "utf8",
  );
  expect(JSON.parse(manifest).dependencies.broods).toBe("^9.8.7");
  const config = JSON.parse(
    await readFile(join(cwd, "basic-stream/tsconfig.json"), "utf8"),
  );
  expect(config.extends).toBeUndefined();
  expect(config.compilerOptions).toMatchObject({
    strict: true,
    types: ["bun"],
  });
});

test("lists the demos when the name is missing or unknown", async (): Promise<void> => {
  await expect(copy(undefined)).rejects.toThrow(/Pick an example: .*harness/);
  await expect(copy("../harness")).rejects.toThrow(/Pick an example: /);
  await expect(copy("nope")).rejects.toThrow(/No example nope .*basic-stream/);

  expect(await readdir(cwd)).toEqual([]);
});

test("leaves an existing folder alone unless forced", async (): Promise<void> => {
  await mkdir(join(cwd, "basic-stream"));
  await writeFile(join(cwd, "basic-stream/index.ts"), "mine");

  await expect(copy("basic-stream")).rejects.toThrow("already exists");
  expect(await readFile(join(cwd, "basic-stream/index.ts"), "utf8")).toBe(
    "mine",
  );

  await copy("basic-stream", true);
  expect(await readFile(join(cwd, "basic-stream/index.ts"), "utf8")).not.toBe(
    "mine",
  );
});

test("writes nothing when one file cannot be read", async (): Promise<void> => {
  broken = "index.ts";

  await expect(copy("basic-stream")).rejects.toThrow("GitHub answered 503");
  expect(await readdir(cwd)).toEqual([]);
});

function copy(name: string | undefined, force = false): Promise<CopiedExample> {
  return copyExample({ cwd: cwd, name: name, version: "9.8.7", force: force });
}

// Answers from this checkout, so a demo the copy cannot make standalone fails here.
async function github(url: URL): Promise<Response> {
  const path = decodeURIComponent(url.pathname);
  if (path.startsWith(TREES)) {
    const folder = path.slice(TREES.length + 1);
    const root = `packages/demos/${folder}`.replace(/\/$/, "");
    const files = Bun.spawnSync(["git", "ls-files", root], { cwd: REPO_ROOT })
      .stdout.toString()
      .split("\n")
      .filter(Boolean);
    if (files.length === 0) return new Response("Not Found", { status: 404 });

    return Response.json({
      tree: files.map((file): { path: string; type: string } => ({
        path: file.slice(root.length + 1),
        type: "blob",
      })),
    });
  }
  if (!path.startsWith(RAW)) throw new Error(`unexpected request: ${url}`);
  if (broken && path.endsWith(broken)) {
    return new Response("busy", { status: 503 });
  }

  return new Response(Bun.file(join(REPO_ROOT, path.slice(RAW.length))));
}
