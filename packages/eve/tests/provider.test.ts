import { expect, test } from "bun:test";
import type {
  AccountWorkspace,
  CreatedWorkspaceMountToken,
  WorkspaceExecResult,
  WorkspaceFilesPage,
  WorkspaceGrepInput,
  WorkspaceGrepResult,
} from "broods";
import {
  SandboxSessionGoneError,
  type SandboxConnection,
  type SandboxPrepareContext,
  type SandboxSessionContext,
} from "eve/sandbox/provider";
import {
  broodsSandboxLifecycle,
  type BroodsWorkspaceClient,
} from "../src/index.ts";

// An account in memory: workspaces, their files and checkpoints, and the commands sent.
class FakeAccount implements BroodsWorkspaceClient {
  readonly workspaces = new Map<string, AccountWorkspace>();
  readonly files = new Map<string, Map<string, Uint8Array>>();
  readonly checkpoints = new Map<
    string,
    Map<string, Map<string, Uint8Array>>
  >();
  readonly scripts: string[] = [];
  readonly greps: WorkspaceGrepInput[] = [];
  forks = 0;
  #next = 0;

  createWorkspace = async (input: {
    name: string;
  }): Promise<AccountWorkspace> => this.#add(input.name, new Map());

  createWorkspaceCheckpoint = async (
    workspaceId: string,
    name?: string,
  ): Promise<{ name: string; createdAt: string }> => {
    const saved = this.checkpoints.get(workspaceId) ?? new Map();
    saved.set(name ?? "auto", new Map(this.files.get(workspaceId)));
    this.checkpoints.set(workspaceId, saved);

    return { name: name ?? "auto", createdAt: "t" };
  };

  createWorkspaceMountToken = async (
    _workspaceId: string,
    options: { once?: boolean } = {},
  ): Promise<CreatedWorkspaceMountToken> => ({
    tokenId: "t",
    name: "n",
    readOnly: false,
    status: "active",
    expiresAt: 0,
    createdAt: 0,
    token: "secret",
    server: "byeol:7000",
    tls: false,
    ...options,
  });

  deleteWorkspace = async (workspaceId: string): Promise<boolean> =>
    this.workspaces.delete(workspaceId);

  deleteWorkspaceFile = async (
    workspaceId: string,
    path: string,
  ): Promise<number> => {
    const files = this.files.get(workspaceId)!;
    const gone = [...files.keys()].filter(
      (key): boolean => key === path || key.startsWith(`${path}/`),
    );
    for (const key of gone) files.delete(key);

    return gone.length;
  };

  execWorkspace = async (
    _workspaceId: string,
    command: string,
  ): Promise<WorkspaceExecResult> => {
    this.scripts.push(command);

    return {
      ok: true,
      exitCode: 0,
      stdout: "/mnt/real\nlisted /mnt/real/a.txt\n",
      stderr: "",
      timedOut: false,
      truncated: false,
      provider: "fake",
      timing: { totalMs: 1 },
    };
  };

  forkWorkspaceCheckpoint = async (
    workspaceId: string,
    checkpoint: string,
    options: { name?: string } = {},
  ): Promise<{
    workspace: AccountWorkspace;
    forkedFrom: { workspaceId: string; checkpoint: string };
  }> => {
    this.forks++;
    const saved = this.checkpoints.get(workspaceId)?.get(checkpoint);
    if (!saved) throw new Error("no checkpoint");

    return {
      workspace: this.#add(options.name ?? "fork", new Map(saved)),
      forkedFrom: { workspaceId: workspaceId, checkpoint: checkpoint },
    };
  };

  getWorkspace = async (
    workspaceId: string,
  ): Promise<AccountWorkspace | null> =>
    this.workspaces.get(workspaceId) ?? null;

  grepWorkspace = async (
    _workspaceId: string,
    input: WorkspaceGrepInput,
  ): Promise<WorkspaceGrepResult> => {
    this.greps.push(input);

    return {
      matches: [{ path: "src/a.ts", line: 1, text: "answer" }],
      stoppedReason: "completed",
      filesScanned: 1,
      filesSkipped: 0,
      durationMs: 1,
    };
  };

  listWorkspaceCheckpoints = async (
    workspaceId: string,
  ): Promise<{
    checkpoints: { name: string; createdAt: string }[];
    writers: number;
  }> => ({
    checkpoints: [...(this.checkpoints.get(workspaceId)?.keys() ?? [])].map(
      (name) => ({ name: name, createdAt: "t" }),
    ),
    writers: 0,
  });

  listWorkspaceFilesPage = async (
    workspaceId: string,
    options: { prefix?: string } = {},
  ): Promise<WorkspaceFilesPage> => ({
    files: [...this.files.get(workspaceId)!.keys()]
      .filter((key): boolean => key.startsWith(options.prefix ?? ""))
      .map((key) => ({ path: key, name: key, isFolder: false })),
  });

  listWorkspaces = async (): Promise<AccountWorkspace[]> => [
    ...this.workspaces.values(),
  ];

  readWorkspaceFile = async (
    workspaceId: string,
    path: string,
  ): Promise<Response | null> => {
    const bytes = this.files.get(workspaceId)?.get(path);

    return bytes ? new Response(bytes) : null;
  };

  writeWorkspaceFile = async (
    workspaceId: string,
    path: string,
    body: NonNullable<RequestInit["body"]>,
  ): Promise<void> => {
    const bytes = new Uint8Array(await new Response(body).arrayBuffer());
    this.files.get(workspaceId)!.set(path, bytes);
  };

