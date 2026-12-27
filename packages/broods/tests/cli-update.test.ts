import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, sep } from "node:path";
import packageJson from "../package.json" with { type: "json" };
import {
  isGlobalInstall,
  isInstalledPackage,
  isNewerVersion,
  updateTarget,
} from "../src/cli/update.ts";

const tempDirs: string[] = [];

afterEach(async (): Promise<void> => {
  for (const dir of tempDirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

test.each([
  ["0.15.2", "0.15.1", true],
  ["0.16.0", "0.15.9", true],
  ["1.0.0", "0.99.99", true],
  ["0.15.1", "0.15.1", false],
  ["0.15.0", "0.15.1", false],
  ["0.9.0", "0.10.0", false],
])("isNewerVersion(%s, %s) is %s", (candidate, current, expected): void => {
  expect(isNewerVersion(candidate, current)).toBe(expected);
});

test("a stable release beats the prerelease of the same version", (): void => {
  expect(isNewerVersion("0.15.1", "0.15.1-rc.1")).toBe(true);
  expect(isNewerVersion("0.15.1-rc.1", "0.15.1")).toBe(false);
  expect(isNewerVersion("v0.16.0-rc.1", "0.15.1")).toBe(true);
});

// Run from a checkout, this copy is a project dependency.
test("a copy inside the project upgrades the dependency, not a global", (): void => {
  const target = updateTarget();

  expect(target.global).toBe(false);
  expect(target.args).not.toContain("-g");
  expect(target.args.at(-1)).toMatch(/^broods@\d+$/);
});

test("a workspace still upgrades the root dependency", (): void => {
  const target = updateTarget(
    join(sep, "repo", "apps", "foo"),
    join(sep, "repo", "node_modules", "broods", "dist", "cli", "index.js"),
  );

  expect(target.global).toBe(false);
  expect(target.args).not.toContain("-g");
});

test.each([
  [
    "a global bun install",
    join(
      homedir(),
      ".bun",
      "install",
      "global",
      "node_modules",
      "broods",
      "dist",
      "cli",
      "index.js",
    ),
    "bun",
  ],
  [
    "a global npm install",
    join(
      sep,
      "usr",
      "local",
      "lib",
      "node_modules",
      "broods",
      "dist",
      "cli",
      "index.js",
    ),
    "npm",
  ],
])("%s replaces itself in place", (_label, self, manager): void => {
  const target = updateTarget(join(sep, "somewhere", "else"), self);

  expect(target.global).toBe(true);
  expect(target.manager).toBe(manager);
  expect(target.args).toContain("-g");
});

test("the install stays on the running major", (): void => {
  const target = updateTarget(
    join(sep, "somewhere", "else"),
    join(
      sep,
      "usr",
      "lib",
      "node_modules",
      "broods",
      "dist",
      "cli",
      "index.js",
    ),
    "0.26.0",
  );

  expect(target.args).toEqual(["install", "-g", "broods@0"]);
});

test("auto-update installs only patches of the running minor", (): void => {
  const target = updateTarget(
    join(sep, "somewhere", "else"),
    join(
      sep,
      "usr",
      "lib",
      "node_modules",
      "broods",
      "dist",
      "cli",
      "index.js",
    ),
    "0.26.3",
    "minor",
  );

  expect(target.args).toEqual(["install", "-g", "broods@~0.26"]);
});

test("a project copy is not a global install, wherever it is run from", async (): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), "broods-update-"));
  tempDirs.push(root);
  const app = join(root, "lib");
  await mkdir(app);
  await writeFile(join(app, "package.json"), "{}", "utf8");
  const cli = join("node_modules", "broods", "dist", "cli", "index.js");

  expect(isGlobalInstall(join(app, cli))).toBe(false);
  expect(isGlobalInstall(join(root, "store", "links", cli))).toBe(false);
  expect(isGlobalInstall(join(sep, "usr", "local", "lib", cli))).toBe(true);
  expect(
    isGlobalInstall(join(homedir(), ".bun", "install", "global", cli)),
  ).toBe(true);
});

