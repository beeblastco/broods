import { spawn } from "node:child_process";
import { existsSync, openSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { USER_CONFIG_PATH } from "../config.ts";
import packageJson from "../../package.json" with { type: "json" };
import { printWarning } from "./output.ts";
import { positionalArgs } from "./utils.ts";

const VERSION = packageJson.version;
const CACHE_PATH = join(dirname(USER_CONFIG_PATH), "update-check.json");
const SETTINGS_PATH = join(dirname(USER_CONFIG_PATH), "update.json");
const AUTO_LOG_PATH = join(dirname(USER_CONFIG_PATH), "update.log");
const CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const BUN_GLOBAL_SEGMENT = `${sep}.bun${sep}install${sep}global${sep}`;
const REGISTRY_URL = "https://registry.npmjs.org/broods/latest";
const NODE_MODULES_SEGMENT = `${sep}node_modules${sep}`;
// A version check never stalls a sync: past this the notice is just skipped.
const REGISTRY_TIMEOUT_MS = 2_000;
// First match wins, so a project that holds two lockfiles picks the same one each run.
const LOCKFILES: readonly (readonly [string, PackageManager])[] = [
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
];

export const UPDATE_HELP = `Usage: broods update
       broods update auto [on|off]

Installs the newest published broods of the major you are running, with the
package manager that installed it (bun or npm, or the one a project's lockfile
names: bun, pnpm or yarn). Global installs are replaced in place; inside a
project the dependency is upgraded instead. A new major is only announced.

auto on makes a global install update itself: once a day a command checks npm,
and a newer patch of the minor you run installs in the background after that
command ends (log in ~/.broods/update.log). New minors and majors still wait for
\`broods update\`, and a project dependency stays where its lockfile has it.
auto with no value prints the setting. It is off by default.`;
export const UPDATE_VERBS = ["auto"] as const;

type PackageManager = "bun" | "npm" | "pnpm" | "yarn";

export interface UpdateTarget {
  manager: PackageManager;
  global: boolean;
  command: string;
  /** The project root for a project install, so a workspace child's manifest is untouched. */
  cwd: string;
  args: string[];
}

interface CachedCheck {
  checkedAt: number;
  latest: string;
  /** Auto-update started this version, so a failing install is retried daily, not per command. */
  attempted?: boolean;
}

interface UpdateSettings {
  automatic: boolean;
}

// A stable release beats its own prerelease: `broods@latest` takes you off an rc, never onto one.
export function isNewerVersion(candidate: string, current: string): boolean {
  const left = releaseTriple(candidate);
  const right = releaseTriple(current);
  for (let index = 0; index < 3; index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    if (a !== b) return a > b;
  }

  return !isPrerelease(candidate) && isPrerelease(current);
}

// Cached for a day so the check on every `broods dev` is free. Never throws.
export async function latestPublishedVersion(
  options: { maxAgeMs?: number } = {},
): Promise<string | null> {
  const cached = await readCachedCheck();
  const maxAge = options.maxAgeMs ?? CACHE_MAX_AGE_MS;
  if (cached && Date.now() - cached.checkedAt < maxAge) return cached.latest;
  const fetched = await fetchLatestVersion();
  if (fetched === null) return cached?.latest ?? null;
  await writeCachedCheck({ checkedAt: Date.now(), latest: fetched });

  return fetched;
}

export function majorVersion(version: string): number {
  return releaseTriple(version)[0] ?? 0;
}

// An installed package, not a monorepo build: a workspace version is never the released one.
export function isInstalledPackage(
  self = fileURLToPath(import.meta.url),
): boolean {
  return self.includes(NODE_MODULES_SEGMENT);
}

// Only bun's and npm's own global folders, whatever the cwd: a project copy, npx's cache and
// another manager's global store must never trigger an unattended `-g` install.
export function isGlobalInstall(
  self = fileURLToPath(import.meta.url),
): boolean {
  if (self.includes(BUN_GLOBAL_SEGMENT)) return true;
  const root = self.slice(0, self.indexOf(NODE_MODULES_SEGMENT));
  if (process.platform === "win32") return existsSync(join(root, "broods.cmd"));

  return basename(root) === "lib" && !existsSync(join(root, "package.json"));
}

// The first `node_modules` in this module's path is the project root, even in pnpm's and bun's
// isolated stores. From inside that root, update upgrades the dependency instead of putting a
// second copy on the PATH. It stays on the running major: a new one can break the project.
export function updateTarget(
  cwd = resolve(process.cwd()),
  self = fileURLToPath(import.meta.url),
  version = VERSION,
  range: "major" | "minor" = "major",
): UpdateTarget {
  const markerAt = self.indexOf(NODE_MODULES_SEGMENT);
  const projectRoot = markerAt === -1 ? null : self.slice(0, markerAt);
  const local =
    projectRoot === null
      ? self.startsWith(`${cwd}${sep}`)
      : cwd === projectRoot || cwd.startsWith(`${projectRoot}${sep}`);
  const bunGlobal = self.includes(BUN_GLOBAL_SEGMENT);
  const root = projectRoot ?? cwd;
  const manager: PackageManager = local
    ? lockfileManager(root)
    : bunGlobal
      ? "bun"
      : "npm";
  const verb = manager === "npm" ? "install" : "add";
  // pnpm refuses to add to a workspace root without `-w`.
  const rootFlag =
    manager === "pnpm" && existsSync(join(root, "pnpm-workspace.yaml"))
      ? ["-w"]
      : [];
  // `broods@0` is the X-range `^0`, spelled without the caret cmd.exe eats.
  const [major, minor] = releaseTriple(version);
  const spec =
    range === "major"
      ? `broods@${major ?? 0}`
      : `broods@~${major ?? 0}.${minor ?? 0}`;

  return {
    manager: manager,
    global: !local,
    command: manager,
    cwd: local ? root : cwd,
    args: local ? [verb, ...rootFlag, spec] : [verb, "-g", spec],
  };
}

// With auto-update on, a newer patch of the running minor installs once this command exits.
export async function scheduleAutoUpdate(): Promise<void> {
  if (!isInstalledPackage()) return;
  if (!(await readSettings()).automatic) return;
  const latest = await latestPublishedVersion();
  if (latest === null || !(await autoInstallable(latest))) return;
  const check = await readCachedCheck();
  if (check === null || check.attempted) return;
  let log: number;
  try {
    await writeFile(
      CACHE_PATH,
      `${JSON.stringify({ ...check, attempted: true })}\n`,
      "utf8",
    );
    log = openSync(AUTO_LOG_PATH, "a");
  } catch {
    // An unrecorded attempt would install again on every command.
    return;
  }
  const target = updateTarget(undefined, undefined, VERSION, "minor");
  process.once("exit", (): void => {
    spawn(target.command, target.args, {
      cwd: target.cwd,
      detached: true,
      stdio: ["ignore", log, log],
      shell: process.platform === "win32",
    }).unref();
  });
  console.error(
    `broods ${latest} installs in the background when this command ends (auto-update is on).`,
  );
}

export async function updateCommand(args: string[]): Promise<void> {
  const [verb, value] = positionalArgs(args);
  if (verb === "auto") return await autoSetting(value);
  if (verb !== undefined)
    throw new Error(`Unknown update verb: ${verb}\n\n${UPDATE_HELP}`);
  const latest = await latestPublishedVersion({ maxAgeMs: 0 });
  if (latest === null) {
    throw new Error(
      "Could not reach the npm registry to check for a newer broods.",
    );
  }
  if (!isNewerVersion(latest, VERSION)) {
    console.log(`broods v${VERSION} is already the newest release.`);

    return;
  }

  const target = updateTarget();
  const major = majorVersion(VERSION);
  const sameMajor = majorVersion(latest) === major;
  const next = sameMajor ? latest : `the newest ${major}.x`;
  console.log(
    `Updating broods ${VERSION} → ${next} ${target.global ? "globally" : "in this project"}`,
  );
  console.log(`$ ${[target.command, ...target.args].join(" ")}`);
  await new Promise<void>((resolveInstall, reject): void => {
    // Every manager is a `.cmd` shim on Windows, which only a shell can run.
    const child = spawn(target.command, target.args, {
      cwd: target.cwd,
      stdio: "inherit",
      shell: process.platform === "win32",
    });
    child.on("error", reject);
    child.on("exit", (code): void => {
      if (code === 0) {
        resolveInstall();

        return;
      }
      reject(
        new Error(`${target.command} exited with code ${code ?? "unknown"}`),
      );
    });
  });
  console.log(`broods ${sameMajor ? latest : `${major}.x`} installed.`);
  if (!sameMajor) {
    printWarning(
      `broods ${latest} is a new major version. Install broods@${majorVersion(latest)} yourself to move to it.`,
    );
  }
}

export async function warnOnOutdatedCli(): Promise<void> {
  // A monorepo build's workspace version is never the released one, so it would always nag.
  if (!isInstalledPackage()) return;
  const latest = await latestPublishedVersion();
  if (latest === null || !isNewerVersion(latest, VERSION)) return;
  if (await autoInstallable(latest)) return;
  printWarning(
    `broods ${latest} is out, you are on ${VERSION}. Run \`broods update\`.`,
  );
}

async function autoInstallable(latest: string): Promise<boolean> {
  const [major, minor] = releaseTriple(latest);
  const [runningMajor, runningMinor] = releaseTriple(VERSION);

  return (
    (await readSettings()).automatic &&
    isGlobalInstall() &&
    updateTarget().global &&
    !isPrerelease(latest) &&
    major === runningMajor &&
    minor === runningMinor &&
    isNewerVersion(latest, VERSION)
  );
}

async function autoSetting(value: string | undefined): Promise<void> {
  if (value !== undefined && value !== "on" && value !== "off")
    throw new Error(`broods update auto takes on or off, not ${value}`);
  if (value !== undefined) await writeSettings({ automatic: value === "on" });
  const { automatic } = await readSettings();
  console.log(
    automatic
      ? "Auto-update is on: new patches of a global install install themselves."
      : "Auto-update is off. Run `broods update` to update.",
  );
}

async function fetchLatestVersion(): Promise<string | null> {
  try {
    const response = await fetch(REGISTRY_URL, {
      signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
      headers: { accept: "application/json" },
    });
    if (!response.ok) return null;
    const manifest = (await response.json()) as { version?: unknown };

    return typeof manifest.version === "string" ? manifest.version : null;
  } catch {
    return null;
  }
}

function isPrerelease(version: string): boolean {
  return version.includes("-");
}

async function readCachedCheck(): Promise<CachedCheck | null> {
  try {
    const cached = JSON.parse(
      await readFile(CACHE_PATH, "utf8"),
    ) as Partial<CachedCheck>;
    if (typeof cached.latest !== "string") return null;
    if (typeof cached.checkedAt !== "number") return null;

    return {
      checkedAt: cached.checkedAt,
      latest: cached.latest,
      attempted: cached.attempted === true,
    };
  } catch {
    return null;
  }
}

async function readSettings(): Promise<UpdateSettings> {
  try {
    return {
      automatic: false,
      ...(JSON.parse(
        await readFile(SETTINGS_PATH, "utf8"),
      ) as Partial<UpdateSettings>),
    };
  } catch {
    return { automatic: false };
  }
}

function lockfileManager(root: string): PackageManager {
  const match = LOCKFILES.find(([file]): boolean =>
    existsSync(join(root, file)),
  );

  return match?.[1] ?? "npm";
}

function releaseTriple(version: string): number[] {
  const [release] = version.trim().replace(/^v/, "").split("-");

  return (release ?? "")
    .split(".")
    .slice(0, 3)
    .map((part): number => Number.parseInt(part, 10) || 0);
}

async function writeCachedCheck(check: CachedCheck): Promise<void> {
  try {
    await mkdir(dirname(CACHE_PATH), { recursive: true });
    await writeFile(CACHE_PATH, `${JSON.stringify(check)}\n`, "utf8");
  } catch {
    // An unwritable cache only means the next command re-checks.
  }
}

async function writeSettings(settings: UpdateSettings): Promise<void> {
  await mkdir(dirname(SETTINGS_PATH), { recursive: true });
  await writeFile(SETTINGS_PATH, `${JSON.stringify(settings)}\n`, "utf8");
}
