// A workspace's mount in a sandbox, from first command to delete: every executor builds its
// `file-system session` commands, reads their answers and keeps commands and captures apart here.

import { WORKSPACE_FULL } from "@broods/convex/model/fileSystem";
import { ClientError } from "@broods/convex/model/clientError";
import { toErrorMessage } from "../../shared/errors.ts";
import {
  endSandboxTokens,
  fileSystemMountTarget,
} from "./file-system-mount.ts";
import { mountAttribution } from "./s3-mount.ts";
import type {
  SandboxExecutorConfig,
  SandboxReservationRef,
  SandboxRunRequest,
} from "./types.ts";
import { answerAfter, requestNamespace, shellQuote } from "./utils.ts";

/** Exit code of a `file-system session` whose writes are gone: trying again saves nothing. */
export const WRITES_LOST_EXIT = 3;
/** A text that already says what to do about a full workspace. */
export const SAYS_FULL = /the workspace is full[:,] delete files/i;
const NEEDS_ROOT_EXIT = 6;
const BAD_CALL_EXIT = 7;
// How long a snapshot, a pause or a release waits for the commands that already run.
const LEAVE_WAIT_MS = 30_000;
const STOP_USERS_SECONDS = 10;
/** The `--timeout` of `session up`: the file server's own default. */
export const SESSION_WAIT_SECONDS = 30;
// The `--timeout` of a `flush` or `down`, for each mount: a burst on a slow line takes a minute. A
// release may need it twice and `LEAVE_WAIT_MS`, before core's server drops the call at 255 s.
const SAVE_WAIT_SECONDS = 90;
// What a sandbox may take past that to run the command and answer.
const ANSWER_SLACK_SECONDS = 15;
const TOLD_MAX = 10_000;

// The newest notice a reader got per sandbox: its next `up` acknowledges it. Lost with core, past
// `TOLD_MAX` or in another pod, the notice is only told again.
const told = new Map<string, number>();
// By workspace: writes lost with a sandbox that was deleted, for the next reader in the new one.
// Another pod does not tell them; the audit event stays.
const owed = new Map<string, string>();
// By sandbox, the commands of this pod: during a deploy a second one runs its own beside them.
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
  /** Ends every mount in place of a command: a MicroVM runs one at a time. */
  end?: SandboxShell;
}

export interface ShellResult {
  /** Missing when the script was killed. */
  exitCode?: number | null;
  stdout: string;
  stderr: string;
}

/**
 * What `file-system session flush` or `down` left: 0 saved, `WRITES_LOST_EXIT` gone, else try
 * again.
 */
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
  /** Set when `text` holds what this workspace is owed. */
  workspace?: string;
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

/** One mount in the `--json` answer of `file-system session`. */
interface SessionAnswer {
  mount: string;
  notice: { id: number; text: string } | null;
  needs_root: string[];
  error: string | null;
}

/**
 * Copies a sandbox's disk with its mounts down and no live token in the copy. A command of another
 * core pod may mount again meanwhile, so the tokens the sandbox got up to the copy are ended after
 * it. `drop` deletes a copy for which that failed.
 */
