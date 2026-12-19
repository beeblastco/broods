import { createHash } from "node:crypto";
import { posix } from "node:path";
import {
  BroodsAccountApiError,
  BroodsAccountClient,
  type AccountWorkspace,
  type CreatedWorkspaceMountToken,
  type WorkspaceExecResult,
  type WorkspaceGrepInput,
  type WorkspaceGrepResult,
} from "broods";
import {
  defineSandboxProvider,
  SANDBOX_AGENT_ENV,
  SandboxSessionGoneError,
  SandboxTemplateNotProvisionedError,
  type SandboxConnection,
  type SandboxProviderImplementation,
  type SandboxSessionContext,
} from "eve/sandbox/provider";
import type { SandboxProcess } from "eve/sandbox";

const PROVIDER = "broods";
const TEMPLATE_CHECKPOINT = "eve-template";
// eve's grep and file tools need the root to resolve inside a command, and the sandbox mounts
// the workspace at a new path each call, so each command links this stable path to that mount.
const ROOT_BASE = "/tmp/broods-eve";

/** The account calls the provider makes; a `BroodsAccountClient` has them all. */
export type BroodsWorkspaceClient = Pick<
  BroodsAccountClient,
  | "createWorkspace"
  | "createWorkspaceCheckpoint"
  | "createWorkspaceMountToken"
  | "deleteWorkspace"
  | "deleteWorkspaceFile"
  | "execWorkspace"
  | "forkWorkspaceCheckpoint"
  | "getWorkspace"
  | "grepWorkspace"
  | "listWorkspaceCheckpoints"
  | "listWorkspaceFilesPage"
  | "listWorkspaces"
  | "readWorkspaceFile"
  | "writeWorkspaceFile"
>;

/** What `BroodsSandbox.environment()` takes, besides eve's own `prepare` and `idleTimeoutMs`. */
export interface BroodsSandboxOptions {
  /** One is made from `BROODS_ACCOUNT_SECRET` and `BROODS_BASE_URL` when left out. */
  readonly client?: BroodsWorkspaceClient;
  /** Prefix of this app's workspaces, so apps on one account stay apart. Defaults to `eve`. */
  readonly namespace?: string;
  /** A sandbox config id that runs each command; by default the deployment's own provider. */
  readonly sandbox?: string;
  /** Seconds one command may run. Defaults to the sandbox config's timeout. */
  readonly timeoutSeconds?: number;
}

/** Calls eve merges onto a session, beside its own file and command methods. */
export interface BroodsSandboxExtensions {
  /** Ripgrep regex over the session's files on the file server; `directory` is absolute. */
  readonly grep: (input: WorkspaceGrepInput) => Promise<WorkspaceGrepResult>;
  /** A token to `byeol mount` the session's files elsewhere, for up to 24 hours. */
  readonly mountToken: (
    options?: Parameters<BroodsWorkspaceClient["createWorkspaceMountToken"]>[1],
  ) => Promise<CreatedWorkspaceMountToken>;
}

interface TemplateArtifact {
  readonly [key: string]: string;
  readonly workspaceId: string;
  readonly checkpoint: string;
}

interface Outcome {
  exitCode: number;
  stdout: string;
  stderr: string;
}

interface SessionState {
  readonly [key: string]: string;
  readonly workspaceId: string;
}

/**
 * eve's sandbox on a Broods workspace. `eve build` fills a template workspace and checkpoints it;
 * each session forks its own workspace from that checkpoint, and ending the session deletes it.
 * Commands run on a fresh sandbox with the workspace mounted, so files persist and processes don't.
 */
export const BroodsSandbox = defineSandboxProvider({
  name: PROVIDER,
  environment: broodsSandboxLifecycle,
});

/** The lifecycle `BroodsSandbox` runs for one set of options; eve calls it, tests may too. */
export function broodsSandboxLifecycle(
  options: BroodsSandboxOptions,
): SandboxProviderImplementation<
  undefined,
  TemplateArtifact,
  SessionState,
  BroodsSandboxExtensions
