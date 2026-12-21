import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const LINTABLE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const FORMATTABLE =
  /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|json|jsonc|md|yml|yaml)$/;
const TAIL_LINES = 60;
const RESIDUE = /^(?:plans|scratch)\/|\.(?:bak|orig|rej)$/;

// Root folders that are not workspaces but have their own type check script.
const ROOT_CHECKS: Record<string, string> = {
  "bench/": "bench:types",
  "oxlint-plugin-broods/": "lint:plugin:types",
  "scripts/": "scripts:check",
  "verification/": "verification:types",
};

interface Check {
  name: string;
  cmd: string[];
}

interface Result {
  name: string;
  ok: boolean;
  output: string;
  seconds: number;
}

// `bun run check:changed`: residue, lint, format and types for what this branch changed
// against origin/dev, plus uncommitted and untracked files. The cloud Stop hook and every session
// run it before saying done; CI still runs the full `bun run check`.
async function main(): Promise<void> {
  const files = await changedFiles();
  if (files.length === 0) {
    console.log("check:changed: no changed files.");
    return;
  }
  const checks = planChecks(files);
  console.log(
    `check:changed: ${files.length} files, ${checks.map((c) => c.name).join(", ")}`,
  );
  const residue = files.filter(
    (file) => RESIDUE.test(file) && existsSync(join(ROOT, file)),
  );
  const results = [
    {
      name: "residue",
      ok: residue.length === 0,
      output: `Plans, scratch files or backups in the change:\n${residue.join("\n")}`,
      seconds: 0,
    },
    ...(await Promise.all(checks.map(runCheck))),
  ];
  for (const result of results.filter((r) => !r.ok)) {
    console.log(`\n--- ${result.name} failed ---\n${tail(result.output)}`);
  }
  console.log("\ncheck:changed summary:");
  for (const result of results) {
    console.log(
      `  ${result.ok ? "ok  " : "FAIL"} ${result.name} (${result.seconds}s)`,
    );
  }
  if (results.some((r) => !r.ok)) process.exit(1);
}

// One check per changed workspace, plus lint, format and comment density over the files.
function planChecks(files: string[]): Check[] {
  const present = files.filter((file) => existsSync(join(ROOT, file)));
  const lintable = present.filter((file) => LINTABLE.test(file));
  const formattable = present.filter((file) => FORMATTABLE.test(file));
  const checks: Check[] = [];
  if (lintable.length > 0) {
    checks.push({
      name: "lint:types",
      cmd: [
        "bun",
        "--bun",
        "oxlint",
        "--type-aware",
        "--report-unused-disable-directives-severity=error",
        "--no-error-on-unmatched-pattern",
        ...lintable,
      ],
    });
  }
  if (files.some((file) => LINTABLE.test(file))) {
    checks.push({
      name: "comments:check",
      cmd: ["bun", "run", "comments:check"],
    });
  }
  if (formattable.length > 0) {
    checks.push({
      name: "format:check",
      cmd: [
        "bunx",
        "oxfmt",
        "--check",
        "--no-error-on-unmatched-pattern",
        ...formattable,
      ],
    });
  }
  for (const pkg of new Set(
    files.map(workspaceOf).filter((name) => name !== null),
  )) {
    checks.push({
      name: `${pkg} check`,
      cmd: ["bun", "run", "--filter", pkg, "check"],
    });
  }
  for (const [prefix, script] of Object.entries(ROOT_CHECKS)) {
    if (files.some((file) => file.startsWith(prefix))) {
      checks.push({ name: script, cmd: ["bun", "run", script] });
    }
  }

  return checks;
}

async function changedFiles(): Promise<string[]> {
  const base = (
    await git(["merge-base", "HEAD", "origin/dev"]).catch(() => "")
  ).trim();
  if (!base) {
    console.error(
      "check:changed: no origin/dev to compare against. Run `git fetch origin dev`, or `bun run check` for everything.",
    );
    process.exit(1);
  }
  // --no-renames lists both sides of a move, so the workspace a file left is checked too.
  const lists = await Promise.all([
    git([
      "diff",
      "-z",
      "--name-only",
      "--no-renames",
      "--diff-filter=ACMD",
      base,
    ]),
    git(["ls-files", "-z", "--others", "--exclude-standard"]),
  ]);
  const files = lists
    .join("\0")
    .split("\0")
    .filter((line) => line !== "");

  return [...new Set(files)].filter((file) => !file.includes("/_generated/"));
}

async function git(args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr}`);

  return stdout;
}

async function runCheck(check: Check): Promise<Result> {
  const started = performance.now();
  const proc = Bun.spawn(check.cmd, {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  return {
    name: check.name,
    ok: code === 0,
    output: `${stdout}${stderr}`,
    seconds: Math.round((performance.now() - started) / 100) / 10,
  };
}

function tail(text: string): string {
  return text.trimEnd().split("\n").slice(-TAIL_LINES).join("\n");
}

// The package name of the nearest apps/* or packages/* workspace above a file, if it has a check.
function workspaceOf(file: string): string | null {
  for (let dir = dirname(file); dir !== "."; dir = dirname(dir)) {
    const manifest = join(ROOT, dir, "package.json");
    if (!/^(apps|packages)\/[^/]+$/.test(dir) || !existsSync(manifest))
      continue;
    const pkg: { name?: string; scripts?: Record<string, string> } = JSON.parse(
      readFileSync(manifest, "utf8"),
    );

    return pkg.scripts?.check !== undefined && pkg.name !== undefined
      ? pkg.name
      : null;
  }

  return null;
}

await main();