export async function captureSandbox<T>(
  sandboxId: string,
  workspace: string | undefined,
  open: () => Promise<SandboxSessions>,
  capture: () => Promise<T>,
  drop: (copy: T) => Promise<unknown>,
): Promise<T> {
  return await closeSandbox(sandboxId, async () => {
    await clearSessions(await open());
    const copy = await capture();
    if (workspace)
      await endSandboxTokens(workspace, sandboxId).catch(
        async (error: unknown): Promise<never> => {
          await drop(copy).catch((): void => {});
          throw new ClientError(
            `Nothing was captured: the tokens the sandbox had could not be ended: ${toErrorMessage(error)}`,
            "service_unavailable",
          );
        },
      );

    return copy;
  });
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
    ? `exec file-system session exec ${path} -- bash -c ${shellQuote(code)}`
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
  const { server, tls, disk, token } = await fileSystemMountTarget(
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
      `exec file-system session up --json --server ${shellQuote(server)}${tls ? " --tls" : ""}${ackFlag(mount)} ${path}`,
      SESSION_WAIT_SECONDS,
      { FILE_SYSTEM_TOKEN: token },
    );
  let answer = await up();
  const needsRoot = answer.mounts[0]?.needs_root ?? [];
  if (answer.exitCode === NEEDS_ROOT_EXIT && needsRoot.length > 0) {
    const folders = needsRoot.map(shellQuote).join(" ");
    await shell(
      `sudo mkdir -p ${folders} && sudo chown "$(id -u):$(id -g)" ${folders}`,
    );
    answer = await up();
  }
  if (answer.exitCode !== 0 || !answer.mounts[0])
    throw new Error(
      `The workspace could not be mounted, so nothing was run: ${sessionText(answer.mounts) || `file-system session up ended with ${answer.exitCode}`}`,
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
  if (!sessions.end)
    return await sessionEnd(
      sessions,
      `down --stop-users ${STOP_USERS_SECONDS}`,
    );
  const { exitCode, mounts } = await session(
    sessions.end,
    "",
    SAVE_WAIT_SECONDS,
  );

  return { exitCode: exitCode, output: sessionText(mounts) };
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

/** A sandbox was deleted with writes to `workspace` it could not save: the next command says so. */
export function oweNotice(workspace: string, text: string): void {
  const before = owed.get(workspace);
  owed.set(workspace, before ? `${before}\n${text}` : text);
}

/** What a tool puts before its answer. The notice counts as told from then on. */
export function tellNotice({ notice }: { notice?: WorkspaceNotice }): string {
  if (!notice) return "";
  if (notice.workspace) owed.delete(notice.workspace);
  if (notice.mount) told.set(notice.mount, notice.id);
  if (told.size > TOLD_MAX) told.delete(told.keys().next().value ?? "");

  return `About this workspace, from before this command: ${withFullNote(notice.text)}\n`;
}

/** `text` with what to do about it when it tells of a write past the disk's limit (EDQUOT). */
export function withFullNote(text: string): string {
  return /disk quota exceeded|the disk is over its limit/i.test(text) &&
    !SAYS_FULL.test(text)
    ? `${text}\n${WORKSPACE_FULL}: delete files to write more`
    : text;
}

/** `result` with what `workspace` is still owed from a sandbox that was deleted. */
export function withOwed<T extends { notice?: WorkspaceNotice }>(
  workspace: string | undefined,
  result: T,
): T {
  const lost = workspace && owed.get(workspace);
  if (!lost) return result;
  const { mount, id, text } = result.notice ?? { mount: "", id: 0, text: "" };
  const notice = { mount: mount, id: id, workspace: workspace };

  return { ...result, notice: { ...notice, text: `${lost}\n${text}`.trim() } };
}

/** Where every command of a sandbox made for a workspace runs, also one that asks for none. */
export function workspacePoint(
  mountRoot: string | undefined,
  request: SandboxReservationRef,
): string | undefined {
  return mountRoot === undefined
    ? undefined
    : shellQuote(`${mountRoot}/${requestNamespace(request)}`);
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

// An image without file-system never mounted anything, unless a mount left its folder under `root`.
function nothingWithoutFileSystem(root: string): string {
  const folders = ["", "/*", "/*/*", "/*/*/*"]
    .map((depth): string => `${shellQuote(root)}${depth}/.*.file-system`)
    .join(" ");

  return `if ! command -v file-system >/dev/null; then for d in ${folders}; do [ -e "$d" ] && break; done; [ -e "$d" ] || { echo '{"mounts":[]}'; exit 0; }; fi; `;
}

async function session(
  shell: SandboxShell,
  script: string,
  waitSeconds: number,
  env?: Record<string, string>,
): Promise<{ exitCode: number; mounts: SessionAnswer[] }> {
  const seconds = waitSeconds + ANSWER_SLACK_SECONDS;
  const { exitCode, stdout, stderr } = await Promise.race([
    shell(script, env),
    answerAfter<ShellResult>(seconds * 1000, {
      stdout: "",
      stderr: `no answer within ${seconds} s`,
    }),
  ]);
  // A login shell may print around it.
  const json = stdout.split("\n").findLast((line) => line.startsWith('{"'));
  if (typeof exitCode === "number" && json) {
    const answer = JSON.parse(json) as
      | SessionAnswer
      | { mounts: SessionAnswer[] };

    return {
      exitCode: exitCode,
      mounts: "mounts" in answer ? answer.mounts : [answer],
    };
  }
  const why = stderr.trim();
  if (typeof exitCode !== "number")
    throw new ClientError(
      `the workspace did not answer in time and may still finish, so try again: ${why}`,
      "service_unavailable",
    );
  if (exitCode === BAD_CALL_EXIT) throw new ClientError(why, "conflict");
  throw new Error(
    `this sandbox has no file-system that knows "file-system session", so it cannot hold a workspace: put a current file-system and fusermount3 in its image (exit ${exitCode}: ${why})`,
  );
}

async function sessionEnd(
  { shell, root }: SandboxSessions,
  command: string,
): Promise<SessionEnd> {
  const { exitCode, mounts } = await session(
    shell,
    `${nothingWithoutFileSystem(root)}exec file-system session ${command} --timeout ${SAVE_WAIT_SECONDS} --json --all ${shellQuote(root)}`,
    SAVE_WAIT_SECONDS,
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
  const why = `the workspace's last writes may not be saved, so look before you run this again: ${unsaved}`;
  if (ran.status === "fulfilled") {
    if (unsaved) throw new Error(why);

    return ran.value;
  }
  if (unsaved && ran.reason instanceof Error)
    ran.reason.message += `\n(${why})`;
  throw ran.reason;
}
