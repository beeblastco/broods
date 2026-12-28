// The workdir calls core makes, answered by one Docker container per sandbox with no network,
// so a job's completion callback fails the way it does under `deny-all`.

const IMAGE = "ubuntu:24.04";
const NAME_PREFIX = "broods-fake-workdir-";

// Not core's own default for workdir, so a case can tell the reported size from a fallback.
export const RESOURCES = { cpu: "2 shared vCPU", memory_mb: 3072, disk_gb: 8 };

export interface FakeWorkdir {
  /** Exec calls answered so far, to count what watching costs. */
  execs: () => number;
  /** Suspends every machine, as workdir's idle reaper does. */
  pauseAll: () => Promise<void>;
  /** Times core asked for the state of a paused machine. */
  pausedChecks: () => number;
  /** Creates a file on every machine, for a job to wait on. */
  release: (path: string) => Promise<void>;
  resumeAll: () => Promise<void>;
  /** Times core resumed a machine itself. */
  resumes: () => number;
  stop: () => Promise<void>;
}

export function serveFakeWorkdir(port: number): FakeWorkdir {
  const states = new Map<string, string>();
  let execs = 0;
  let pausedChecks = 0;
  let resumes = 0;
  const setAll = async (verb: string, state: string): Promise<void> => {
    await Promise.all(
      [...states.keys()].map(async (id): Promise<void> => {
        await docker([verb, NAME_PREFIX + id]);
        states.set(id, state);
      }),
    );
  };
  const server = Bun.serve({
    port: port,
    hostname: "127.0.0.1",
    idleTimeout: 120,
    fetch: async (request): Promise<Response> => {
      const [, , , id, action] = new URL(request.url).pathname.split("/");
      if (!id) {
        const created = crypto.randomUUID().slice(0, 8);
        await docker([
          "run",
          "-d",
          "--rm",
          "--network",
          "none",
          "--memory",
          "128m",
          "--name",
          NAME_PREFIX + created,
          IMAGE,
          "sleep",
          "3600",
        ]);
        states.set(created, "running");

        return Response.json({
          id: created,
          state: "running",
          resources: RESOURCES,
        });
      }
      const state = states.get(id);
      if (!state)
        return Response.json(
          { error: { code: "not_found", message: `no sandbox ${id}` } },
          { status: 404 },
        );
      if (action === "exec") {
        execs += 1;

        return Response.json(
          await exec(NAME_PREFIX + id, (await request.json()) as ExecRequest),
        );
      }
      if (action === "resume" && state !== "running") {
        resumes += 1;
        await docker(["unpause", NAME_PREFIX + id]);
        states.set(id, "running");
      }
      if (request.method === "GET" && state === "standby") pausedChecks += 1;
      if (request.method === "DELETE") {
        await docker(["rm", "-f", NAME_PREFIX + id]);
        states.set(id, "deleted");
      }

      return Response.json({
        id: id,
        state: states.get(id),
        resources: RESOURCES,
      });
    },
  });

  return {
    execs: (): number => execs,
    pauseAll: (): Promise<void> => setAll("pause", "standby"),
    pausedChecks: (): number => pausedChecks,
    release: async (path): Promise<void> => {
      await Promise.all(
        [...states.keys()].map((id) =>
          docker(["exec", NAME_PREFIX + id, "touch", path]),
        ),
      );
    },
    resumeAll: (): Promise<void> => setAll("unpause", "running"),
    resumes: (): number => resumes,
    stop: async (): Promise<void> => {
      await server.stop(true);
      await Promise.all(
        [...states.keys()].map((id) =>
          docker(["rm", "-f", NAME_PREFIX + id]).catch((): void => {}),
        ),
      );
    },
  };
}

interface ExecRequest {
  cmd: string;
  cwd?: string;
  env?: Record<string, string>;
}

async function docker(args: string[]): Promise<void> {
  const child = Bun.spawn(["docker", ...args], {
    stdout: "ignore",
    stderr: "pipe",
  });
  if ((await child.exited) !== 0) {
    throw new Error(await new Response(child.stderr).text());
  }
}

async function exec(
  container: string,
  request: ExecRequest,
): Promise<{ exit_code: number; stdout: string; stderr: string }> {
  const env = Object.entries(request.env ?? {}).flatMap(([name, value]) => [
    "-e",
    `${name}=${value}`,
  ]);
  const child = Bun.spawn(
    [
      "docker",
      "exec",
      "-i",
      ...env,
      container,
      "bash",
      "-c",
      request.cwd
        ? `mkdir -p '${request.cwd}' && cd '${request.cwd}' && ${request.cmd}`
        : request.cmd,
    ],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  return { exit_code: exitCode, stdout: stdout, stderr: stderr };
}
