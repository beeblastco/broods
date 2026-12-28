// The workdir host core's WORKDIR_URL points at on the local stack, served by the case that needs
// it: every command it gets runs for real, on this machine.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sandboxFileSystemEnv, unmountWorkspace } from "./harness.ts";

// What a job's callback goes through; a workspace's mount does not.
const NO_WAY_OUT = {
  http_proxy: "http://127.0.0.1:9",
  https_proxy: "http://127.0.0.1:9",
};

// Not core's own default for workdir, so a case can tell the reported size from a fallback.
export const RESOURCES = { cpu: "2 shared vCPU", memory_mb: 3072, disk_gb: 8 };

export interface FakeWorkdir {
  /** Each sandbox by id. A deleted one stays. */
  sandboxes: Map<string, { dir: string; state: string }>;
  /** Every command and how it ended, in order. */
  ran: { cmd: string; exit_code: number; stdout: string; stderr: string }[];
  /** The folder sandboxes keep their workspaces under. */
  root: string;
  /** Set while the image of every sandbox has no file-system. */
  withoutFileSystem: boolean;
  /** Set while nothing in a sandbox reaches core, so a job cannot call back. */
  offline: boolean;
  /** Times core asked for the state of a paused sandbox. */
  pausedChecks: number;
  /** Times core resumed one. */
  resumes: number;
  stop: () => void;
}

export function startFakeWorkdir(
  port: number,
  fileSystemBin: string,
  mounts: () => string[],
): FakeWorkdir {
  const root = mkdtempSync(join(tmpdir(), "broods-workdir-"));
  const fake: FakeWorkdir = {
    sandboxes: new Map(),
    ran: [],
    root: root,
    withoutFileSystem: false,
    offline: false,
    pausedChecks: 0,
    resumes: 0,
    stop: (): void => {
      void server.stop(true);
      for (const mount of mounts().filter((path) => path.startsWith(root)))
        unmountWorkspace(mount);
      rmSync(root, { recursive: true, force: true });
    },
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: port,
    idleTimeout: 0,
    fetch: async (request: Request): Promise<Response> => {
      const [, , , id = "", verb] = new URL(request.url).pathname.split("/");
      if (!id) return Response.json(create(fake));
      const sandbox = fake.sandboxes.get(id);
      if (!sandbox) return refusal(404, "not_found");
      if (verb === "exec" || verb === "snapshot") {
        if (sandbox.state !== "running") return refusal(409, "not_running");
        if (verb === "snapshot") return Response.json({ id: `snap-${id}` });
        const body = (await request.json()) as ExecBody;
        const result = await exec(
          sandbox.dir,
          {
            ...(fake.withoutFileSystem
              ? { PATH: "/usr/bin:/bin" }
              : sandboxFileSystemEnv(fileSystemBin)),
            ...(fake.offline ? NO_WAY_OUT : {}),
          },
          body,
        );
        fake.ran.push({ cmd: body.cmd, ...result });

        return Response.json(result);
      }
      if (verb === "pause") sandbox.state = "stopped";
      if (verb === "resume") {
        fake.resumes += 1;
        sandbox.state = "running";
      }
      if (request.method === "GET" && sandbox.state === "stopped")
        fake.pausedChecks += 1;
      if (request.method === "DELETE") sandbox.state = "deleted";

      return Response.json({
        id: id,
        state: sandbox.state,
        resources: RESOURCES,
      });
    },
  });

  return fake;
}

interface ExecBody {
  cmd: string;
  env?: Record<string, string>;
}

function create(fake: FakeWorkdir): {
  id: string;
  state: string;
  resources: typeof RESOURCES;
} {
  const id = `sbx-${crypto.randomUUID().slice(0, 8)}`;
  const dir = join(fake.root, id);
  mkdirSync(dir);
  fake.sandboxes.set(id, { dir: dir, state: "running" });

  return { id: id, state: "running", resources: RESOURCES };
}

async function exec(
  dir: string,
  machineEnv: Record<string, string>,
  { cmd, env }: ExecBody,
): Promise<{ exit_code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn(["bash", "-c", cmd], {
    cwd: dir,
    env: { ...env, HOME: dir, ...machineEnv },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);

  return { exit_code: await child.exited, stdout: stdout, stderr: stderr };
}

function refusal(status: number, code: string): Response {
  return Response.json(
    { error: { code: code, message: code } },
    { status: status },
  );
}