test("an auto-update starts once and never writes the on/off setting", async (): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), "broods-update-"));
  tempDirs.push(root);
  const settings = join(root, ".broods", "update.json");
  const cli = join(root, "lib", "node_modules", "broods", "dist", "cli");
  await mkdir(join(root, ".broods"));
  await mkdir(join(root, "bin"));
  await writeFile(join(root, "bin", "npm"), "#!/bin/sh\n", { mode: 0o755 });
  await writeFile(settings, '{ "automatic": true }', { mode: 0o444 });
  await Bun.build({
    entrypoints: [join(import.meta.dir, "..", "src", "cli", "update.ts")],
    outdir: cli,
    target: "node",
  });
  const patch = packageJson.version.replace(/\d+$/, (part): string =>
    String(Number(part) + 1),
  );
  const script = `
    globalThis.fetch = async () => Response.json({ version: "${patch}" });
    const { scheduleAutoUpdate } = await import(${JSON.stringify(join(cli, "update.js"))});
    await scheduleAutoUpdate();`;
  const run = async (): Promise<{ exitCode: number; stderr: string }> => {
    const proc = Bun.spawn({
      cmd: [process.execPath, "-e", script],
      env: { HOME: root, PATH: join(root, "bin") },
      stderr: "pipe",
    });
    const stderr = await new Response(proc.stderr).text();

    return { exitCode: await proc.exited, stderr: stderr };
  };

  const first = await run();
  const second = await run();

  expect(first.exitCode).toBe(0);
  expect(first.stderr).toContain(`broods ${patch} installs in the background`);
  expect(second).toEqual({ exitCode: 0, stderr: "" });
  expect(await readFile(settings, "utf8")).toBe('{ "automatic": true }');
});

test.each([
  ["pnpm-lock.yaml", "pnpm", ["add", "broods@1"]],
  ["yarn.lock", "yarn", ["add", "broods@1"]],
  ["bun.lock", "bun", ["add", "broods@1"]],
  ["package-lock.json", "npm", ["install", "broods@1"]],
])(
  "a project with %s upgrades through %s",
  async (lockfile, manager, args): Promise<void> => {
    const root = await mkdtemp(join(tmpdir(), "broods-update-"));
    tempDirs.push(root);
    await writeFile(join(root, lockfile), "", "utf8");
    const self = join(
      root,
      "node_modules",
      "broods",
      "dist",
      "cli",
      "index.js",
    );

    const target = updateTarget(root, self, "1.4.0");

    expect(target.manager).toBe(manager);
    expect(target.args).toEqual(args);
  },
);

// pnpm and bun's isolated linker run the CLI from a store with its own `node_modules`.
test("a copy in pnpm's store upgrades the project through pnpm", async (): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), "broods-update-"));
  tempDirs.push(root);
  await writeFile(join(root, "pnpm-lock.yaml"), "", "utf8");
  const self = join(
    root,
    "node_modules",
    ".pnpm",
    "broods@1.4.0",
    "node_modules",
    "broods",
    "dist",
    "cli",
    "index.js",
  );

  const target = updateTarget(root, self, "1.4.0");

  expect(target.manager).toBe("pnpm");
  expect(target.args).toEqual(["add", "broods@1"]);
});

// pnpm refuses a workspace-root add without `-w`.
test("a pnpm workspace updates the root dependency from the root", async (): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), "broods-update-"));
  tempDirs.push(root);
  await writeFile(join(root, "pnpm-lock.yaml"), "", "utf8");
  await writeFile(join(root, "pnpm-workspace.yaml"), "", "utf8");
  const self = join(root, "node_modules", "broods", "dist", "cli", "index.js");

  const target = updateTarget(join(root, "apps", "foo"), self, "1.4.0");

  expect(target.cwd).toBe(root);
  expect(target.args).toEqual(["add", "-w", "broods@1"]);
});

test("only an installed copy, not a monorepo build, counts as a release", (): void => {
  expect(
    isInstalledPackage(
      join(sep, "app", "node_modules", "broods", "dist", "cli", "index.js"),
    ),
  ).toBe(true);
  expect(
    isInstalledPackage(
      join(sep, "repo", "packages", "broods", "dist", "cli", "index.js"),
    ),
  ).toBe(false);
});
