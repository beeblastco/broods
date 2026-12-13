import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { broodsSandboxLifecycle } from "../../../packages/eve/src/index.ts";
import {
  assertStep,
  connectMachine,
  mountsUnder,
  unmountWorkspace,
  type VerifyContext,
} from "../harness.ts";

const MACHINE_MOUNTS = join(homedir(), ".broods", "workspaces");

// eve's own types, taken off the lifecycle: `eve` resolves only from packages/eve.
type Lifecycle = ReturnType<typeof broodsSandboxLifecycle>;
type PrepareContext = Parameters<Lifecycle["prepare"]>[0];
type SessionContext = Parameters<Lifecycle["start"]>[0];
type Connection = Awaited<ReturnType<Lifecycle["start"]>>["connection"];

// `@broods/eve` on a machine sandbox: one template, a fork per session, deleted at the end.
export async function eveProvider(context: VerifyContext): Promise<void> {
  const name = `eve-${context.runId}`;
  const before = new Set(mountsUnder(MACHINE_MOUNTS));
  const path = process.env.PATH;
  // The daemon runs in this process, so its shell finds `byeol` where the stack's binary is.
  process.env.PATH = `${dirname(context.byeol.bin)}:${path}`;
  const machine = await connectMachine(context, {
    computer: false,
    name: name,
  });
  const lifecycle = broodsSandboxLifecycle({
    client: context.account,
    namespace: name,
    sandbox: machine.sandboxId,
  });
  let populated = 0;
  // Forks first: a template disk cannot go while a branch of it still reads its data.
  const made: string[] = [];
  try {
    const prepare = prepareContext(async (connection): Promise<void> => {
      populated++;
      await connection.writeFiles({
        files: [
          {
            path: `${connection.workspaceRoot}/README.md`,
            content: new TextEncoder().encode("from the template\n"),
          },
        ],
      });
      await output(connection, "echo prepared > prepared.txt");
    });
    const artifact = await context.measure("eve prepare fills a template", () =>
      lifecycle.prepare(prepare),
    );
    made.push(artifact.workspaceId);
    const again = await lifecycle.prepare(prepare);
    const first = await context.measure("eve start forks a session", () =>
      lifecycle.start(session("one"), undefined, artifact),
    );
    const second = await lifecycle.start(session("two"), undefined, artifact);
    made.unshift(first.state.workspaceId, second.state.workspaceId);
    assertStep(
      "prepare runs once, and each session forks its own workspace from the template",
      populated === 1 &&
        again.workspaceId === artifact.workspaceId &&
        first.state.workspaceId !== second.state.workspaceId &&
        first.state.workspaceId !== artifact.workspaceId,
      JSON.stringify({ populated: populated, artifact: artifact }),
    );

    const root = first.connection.workspaceRoot ?? "";
    const wrote = await output(
      first.connection,
      'echo one > mine.txt; cat README.md prepared.txt; pwd; realpath .; echo "$HOME"',
    );
    const seen = await output(
      second.connection,
      "cat README.md prepared.txt; ls mine.txt 2>&1 || true",
    );
    assertStep(
      "a session sees the template's files, keeps its own writes, and runs at its stable root",
      wrote.exitCode === 0 &&
        wrote.stdout.startsWith("from the template\nprepared\n") &&
        wrote.stdout.includes(`\n${root}\n`) &&
        wrote.stdout.endsWith(`${root}/.home\n`) &&
        seen.stdout.startsWith("from the template\nprepared\n") &&
        seen.stdout.includes("No such file") &&
        (await new Response(
          await first.connection.readFile({ path: `${root}/mine.txt` }),
        ).text()) === "one\n",
      JSON.stringify({ wrote: wrote, seen: seen }),
    );

    await lifecycle.onSessionEnd(session("one"), first.state, {
      reason: "completed",
    });
    const gone = await lifecycle
      .resume(session("one"), artifact, first.state)
      .then(
        (): string => "resumed",
        (error: unknown): string =>
          error instanceof Error ? error.name : String(error),
      );
    assertStep(
      "ending a session deletes its workspace, so it cannot resume",
      gone === "SandboxSessionGoneError" &&
        (await context.account.getWorkspace(second.state.workspaceId)) !== null,
      gone,
    );
    await lifecycle.onSessionEnd(session("two"), second.state, {
      reason: "completed",
    });
  } finally {
    for (const workspaceId of made)
      await context.account.deleteWorkspace(workspaceId, { purge: true });
    process.env.PATH = path;
    await machine.stop();
    for (const mount of mountsUnder(MACHINE_MOUNTS))
      if (!before.has(mount)) unmountWorkspace(mount);
  }
}

async function output(
  connection: Connection,
  command: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const root = connection.workspaceRoot ?? "/workspace";
  const process = await connection.spawn({
    command: command,
    env: {},
    workingDirectory: root,
  });
  const [stdout, stderr, { exitCode }] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.wait(),
  ]);

  return { exitCode: exitCode, stdout: stdout, stderr: stderr };
}

// What eve passes while it builds a template; `populate` stands in for eve's own seeding.
function prepareContext(
  populate: (connection: Connection) => Promise<void>,
): PrepareContext {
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
    templateKey: (): string => "0".repeat(64),
  };
}

function session(id: string): SessionContext {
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