> {
  const client = options.client ?? new BroodsAccountClient();
  const namespace = options.namespace ?? "eve";
  const sessionName = (ctx: SandboxSessionContext): string =>
    `${namespace}-${digest(ctx.session.id)}`;
  const open = (
    workspaceId: string,
  ): SandboxConnection<BroodsSandboxExtensions> =>
    connection(client, workspaceId, options);

  return {
    prepare: async (ctx): Promise<TemplateArtifact> => {
      const key = ctx.templateKey({
        namespace: namespace,
        sandbox: options.sandbox,
        version: 1,
      });
      const name = `${namespace}-template-${key.slice(0, 24)}`;
      const found = await findWorkspace(client, name);
      if (found && (await hasTemplate(client, found.workspaceId))) {
        ctx.log(`Broods template workspace ${name} is ready`);

        return {
          workspaceId: found.workspaceId,
          checkpoint: TEMPLATE_CHECKPOINT,
        };
      }
      const workspace = found ?? (await client.createWorkspace({ name: name }));
      ctx.log(`Filling Broods template workspace ${name}`);
      await ctx.populate(open(workspace.workspaceId));
      await client.createWorkspaceCheckpoint(
        workspace.workspaceId,
        TEMPLATE_CHECKPOINT,
      );

      return {
        workspaceId: workspace.workspaceId,
        checkpoint: TEMPLATE_CHECKPOINT,
      };
    },
    start: async (
      ctx,
      _open,
      artifact,
    ): Promise<{
      connection: SandboxConnection<BroodsSandboxExtensions>;
      state: SessionState;
    }> => {
      const name = sessionName(ctx);
      const workspace =
        (await findWorkspace(client, name)) ??
        (await forkTemplate(client, artifact, name));

      return {
        connection: open(workspace.workspaceId),
        state: { workspaceId: workspace.workspaceId },
      };
    },
    resume: async (
      _ctx,
      _artifact,
      state,
    ): Promise<SandboxConnection<BroodsSandboxExtensions>> => {
      if (!(await client.getWorkspace(state.workspaceId)))
        throw new SandboxSessionGoneError(
          `Broods workspace ${state.workspaceId} is gone.`,
        );

      return open(state.workspaceId);
    },
    onSessionEnd: async (ctx, state): Promise<void> => {
      const workspaceId =
        state?.workspaceId ??
        (await findWorkspace(client, sessionName(ctx)))?.workspaceId;
      // A plain delete: the workspace stays in the trash for 7 days.
      if (workspaceId) await client.deleteWorkspace(workspaceId);
    },
  };
}

// One workspace as eve's byte-level sandbox: files over the files API, commands over `/v1/exec`.
function connection(
  client: BroodsWorkspaceClient,
  workspaceId: string,
  options: BroodsSandboxOptions,
): SandboxConnection<BroodsSandboxExtensions> {
  const root = `${ROOT_BASE}/${workspaceId}`;
  const relative = (path: string): string => workspacePath(root, path);

  return {
    workspaceRoot: root,
    spawn: async ({
      command,
      env,
      signal,
      stdin,
      workingDirectory,
    }): Promise<SandboxProcess> => {
      if (stdin) throw new Error("Broods workspace commands take no stdin.");
      const script = commandScript(root, workingDirectory, command, {
        ...SANDBOX_AGENT_ENV,
        HOME: `${root}/.home`,
        ...env,
      });
      const ran = client.execWorkspace(workspaceId, script, {
        ...(options.sandbox ? { sandbox: options.sandbox } : {}),
        ...(options.timeoutSeconds
          ? { timeoutSeconds: options.timeoutSeconds }
          : {}),
      });

      return processOf(ran, root, signal);
    },
    readFile: async ({ path }): Promise<Uint8Array | null> => {
      const target = relative(path);
      const response = await client.readWorkspaceFile(workspaceId, target);
      if (response) return new Uint8Array(await response.arrayBuffer());
      if (await isFolder(client, workspaceId, target))
        throw new Error(`${path} is a directory`);

      return null;
    },
    writeFiles: async ({ files }): Promise<void> => {
      await Promise.all(
        files.map(
          async (file): Promise<void> =>
            await client.writeWorkspaceFile(
              workspaceId,
              relative(file.path),
              file.content,
            ),
        ),
      );
    },
    removePath: async ({ force, path, recursive }): Promise<void> => {
      const target = relative(path);
      if (!recursive && (await isFolder(client, workspaceId, target)))
        throw new Error(`${path} is a non-empty directory`);
      const deleted = await client.deleteWorkspaceFile(workspaceId, target);
      if (deleted === 0 && !force) throw new Error(`${path} does not exist`);
    },
    // Nothing runs between commands, so there is no compute to stop.
    stop: async (): Promise<void> => {},
    extensions: {
      grep: async (input): Promise<WorkspaceGrepResult> => {
        const found = await client.grepWorkspace(workspaceId, {
          ...input,
          directory: relative(input.directory ?? root),
        });
        const absolute = <T extends { path: string }>(row: T): T => ({
          ...row,
          path: `${root}/${row.path}`,
        });

        return {
          ...found,
          matches: found.matches.map(absolute),
          ...(found.groups ? { groups: found.groups.map(absolute) } : {}),
        };
      },
      mountToken: async (tokenOptions): Promise<CreatedWorkspaceMountToken> =>
        await client.createWorkspaceMountToken(workspaceId, tokenOptions),
    },
  };
}

