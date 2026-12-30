// The Lambda MicroVM service of the local stack, served by the case that needs it. A VM is a
// container with no network at all; the workspace connector alone adds a way to the file server's
// mount port, as `createFileSystemNetwork` in `sst.config.ts` does.

import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { pollUntil } from "./harness.ts";

const GUEST_IMAGE =
  "ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09";
/** What the stack's core is set up with, for `startCore` and the case alike. */
export const LOCAL_MICROVM = {
  image: "arn:aws:lambda:us-east-1:000000000000:microvm-image:local",
  closedConnector:
    "arn:aws:lambda:us-east-1:000000000000:network-connector:closed",
  workspaceConnector:
    "arn:aws:lambda:us-east-1:000000000000:network-connector:workspace",
  mountPort: 7070,
};

export interface FakeMicrovm {
  /** Each VM by id, in order of its start. A terminated one stays. */
  vms: Map<string, { connectors: string[]; state: "RUNNING" | "TERMINATED" }>;
  /** Runs a command in a VM as its root, past core. */
  inside: (id: string, code: string) => { code: number | null; output: string };
  stop: () => void;
}

interface RunMicrovmBody {
  egressNetworkConnectors?: string[];
  runHookPayload?: string;
}

export function startFakeMicrovms(
  port: number,
  fileSystem: { bin: string; mountAddress: string },
): FakeMicrovm {
  const root = mkdtempSync(join(tmpdir(), "broods-microvm-"));
  const relays: Server[] = [];
  const vms: FakeMicrovm["vms"] = new Map();
  const run = async (body: RunMicrovmBody): Promise<Response> => {
    const id = `microvm-${crypto.randomUUID()}`;
    const connectors = body.egressNetworkConnectors ?? [];
    const dir = mkdtempSync(join(root, "vm-"));
    chmodSync(dir, 0o755);
    const open = connectors.includes(LOCAL_MICROVM.workspaceConnector);
    if (open)
      relays.push(
        relayServer(join(dir, "server.sock"), fileSystem.mountAddress),
      );
    startGuest(id, dir, fileSystem.bin, open);
    vms.set(id, { connectors: connectors, state: "RUNNING" });
    const up = await pollUntil(
      { initialIntervalMs: 50, maxIntervalMs: 250, timeoutMs: 20_000 },
      async (): Promise<true | null> =>
        (await toGuest(dir, "/healthz").catch((): null => null))?.ok || null,
    );
    if (!up)
      throw new Error(`${id} did not start: ${docker("logs", id).output}`);
    guests.set(id, dir);
    // AWS calls the hook once the VM runs and does not wait for it before it answers.
    void toGuest(dir, "/run", body.runHookPayload ?? "{}").catch(
      (): void => {},
    );

    return Response.json(describe(id, vms));
  };
  const guests = new Map<string, string>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: port,
    idleTimeout: 0,
    fetch: async (request: Request): Promise<Response> => {
      const [, area, , id = "", verb] = new URL(request.url).pathname.split(
        "/",
      );
      if (area === "guest") {
        const { pathname } = new URL(request.url);
        const [, , name = "", ...path] = pathname.split("/");
        const dir = guests.get(name);

        return dir
          ? await toGuest(dir, `/${path.join("/")}`, await request.text())
          : new Response(null, { status: 502 });
      }
      if (!id) return await run((await request.json()) as RunMicrovmBody);
      const vm = vms.get(decodeURIComponent(id));
      if (!vm)
        return Response.json(
          { message: "no such MicroVM" },
          {
            status: 404,
            headers: { "x-amzn-errortype": "ResourceNotFoundException" },
          },
        );
      if (verb === "auth-token")
        return Response.json({ authToken: { "X-aws-proxy-auth": "local" } });
      if (request.method === "DELETE") {
        vm.state = "TERMINATED";
        docker("rm", "-f", id);
      }

      return Response.json(describe(id, vms));
    },
  });

  return {
    vms: vms,
    inside: (id, code) => docker("exec", id, "bash", "-c", code),
    stop: (): void => {
      void server.stop(true);
      if (vms.size > 0) docker("rm", "-f", ...vms.keys());
      for (const relay of relays) relay.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function describe(id: string, vms: FakeMicrovm["vms"]): object {
  return {
    microvmId: id,
    state: vms.get(id)?.state,
    // `fake-model.ts` sends core's https calls to this host here.
    endpoint: `${id}.microvm.localhost`,
    imageArn: LOCAL_MICROVM.image,
    imageVersion: "1.0",
  };
}

function docker(...args: string[]): { code: number | null; output: string } {
  const done = spawnSync("docker", args, { encoding: "utf8" });

  return { code: done.status, output: `${done.stdout}${done.stderr}` };
}

function relayServer(path: string, mountAddress: string): Server {
  const { hostname, port } = new URL(`tcp://${mountAddress}`);
  const relay = createServer((socket) => {
    const server = connect(Number(port), hostname);
    socket.pipe(server).pipe(socket);
    socket.on("error", (): unknown => server.destroy());
    server.on("error", (): unknown => socket.destroy());
  });
  // The guest's root is this user or another one, as Docker maps it.
  relay.listen(path, (): void => chmodSync(path, 0o777));

  return relay;
}

function startGuest(
  id: string,
  dir: string,
  fileSystemBin: string,
  open: boolean,
): void {
  const files = {
    [process.execPath]: "/usr/local/bin/bun",
    [fileSystemBin]: "/usr/local/bin/file-system",
    [Bun.which("fusermount3") ?? "/usr/bin/fusermount3"]:
      "/usr/bin/fusermount3",
    [join(import.meta.dir, "fake-microvm-guest.ts")]: "/guest.ts",
  };
  const started = docker(
    "run",
    "--detach",
    "--name",
    id,
    "--network",
    "none",
    "--memory",
    "512m",
    // What file-system needs for FUSE; without NET_ADMIN the guest cannot give itself a network.
    "--cap-add",
    "SYS_ADMIN",
    "--device",
    "/dev/fuse",
    "--security-opt",
    "apparmor=unconfined",
    ...(open ? ["--env", `MOUNT_PORT=${LOCAL_MICROVM.mountPort}`] : []),
    "--volume",
    `${dir}:/vm`,
    ...Object.entries(files).flatMap(([from, to]) => [
      "--volume",
      `${from}:${to}:ro`,
    ]),
    GUEST_IMAGE,
    "bun",
    "/guest.ts",
  );
  if (started.code !== 0) throw new Error(started.output);
}

function toGuest(dir: string, path: string, body?: string): Promise<Response> {
  return fetch(`http://guest${path}`, {
    unix: join(dir, "guest.sock"),
    ...(body ? { method: "POST", body: body } : {}),
  });
}
