// A workspace's mount in a sandbox, from first command to delete: every executor builds its
// `byeol session` commands, reads their answers and keeps commands and captures apart here.

import { posix } from "node:path";
import { workspaceDiskBase } from "@broods/convex/model/byeol";
import { ClientError } from "@broods/convex/model/clientError";
import { toErrorMessage } from "../../shared/errors.ts";
import { byeolMountTarget } from "./byeol-mount.ts";
import { mountAttribution } from "./s3-mount.ts";
import type { SandboxExecutorConfig, SandboxRunRequest } from "./types.ts";
import { shellQuote } from "./utils.ts";

/** Exit code of a `byeol session` whose writes are gone: trying again saves nothing. */
export const WRITES_LOST_EXIT = 3;
const NEEDS_ROOT_EXIT = 6;
// How long a snapshot, a pause or a release waits for the commands that already run.
const LEAVE_WAIT_MS = 30_000;
const STOP_USERS_SECONDS = 10;
/** The longest `byeol session up` waits: for the server, or for a killed mount's place. */
export const SESSION_WAIT_SECONDS = 30;

// The newest notice a reader got per sandbox: its next `up` acknowledges it. Lost with core, the
// notice is only told again.
const told = new Map<string, number>();
// By sandbox. Core runs one replica, so it sees every command.
const gates = new Map<string, Gate>();

/** Runs a script in a sandbox as an exec of its own. */
export type SandboxShell = (
  script: string,
  env?: Record<string, string>,
) => Promise<ShellResult>;

/** How a sandbox runs a session command, and the folder its workspaces are in. */
export interface SandboxSessions {
  shell: SandboxShell;
  root: string;
}

export interface ShellResult {
  /** Missing when the script was killed. */
  exitCode?: number | null;
  stdout: string;
  stderr: string;
}

/** What `byeol session flush` or `down` left: 0 saved, `WRITES_LOST_EXIT` gone, else try again. */
export interface SessionEnd {
  exitCode: number;
  output: string;
}

/** Writes lost before a command. It comes back with every command until `tellNotice`. */
export interface WorkspaceNotice {
  /** The sandbox and the mount it is about. */
  mount: string;
  id: number;
  text: string;
}

export interface WorkspaceMount {
  /** The mount point as a shell word. */
  path: string;
  notice?: WorkspaceNotice;
}

interface Gate {
  inside: Set<Promise<unknown>>;
  closed?: Promise<void>;
}

/** One mount in the `--json` answer of `byeol session`. */
interface SessionAnswer {
  mount: string;
  notice: { id: number; text: string } | null;
  needs_root: string[];
  error: string | null;
}

/**
 * Runs `work` once no command is left in the sandbox and holds new ones back meanwhile. With
 * `stop`, those inside are stopped and never refuse it; without, they do after `LEAVE_WAIT_MS`.
 */
export async function closeSandbox<T>(
  sandboxId: string,
  work: () => Promise<T>,
  stop?: () => Promise<unknown>,
): Promise<T> {
  while (gates.get(sandboxId)?.closed) await gates.get(sandboxId)?.closed;
  const gate = gateOf(sandboxId);
  const { promise, resolve } = Promise.withResolvers<void>();
  gate.closed = promise;
  try {
    if (stop && gate.inside.size > 0) await stop().catch((): void => {});
    if (!(await emptied(gate)) && !stop)
      throw new ClientError(
        "A command still runs in this sandbox. Wait for it to end, then try again",
        "conflict",
      );

    return await work();
  } finally {
    gate.closed = undefined;
    if (gate.inside.size === 0) gates.delete(sandboxId);
    resolve();
  }
}

/**
 * Runs a command in the sandbox, from before its mount token is made until it returned. The mounts
 * of a `throwaway` sandbox are ended after it, error or not.
 */
export async function inSandbox<T>(
  sandboxId: string,
  work: () => Promise<T>,
  throwaway?: SandboxSessions,
): Promise<T> {
  while (gates.get(sandboxId)?.closed) await gates.get(sandboxId)?.closed;
  const gate = gateOf(sandboxId);
  const running = throwaway ? thenEnd(throwaway, work) : work();
  gate.inside.add(running);
  try {
    return await running;
  } finally {
    gate.inside.delete(running);
    if (gate.inside.size === 0 && !gate.closed) gates.delete(sandboxId);
  }
}

/** `code` as a script that runs in the mounted workspace or, where none is mounted, not at all. */
export function inWorkspace(path: string | undefined, code: string): string {
  return path
    ? `exec byeol session exec ${path} -- bash -c ${shellQuote(code)}`
    : code;
}

/**
 * Leaves the request's workspace mounted with a fresh token; undefined when it has none.
 * `mountPath` answers a shell word. The token rides only this exec's env, never a command's.
 */
export async function mountWorkspace(
  { shell, root }: SandboxSessions,
  config: Pick<SandboxExecutorConfig, "storage" | "controlPlane">,
  request: Pick<SandboxRunRequest, "namespace" | "metadata">,
  sub: string,
  mountPath = (_diskId: string): string =>
    shellQuote(`${root}/${request.namespace}`),
): Promise<WorkspaceMount | undefined> {
  if (!request.namespace) return undefined;
  const { server, tls, disk, token } = await byeolMountTarget(
    config.storage,
    request.namespace,
    mountAttribution(config, request),
    sub,
  );
  const path = mountPath(disk);
  const mount = `${sub} ${path}`;
  const up = (): Promise<{ exitCode: number; mounts: SessionAnswer[] }> =>
    session(
      shell,
      `exec byeol session up --json --server ${shellQuote(server)}${tls ? " --tls" : ""}${ackFlag(mount)} ${path}`,
      { BYEOL_TOKEN: token },
    );
  let answer = await up();
  if (answer.exitCode === NEEDS_ROOT_EXIT) {
    const folders = answer.mounts[0]?.needs_root.map(shellQuote).join(" ");
    await shell(
      `sudo mkdir -p ${folders} && sudo chown "$(id -u):$(id -g)" ${folders}`,
    );
    answer = await up();
  }
  if (answer.exitCode !== 0 || !answer.mounts[0])
    throw new Error(
      `The workspace could not be mounted, so nothing was run: ${sessionText(answer.mounts)}`,
    );
  const { notice } = answer.mounts[0];

  return {
    path: path,
    ...(notice ? { notice: { mount: mount, ...notice } } : {}),
  };
}