function commandScript(
  root: string,
  workingDirectory: string,
  command: string,
  env: Readonly<Record<string, string>>,
): string {
  const exports = Object.entries(env)
    .map(([name, value]): string => `${name}=${shellQuote(value)}`)
    .join(" ");

  return [
    `mkdir -p ${shellQuote(ROOT_BASE)} && ln -sfn "$PWD" ${shellQuote(root)} || exit 97`,
    `mkdir -p ${shellQuote(`${root}/.home`)}`,
    `printf '%s\\n' "$PWD"`,
    `cd ${shellQuote(workingDirectory)} || exit 98`,
    `${exports} bash -lc ${shellQuote(command)}`,
  ].join("\n");
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

async function findWorkspace(
  client: BroodsWorkspaceClient,
  name: string,
): Promise<AccountWorkspace | undefined> {
  return (await client.listWorkspaces()).find(
    (workspace): boolean => workspace.name === name,
  );
}

// Concurrent starts of one session race to fork; the loser takes the winner's workspace.
async function forkTemplate(
  client: BroodsWorkspaceClient,
  artifact: TemplateArtifact,
  name: string,
): Promise<AccountWorkspace> {
  try {
    return (
      await client.forkWorkspaceCheckpoint(
        artifact.workspaceId,
        artifact.checkpoint,
        { name: name },
      )
    ).workspace;
  } catch (error) {
    const raced = await findWorkspace(client, name);
    if (raced) return raced;
    if (error instanceof BroodsAccountApiError && error.status === 404)
      throw new SandboxTemplateNotProvisionedError({
        providerName: PROVIDER,
        reason: `The template workspace ${artifact.workspaceId} or its checkpoint is gone.`,
        templateKey: artifact.workspaceId,
      });
    throw error;
  }
}

async function hasTemplate(
  client: BroodsWorkspaceClient,
  workspaceId: string,
): Promise<boolean> {
  const { checkpoints } = await client.listWorkspaceCheckpoints(workspaceId);

  return checkpoints.some(
    (checkpoint): boolean => checkpoint.name === TEMPLATE_CHECKPOINT,
  );
}

async function isFolder(
  client: BroodsWorkspaceClient,
  workspaceId: string,
  path: string,
): Promise<boolean> {
  const page = await client.listWorkspaceFilesPage(workspaceId, {
    prefix: path ? `${path}/` : "",
    limit: 1,
  });

  return page.files.length > 0;
}

// The whole output arrives when the command ends; the first stdout line is the mount path,
// which the output names as the stable root instead.
function processOf(
  ran: Promise<WorkspaceExecResult>,
  root: string,
  signal: AbortSignal | undefined,
): SandboxProcess {
  const settled = ran.then(
    (result): Outcome => {
      const [mount = "", ...rest] = result.stdout.split("\n");
      const named = (text: string): string =>
        mount ? text.replaceAll(mount, root) : text;

      return {
        exitCode: result.exitCode ?? 124,
        stdout: named(rest.join("\n")),
        stderr: named(result.stderr),
      };
    },
    (error: unknown): Outcome => ({
      exitCode: 1,
      stdout: "",
      stderr: `broods: ${error instanceof Error ? error.message : String(error)}\n`,
    }),
  );
  const aborted = new Promise<Outcome>((resolve): void => {
    signal?.addEventListener("abort", (): void =>
      resolve({ exitCode: 130, stdout: "", stderr: "" }),
    );
  });
  const outcome = Promise.race([settled, aborted]);

  return {
    stdout: streamOf(outcome.then((done): string => done.stdout)),
    stderr: streamOf(outcome.then((done): string => done.stderr)),
    wait: async (): Promise<{ exitCode: number }> => ({
      exitCode: (await outcome).exitCode,
    }),
    kill: async (): Promise<void> => {},
  };
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function streamOf(text: Promise<string>): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start: async (controller): Promise<void> => {
      const value = await text;
      if (value) controller.enqueue(new TextEncoder().encode(value));
      controller.close();
    },
  });
}

function workspacePath(root: string, path: string): string {
  const normalized = posix.normalize(path);
  if (normalized === root) return "";
  if (!normalized.startsWith(`${root}/`))
    throw new Error(
      `${path} is outside the workspace ${root}; only the workspace persists between commands.`,
    );

  return normalized.slice(root.length + 1);
}
