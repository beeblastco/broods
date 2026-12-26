// The guest of a stand-in MicroVM, run by bun in a container with no network (`fake-microvm.ts`).
// It answers what core and the `/run` hook ask of the sandbox image, with the real `file-system`.

import { chmodSync } from "node:fs";
import { connect, createServer } from "node:net";

const CONTROL_SOCKET = "/vm/guest.sock";
const SERVER_SOCKET = "/vm/server.sock";
const COMMAND_PATH = "/usr/local/bin:/usr/bin:/bin";

interface Workspace {
  namespace: string;
  root: string;
  fileSystem: { server: string; tls: boolean; disk: string; token: string };
}

interface ExecBody {
  code: string;
  namespace?: string;
  env: Record<string, string>;
}

let point: string | undefined;

// The one way out the workspace connector gives: the file server's IPv6 address and mount port.
const wayOut = Number(process.env.MOUNT_PORT);
if (wayOut)
  createServer((socket) => {
    const server = connect(SERVER_SOCKET);
    socket.pipe(server).pipe(socket);
    socket.on("error", (): unknown => server.destroy());
    server.on("error", (): unknown => socket.destroy());
  }).listen(wayOut, "::1");

Bun.serve({
  unix: CONTROL_SOCKET,
  idleTimeout: 0,
  fetch: async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url);
    if (pathname === "/healthz") return new Response("ok");
    const body: unknown = await request.json();
    if (pathname === "/run") return await mount((body as RunBody).workspace);
    if (pathname === "/exec") return await exec(body as ExecBody);
    if (pathname === "/workspace/end")
      return Response.json(
        await run(
          point
            ? ["file-system", "session", "down", "--json", point]
            : ["true"],
        ),
      );

    return new Response(null, { status: 404 });
  },
});
chmodSync(CONTROL_SOCKET, 0o777);

interface RunBody {
  workspace?: Workspace;
}

async function mount(workspace: Workspace | undefined): Promise<Response> {
  if (!workspace) return new Response("no workspace");
  const { server, tls, token } = workspace.fileSystem;
  point = `${workspace.root}/${workspace.namespace}`;
  const up = ["file-system", "session", "up", "--json", "--timeout", "10"];
  const answer = await run(
    [...up, "--server", server, ...(tls ? ["--tls"] : []), point],
    { FILE_SYSTEM_TOKEN: token },
  );

  return Response.json(answer, { status: answer.exit_code === 0 ? 200 : 500 });
}

async function exec({ code, namespace, env }: ExecBody): Promise<Response> {
  const within =
    namespace && point ? ["file-system", "session", "exec", point, "--"] : [];

  return Response.json(await run([...within, "bash", "-c", code], env));
}

async function run(
  command: string[],
  env: Record<string, string> = {},
): Promise<{
  ok: boolean;
  exit_code: number;
  timed_out: boolean;
  duration_ms: number;
  stdout: string;
  stderr: string;
}> {
  const started = Date.now();
  const child = Bun.spawn(command, {
    env: { HOME: "/root", ...env, PATH: COMMAND_PATH },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const code = await child.exited;

  return {
    ok: code === 0,
    exit_code: code,
    timed_out: false,
    duration_ms: Date.now() - started,
    stdout: stdout,
    stderr: stderr,
  };
}