/** Ships what every mount under `root` holds and leaves it mounted, before a pause. */
export async function flushSessions(
  sessions: SandboxSessions,
): Promise<SessionEnd> {
  return await sessionEnd(sessions, "flush");
}

/** Stops what uses the mounts under `root`, saves them and takes them down, before a delete. */
export async function endSessions(
  sessions: SandboxSessions,
): Promise<SessionEnd> {
  return await sessionEnd(sessions, `down --stop-users ${STOP_USERS_SECONDS}`);
}

/**
 * Takes every mount down and its token and cache off the disk, before the disk is copied: whoever
 * boots the copy must not get them. Throws while something uses a mount or was not saved.
 */
export async function clearSessions(sessions: SandboxSessions): Promise<void> {
  const { exitCode, output } = await sessionEnd(sessions, "down --clear");
  if (exitCode !== 0)
    throw new ClientError(`Nothing was captured: ${output}`, "conflict");
}

/** What a tool puts before its answer. The notice counts as told from then on. */
export function tellNotice({ notice }: { notice?: WorkspaceNotice }): string {
  if (!notice) return "";
  told.set(notice.mount, notice.id);

  return `Before this command, writes to this workspace were lost: ${notice.text}\n`;
}

/** Where a command has to find a workspace: its own, or the one its sandbox is reserved for. */
export function workspacePoint(
  mount: WorkspaceMount | undefined,
  reservedDir?: string,
): string | undefined {
  if (mount || !reservedDir) return mount?.path;

  return workspaceDiskBase(posix.basename(reservedDir))
    ? shellQuote(reservedDir)
    : undefined;
}

/** The newest notice of `mount` a reader got. */
export function toldNotice(mount: string): number | undefined {
  return told.get(mount);
}

function ackFlag(mount: string): string {
  const id = told.get(mount);

  return id === undefined ? "" : ` --ack ${id}`;
}

// False when some are still inside after `LEAVE_WAIT_MS`.
async function emptied(gate: Gate): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const timer = setTimeout((): void => resolve(false), LEAVE_WAIT_MS);
  void Promise.allSettled(gate.inside).then((): void => resolve(true));
  try {
    return await promise;
  } finally {
    clearTimeout(timer);
  }
}

function gateOf(sandboxId: string): Gate {
  const gate = gates.get(sandboxId) ?? { inside: new Set() };
  gates.set(sandboxId, gate);

  return gate;
}

async function session(
  shell: SandboxShell,
  script: string,
  env?: Record<string, string>,
): Promise<{ exitCode: number; mounts: SessionAnswer[] }> {
  const { exitCode, stdout, stderr } = await shell(script, env);
  // A login shell may print before it.
  const json = stdout.trim().split("\n").at(-1) ?? "";
  if (typeof exitCode === "number" && json.startsWith("{")) {
    const answer = JSON.parse(json) as
      | SessionAnswer
      | { mounts: SessionAnswer[] };

    return {
      exitCode: exitCode,
      mounts: "mounts" in answer ? answer.mounts : [answer],
    };
  }
  if (exitCode === 0) return { exitCode: 0, mounts: [] };
  const why = stderr.trim();
  if (typeof exitCode !== "number")
    throw new Error(`the workspace did not answer in time: ${why}`);
  if (exitCode === 7) throw new Error(why);
  throw new Error(
    `this sandbox has no byeol that knows "byeol session", so it cannot hold a workspace: put a current byeol and fusermount3 in its image (exit ${exitCode}: ${why})`,
  );
}

// A sandbox without byeol never held a workspace.
async function sessionEnd(
  { shell, root }: SandboxSessions,
  command: string,
): Promise<SessionEnd> {
  const { exitCode, mounts } = await session(
    shell,
    `command -v byeol >/dev/null || exit 0; exec byeol session ${command} --json --all ${shellQuote(root)}`,
  );

  return { exitCode: exitCode, output: sessionText(mounts) };
}

function sessionText(mounts: SessionAnswer[]): string {
  return mounts
    .flatMap(({ mount, error, notice }): string[] =>
      [error, notice?.text]
        .filter((text): text is string => !!text)
        .map((text): string => `${mount}: ${text}`),
    )
    .join("\n");
}

// After a failed run its own error stays the error, and names what could not be saved too.
async function thenEnd<T>(
  sessions: SandboxSessions,
  work: () => Promise<T>,
): Promise<T> {
  const [ran] = await Promise.allSettled([work()]);
  const unsaved = await endSessions(sessions).then(
    ({ exitCode, output }): string => (exitCode === 0 ? "" : output),
    toErrorMessage,
  );
  const why = `the workspace's last writes may not be saved: ${unsaved}`;
  if (ran.status === "fulfilled") {
    if (unsaved) throw new Error(why);

    return ran.value;
  }
  if (unsaved && ran.reason instanceof Error)
    ran.reason.message += `\n(${why})`;
  throw ran.reason;
}
