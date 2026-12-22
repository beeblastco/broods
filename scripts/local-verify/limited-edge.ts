import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Upstream } from "../../apps/edge/src/routes.ts";
import { renderFileConfig } from "../../apps/edge/src/traefik.ts";
import { pollUntil } from "./harness.ts";

export interface LimitedEdge {
  url: string;
  stop: () => void;
}

/**
 * A second Traefik in front of the stack with the per-address limits a cluster has, which the
 * stack's own leaves out as every local request shares one address. The caller stops it.
 */
export async function startLimitedEdge(
  image: string,
  upstreams: Record<Upstream, string>,
): Promise<LimitedEdge> {
  const dir = mkdtempSync(join(tmpdir(), "broods-limited-edge-"));
  chmodSync(dir, 0o755);
  writeFileSync(
    join(dir, "routes.yaml"),
    Bun.YAML.stringify(renderFileConfig(upstreams, undefined, true), null, 2),
  );
  const docker = (args: string[]): string =>
    execFileSync("docker", args, { encoding: "utf8" }).trim();
  const id = docker([
    "run",
    "-d",
    "--rm",
    "-p",
    "127.0.0.1::80",
    "-v",
    `${dir}:/etc/broods-edge:ro`,
    "--add-host",
    "host.docker.internal:host-gateway",
    image,
    "--entrypoints.web.address=:80",
    "--providers.file.directory=/etc/broods-edge",
  ]);
  const stop = (): void => {
    docker(["rm", "-f", id]);
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    const url = `http://${docker(["port", id, "80"]).split("\n")[0]}`;
    const ready = await pollUntil(
      { initialIntervalMs: 100, maxIntervalMs: 500, timeoutMs: 20_000 },
      async (): Promise<true | null> =>
        await fetch(`${url}/healthz`).then(
          (response): true | null => (response.ok ? true : null),
          (): null => null,
        ),
    );
    if (!ready) throw new Error("the limited edge did not become ready");

    return { url: url, stop: stop };
  } catch (error) {
    stop();
    throw error;
  }
}