  #add(name: string, files: Map<string, Uint8Array>): AccountWorkspace {
    const workspaceId = `ws${++this.#next}`;
    const workspace = {
      accountId: "acc",
      workspaceId: workspaceId,
      name: name,
      config: { storage: { provider: "s3" as const } },
      createdAt: "t",
      updatedAt: "t",
    };
    this.workspaces.set(workspaceId, workspace);
    this.files.set(workspaceId, files);

    return workspace;
  }
}

test("prepare fills the template once, and each session forks its own workspace from it", async () => {
  const account = new FakeAccount();
  const lifecycle = broodsSandboxLifecycle({
    client: account,
    namespace: "app",
  });
  let populated = 0;
  const prepare = prepareContext(async (connection): Promise<void> => {
    populated++;
    await connection.writeFiles({
      files: [
        { path: `${connection.workspaceRoot}/README.md`, content: bytes("hi") },
      ],
    });
  });

  const artifact = await lifecycle.prepare(prepare);
  expect(await lifecycle.prepare(prepare)).toEqual(artifact);
  expect(populated).toBe(1);

  const first = await lifecycle.start(session("s1"), undefined, artifact);
  const second = await lifecycle.start(session("s2"), undefined, artifact);
  const again = await lifecycle.start(session("s1"), undefined, artifact);
  expect(account.forks).toBe(2);
  expect(again.state).toEqual(first.state);
  expect(second.state.workspaceId).not.toBe(first.state.workspaceId);

  const root = first.connection.workspaceRoot!;
  await first.connection.writeFiles({
    files: [{ path: `${root}/only-first.txt`, content: bytes("1") }],
  });
  const readme = await second.connection.readFile({
    path: `${second.connection.workspaceRoot}/README.md`,
  });
  expect(await new Response(readme).text()).toBe("hi");
  expect(
    await second.connection.readFile({
      path: `${second.connection.workspaceRoot}/only-first.txt`,
    }),
  ).toBeNull();

  await lifecycle.onSessionEnd(session("s1"), first.state, {
    reason: "completed",
  });
  await expect(
    lifecycle.resume(session("s1"), artifact, first.state),
  ).rejects.toBeInstanceOf(SandboxSessionGoneError);
});

test("a command runs at the stable root, and its output names that root, not the mount", async () => {
  const account = new FakeAccount();
  const lifecycle = broodsSandboxLifecycle({ client: account });
  const artifact = await lifecycle.prepare(prepareContext(async () => {}));
  const { connection } = await lifecycle.start(
    session("s"),
    undefined,
    artifact,
  );
  const root = connection.workspaceRoot!;

  const process = await connection.spawn({
    command: "ls 'a b'",
    env: { TOKEN: "it's" },
    workingDirectory: `${root}/src`,
  });

  expect(await process.wait()).toEqual({ exitCode: 0 });
  expect(await new Response(process.stdout).text()).toBe(
    `listed ${root}/a.txt\n`,
  );
  const script = account.scripts[0]!;
  expect(script).toContain(`ln -sfn "$PWD" '${root}'`);
  expect(script).toContain(`cd '${root}/src'`);
  expect(script).toContain(`HOME='${root}/.home'`);
  expect(script).toContain(`TOKEN='it'\\''s' bash -lc 'ls '\\''a b'\\'''`);
  await expect(connection.readFile({ path: "/etc/passwd" })).rejects.toThrow(
    "outside the workspace",
  );
  await expect(
    connection.removePath({ path: `${root}/missing.txt` }),
  ).rejects.toThrow("does not exist");
});

test("the session's grep runs on the file server with eve's absolute paths; mountToken passes its rules", async () => {
  const account = new FakeAccount();
  const lifecycle = broodsSandboxLifecycle({ client: account });
  const artifact = await lifecycle.prepare(prepareContext(async () => {}));
  const { connection } = await lifecycle.start(
    session("g"),
    undefined,
    artifact,
  );
  const root = connection.workspaceRoot!;

  const found = await connection.extensions!.grep({
    pattern: "answer",
    directory: `${root}/src`,
  });
  const token = await connection.extensions!.mountToken({ once: true });

  expect(account.greps).toEqual([{ pattern: "answer", directory: "src" }]);
  expect(found.matches[0]?.path).toBe(`${root}/src/a.ts`);
  expect(token.once).toBe(true);
  expect(account.scripts).toEqual([]);
  await expect(
    connection.extensions!.grep({ pattern: "x", directory: "/etc" }),
  ).rejects.toThrow("outside the workspace");
});

function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

// What eve passes while it builds a template; `populate` stands in for eve's seeding.
function prepareContext(
  populate: (connection: SandboxConnection<object>) => Promise<void>,
): SandboxPrepareContext {
  return {
    files: {
      list: async (): Promise<string[]> => [],
      read: async (): Promise<Uint8Array> => new Uint8Array(),
      readText: async (): Promise<string> => "",
    },
    isEmpty: false,
    storagePath: "/tmp/eve",
    log: (): void => {},
    populate: populate,
    resolveProjectPath: (path: string): string => path,
    resourcesDirectory: async (): Promise<undefined> => undefined,
    templateKey: (): string => "k".repeat(64),
  };
}

function session(id: string): SandboxSessionContext {
  return {
    session: {
      id: id,
      auth: { current: null, initiator: null },
      turn: { id: "turn", sequence: 0 },
    },
    kind: "session",
    storagePath: "/tmp/eve",
    resolveProjectPath: (path: string): string => path,
  };
}
