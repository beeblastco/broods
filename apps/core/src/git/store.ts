// A repo's bare git directory lives on its own Byeol disk; core keeps a working copy of it on
// local disk for the git binary, synced down when the disk moved and up after every write.
// Core runs one replica, so the per-repo lock here serializes every write to a repo.

import {
  ByeolDisk,
  byeolServer,
  type ByeolDiskLimits,
} from "@broods/convex/model/byeol";
import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { optionalEnv, positiveIntegerEnv } from "../shared/env.ts";

const GENERATION_FILE = "broods-generation";
// Only these paths cross between disk and cache: never config, hooks or objects/info.
const SYNCED_PATH =
  /^(?!.*\.\.)(?:HEAD|packed-refs|refs\/[A-Za-z0-9._/-]{1,1000}|objects\/pack\/pack-[0-9a-f]{40,64}\.(?:pack|idx|rev)|objects\/[0-9a-f]{2}\/[0-9a-f]{38,62})$/;
const UPLOAD_CHUNK_BYTES = 32 * 1024 * 1024;
const REPACK_AFTER_PACKS = 32;
const CACHE_IDLE_MS = 30 * 60 * 1000;
const GIT_TIMEOUT_MS = 10 * 60 * 1000;

export const GIT_MAX_PUSH_BYTES = positiveIntegerEnv(
  "GIT_MAX_PUSH_BYTES",
  2 * 1024 * 1024 * 1024,
);

export interface RepoDisk {
  diskId: string;
}

export interface GitResult {
  code: number;
  stdout: Uint8Array;
  stderr: string;
}

interface FileStamp {
  size: number;
  mtimeMs: number;
}

interface CacheEntry {
  dir: string;
  generation: string | null;
  files: Map<string, FileStamp>;
  lock: RwLock;
  usedAt: number;
}

const entries = new Map<string, CacheEntry>();

/** The repo's cache, current with its disk, held shared until `release`. */
export async function openRepo(
  repo: RepoDisk,
): Promise<{ dir: string; release: () => void }> {
  const entry = await currentEntry(repo);
  const release = await entry.lock.shared();

  return { dir: entry.dir, release: release };
}

/**
 * Runs `write` alone on the repo's cache, then saves what it changed to the disk before any other
 * request sees the repo. A failed save drops the cache, so the next request reads the disk again.
 */
export async function writeRepo<T>(
  repo: RepoDisk,
  write: (dir: string) => Promise<T>,
): Promise<T> {
  const entry = entryFor(repo);
  const release = await entry.lock.exclusive();
  try {
    await syncDown(repo, entry);
    const result = await write(entry.dir);
    await syncUp(repo, entry);

    return result;
  } catch (err) {
    entry.generation = null;
    throw err;
  } finally {
    release();
  }
}

/** Makes the disk and its first files: a HEAD on `defaultBranch` and nothing else. */
export async function createRepoDisk(
  repo: RepoDisk,
  defaultBranch: string,
  limits: ByeolDiskLimits | undefined,
): Promise<void> {
  const disk = repoDisk(repo);
  await disk.create(undefined, limits);
  await disk.write("HEAD", `ref: refs/heads/${defaultBranch}\n`);
  await disk.write(GENERATION_FILE, crypto.randomUUID());
}

/** Deletes the disk now and forgets its cache. */
export async function destroyRepoDisk(repo: RepoDisk): Promise<void> {
  await repoDisk(repo).destroy({ purge: true });
  const entry = entries.get(repo.diskId);
  entries.delete(repo.diskId);
  if (entry) await rm(entry.dir, { recursive: true, force: true });
}

/**
 * Branches the source disk into `fork`, with the source held so no push lands half way. `head`
 * moves the fork's default branch there.
 */
export async function forkRepoDisk(
  source: RepoDisk,
  fork: RepoDisk,
  head: { branch: string; sha: string } | null,
): Promise<void> {
  const entry = entryFor(source);
  const release = await entry.lock.exclusive();
  try {
    const disk = repoDisk(source);
    const checkpoint = `fork-${fork.diskId}`;
    await disk.createCheckpoint(checkpoint);
    await disk.branch(checkpoint, fork.diskId);
  } finally {
    release();
  }
  const forked = repoDisk(fork);
  if (head) await forked.write(`refs/heads/${head.branch}`, `${head.sha}\n`);
  await forked.write(GENERATION_FILE, crypto.randomUUID());
}

