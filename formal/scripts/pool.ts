import { spawn } from "node:child_process";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, homedir, tmpdir } from "node:os";
import { join } from "node:path";

// Test files run isolated from each other and each twin is checked alone, so both can run in
// separate processes at once: one per core on CI, half that on a machine with other work.
// `--jobs=N` or SPEC_JOBS sets how many.
const ASKED = Number(
  process.argv.find((arg) => arg.startsWith("--jobs="))?.slice(7) ??
    process.env["SPEC_JOBS"],
);
export const JOBS =
  Number.isInteger(ASKED) && ASKED > 0
    ? ASKED
    : process.env["CI"]
      ? availableParallelism()
      : Math.max(1, Math.floor(availableParallelism() / 2));
const LOCK_ROOT = join(homedir(), ".broods-local");
const LOCK_POLL_MS = 5_000;

export interface Finished {
  status: number | null;
  stdout: string;
}

// Holds the machine's one replay slot while `work` runs, waiting for a replay in another checkout
// to end first. A slot whose process is gone is free.
export async function alone<T>(work: () => Promise<T>): Promise<T> {
  const lock = join(LOCK_ROOT, "formal-replay.pid");
  mkdirSync(LOCK_ROOT, { recursive: true, mode: 0o700 });
  let told = false;
  while (!claimed(lock)) {
    if (!told)
      console.log(`waiting for another replay; if none runs, delete ${lock}`);
    told = true;
    await Bun.sleep(LOCK_POLL_MS);
  }
  try {
    return await work();
  } finally {
    rmSync(lock, { force: true });
  }
}

// One child process, without blocking the others that run beside it.
export function launch(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    input?: string;
    timeout?: number;
    quiet?: boolean;
    /** Adds what the child prints on stderr to `stdout`: `bun test` reports there. */
    withStderr?: boolean;
  },
): Promise<Finished> {
  // `bun test` drops what a full pipe refuses, so a long report goes through a file.
  const folder = options.withStderr
    ? mkdtempSync(join(tmpdir(), "spec-launch-"))
    : undefined;
  const report = folder === undefined ? undefined : join(folder, "output");
  const file = report === undefined ? undefined : openSync(report, "w");

  return new Promise<Finished>((resolve): void => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      timeout: options.timeout,
      killSignal: "SIGKILL",
      stdio: [
        "pipe",
        file ?? (options.quiet ? "ignore" : "pipe"),
        file ?? (options.quiet ? "ignore" : "inherit"),
      ],
    });
    const chunks: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer): void => {
      chunks.push(chunk);
    });
    child.on("error", (): void => {
      resolve({ status: null, stdout: "" });
    });
    child.on("close", (status): void => {
      resolve({
        status: status,
        stdout:
          report === undefined
            ? Buffer.concat(chunks).toString()
            : readFileSync(report, "utf8"),
      });
    });
    child.stdin?.on("error", (): void => {});
    child.stdin?.end(options.input ?? "");
  }).finally((): void => {
    if (file !== undefined) closeSync(file);
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  });
}

// Runs `work` over `items`, at most `limit` at once, and keeps the results in order. The first
// failure stops new work from starting and is thrown once the work under way has ended.
export async function pooled<T, R>(
  items: T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  const failures: unknown[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length && failures.length === 0) {
      const index = next;
      next += 1;
      try {
        results[index] = await work(items[index] as T);
      } catch (error) {
        failures.push(error);
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, () => worker()),
  );
  const failure = failures[0];
  if (failure !== undefined)
    throw failure instanceof Error
      ? failure
      : new Error("pooled work failed", { cause: failure });

  return results;
}

function claimed(lock: string): boolean {
  try {
    writeFileSync(lock, String(process.pid), { flag: "wx" });

    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (holderIsGone(lock)) rmSync(lock, { force: true });

  return false;
}

// A slot released since the failed claim reads as ENOENT, which leaves it to the next claim.
function holderIsGone(lock: string): boolean {
  try {
    process.kill(Number(readFileSync(lock, "utf8")), 0);

    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}