export function repoDisk(repo: RepoDisk): ByeolDisk {
  return new ByeolDisk(byeolServer(), repo.diskId);
}

/** Runs git in `dir` with none of core's environment: no secrets reach it. */
export async function git(
  dir: string,
  args: readonly string[],
  options: { stdin?: Uint8Array | string; env?: Record<string, string> } = {},
): Promise<GitResult> {
  const proc = spawnGit(dir, args, options.env);
  if (options.stdin !== undefined) await proc.stdin.write(options.stdin);
  await proc.stdin.end();
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).bytes(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  return { code: code, stdout: stdout, stderr: stderr };
}

/** `git` that must succeed; its stdout as text. */
export async function gitText(
  dir: string,
  args: readonly string[],
  options: { stdin?: Uint8Array | string; env?: Record<string, string> } = {},
): Promise<string> {
  const result = await git(dir, args, options);
  if (result.code !== 0)
    throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`);

  return new TextDecoder().decode(result.stdout);
}

export function spawnGit(
  dir: string,
  args: readonly string[],
  env: Record<string, string> = {},
): Bun.Subprocess<"pipe", "pipe", "pipe"> {
  return Bun.spawn(["git", ...args], {
    cwd: dir,
    env: {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: cacheRoot(),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      LANG: "C",
      ...env,
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    timeout: GIT_TIMEOUT_MS,
  });
}

function cacheRoot(): string {
  return optionalEnv("GIT_CACHE_DIR") ?? join(tmpdir(), "broods-git");
}

async function currentEntry(repo: RepoDisk): Promise<CacheEntry> {
  const entry = entryFor(repo);
  const release = await entry.lock.exclusive();
  try {
    await syncDown(repo, entry);
  } finally {
    release();
  }

  return entry;
}

function entryFor(repo: RepoDisk): CacheEntry {
  const now = Date.now();
  for (const [diskId, idle] of entries)
    if (now - idle.usedAt > CACHE_IDLE_MS && idle.lock.idle()) {
      entries.delete(diskId);
      void rm(idle.dir, { recursive: true, force: true });
    }
  const existing = entries.get(repo.diskId);
  if (existing) {
    existing.usedAt = now;

    return existing;
  }
  const entry: CacheEntry = {
    dir: join(cacheRoot(), repo.diskId),
    generation: null,
    files: new Map(),
    lock: new RwLock(),
    usedAt: now,
  };
  entries.set(repo.diskId, entry);

  return entry;
}

async function initCache(dir: string): Promise<void> {
  await mkdir(join(dir, "objects", "pack"), { recursive: true });
  await mkdir(join(dir, "refs", "heads"), { recursive: true });
  await mkdir(join(dir, "refs", "tags"), { recursive: true });
  await writeFile(
    join(dir, "config"),
    [
      "[core]",
      "\trepositoryformatversion = 0",
      "\tbare = true",
      "\tlogAllRefUpdates = false",
      "\thooksPath = /dev/null",
      "[receive]",
      "\tunpackLimit = 1",
      "\tfsckObjects = true",
      `\tmaxInputSize = ${GIT_MAX_PUSH_BYTES}`,
      "[uploadpack]",
      "\tallowFilter = true",
      "\tallowAnySHA1InWant = true",
      "[gc]",
      "\tauto = 0",
      "",
    ].join("\n"),
  );
}

async function localFiles(dir: string): Promise<Map<string, FileStamp>> {
  const found = new Map<string, FileStamp>();
  const walk = async (relative: string): Promise<void> => {
    const names = await readdir(join(dir, relative), {
      withFileTypes: true,
    }).catch((): [] => []);
    for (const name of names) {
      const path = relative ? `${relative}/${name.name}` : name.name;
      if (name.isDirectory()) await walk(path);
      else if (name.isFile() && SYNCED_PATH.test(path)) {
        const info = await stat(join(dir, path));
        found.set(path, { size: info.size, mtimeMs: info.mtimeMs });
      }
    }
  };
  for (const top of ["HEAD", "packed-refs", "refs", "objects"]) {
    const info = await stat(join(dir, top)).catch((): null => null);
    if (info?.isDirectory()) await walk(top);
    else if (info?.isFile())
      found.set(top, { size: info.size, mtimeMs: info.mtimeMs });
  }

  return found;
}

// Packs before their indexes and objects before the refs naming them, so a disk cut off
// half way still reads as the repo before the write.
function uploadRank(path: string): number {
  if (path.endsWith(".pack")) return 0;
  if (path.startsWith("objects/pack/")) return 2;
  if (path.startsWith("objects/")) return 1;

  return 3;
}

async function syncDown(repo: RepoDisk, entry: CacheEntry): Promise<void> {
  const disk = repoDisk(repo);
  const marker = await disk.read(GENERATION_FILE);
  const generation = marker ? new TextDecoder().decode(marker) : null;
  if (generation !== null && generation === entry.generation) return;
  await initCache(entry.dir);
  const listed = (await disk.list()).filter(
    (file) => !file.isFolder && SYNCED_PATH.test(file.path),
  );
  const local = await localFiles(entry.dir);
  for (const file of listed) {
    const have = local.get(file.path);
    if (have && have.size === file.size && file.path.startsWith("objects/"))
      continue;
    const response = await disk.open(file.path);
    if (!response) continue;
    const target = join(entry.dir, file.path);
    await mkdir(dirname(target), { recursive: true });
    const partial = `${target}.download`;
    await Bun.write(partial, response);
    await rename(partial, target);
  }
  const names = new Set(listed.map((file) => file.path));
  for (const path of local.keys())
    if (!names.has(path)) await rm(join(entry.dir, path), { force: true });
  entry.files = await localFiles(entry.dir);
  entry.generation = generation;
}

async function syncUp(repo: RepoDisk, entry: CacheEntry): Promise<void> {
  const packs = [...(await localFiles(entry.dir)).keys()].filter((path) =>
    path.endsWith(".pack"),
  );
  if (packs.length > REPACK_AFTER_PACKS)
    await gitText(entry.dir, ["repack", "-a", "-d", "-q"]);
  const now = await localFiles(entry.dir);
  const changed = [...now]
    .filter(([path, stamp]) => {
      const before = entry.files.get(path);

      return (
        !before ||
        before.size !== stamp.size ||
        before.mtimeMs !== stamp.mtimeMs
      );
    })
    .map(([path]) => path)
    .sort((a, b) => uploadRank(a) - uploadRank(b));
  const removed = [...entry.files.keys()]
    .filter((path) => !now.has(path))
    .sort((a, b) => uploadRank(b) - uploadRank(a));
  if (changed.length === 0 && removed.length === 0) return;
  const disk = repoDisk(repo);
  for (const path of changed) await upload(disk, path, join(entry.dir, path));
  for (const path of removed) await disk.unlink(path);
  const generation = crypto.randomUUID();
  await disk.write(GENERATION_FILE, generation);
  entry.files = now;
  entry.generation = generation;
}

// Byeol takes 64 MiB a call, so a bigger file goes as a write and appends.
async function upload(
  disk: ByeolDisk,
  path: string,
  local: string,
): Promise<void> {
  const file = Bun.file(local);
  const size = file.size;
  await disk.write(
    path,
    await file.slice(0, Math.min(size, UPLOAD_CHUNK_BYTES)).bytes(),
  );
  for (let at = UPLOAD_CHUNK_BYTES; at < size; at += UPLOAD_CHUNK_BYTES)
    await disk.append(
      path,
      await file.slice(at, Math.min(size, at + UPLOAD_CHUNK_BYTES)).bytes(),
    );
}

/** Readers share a repo; a writer has it alone. First come, first served. */
class RwLock {
  #readers = 0;
  #writer = false;
  #queue: { write: boolean; grant: () => void }[] = [];

  idle(): boolean {
    return this.#readers === 0 && !this.#writer && this.#queue.length === 0;
  }

  async exclusive(): Promise<() => void> {
    await this.#wait(true);

    return (): void => {
      this.#writer = false;
      this.#drain();
    };
  }

  async shared(): Promise<() => void> {
    await this.#wait(false);
    let released = false;

    return (): void => {
      if (released) return;
      released = true;
      this.#readers--;
      this.#drain();
    };
  }

  #drain(): void {
    while (this.#queue.length > 0) {
      const next = this.#queue[0];
      if (!next) return;
      if (next.write ? this.#readers > 0 || this.#writer : this.#writer) return;
      this.#queue.shift();
      if (next.write) this.#writer = true;
      else this.#readers++;
      next.grant();
      if (next.write) return;
    }
  }

  #wait(write: boolean): Promise<void> {
    return new Promise((resolve): void => {
      this.#queue.push({ write: write, grant: resolve });
      this.#drain();
    });
  }
}
