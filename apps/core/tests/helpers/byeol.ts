// The in-memory Byeol on loopback, with the environment that points core at it.

import { fakeByeolServer, type FakeByeolServer } from "./fake-byeol.ts";

export type FakeByeol = FakeByeolServer & { stop: () => void };

export function startFakeByeol(): FakeByeol {
  const fake = fakeByeolServer();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request: Request): Promise<Response> => fake.handle(request),
  });
  process.env.BYEOL_URL = server.url.href.replace(/\/$/, "");
  process.env.BYEOL_ADMIN_SECRET = "admin-secret-0123456789abcdef0123456789";
  process.env.BYEOL_TOKEN_SECRET = "token-secret-0123456789abcdef0123456789";
  process.env.BYEOL_MOUNT_ADDRESS = "127.0.0.1:7001";

  return Object.assign(fake, {
    stop: (): void => {
      void server.stop(true);
    },
  });
}

/** What `byeol session` prints for a script core sent; empty for any other script. */
export function sessionStdout(
  script: string,
  answer: {
    error?: string;
    needs_root?: string[];
    notice?: { id: number; text: string };
  } = {},
): string {
  const command = /exec byeol session (down|flush|up) /.exec(script)?.[1];
  if (!command) return "";
  const mount = {
    mount: "/ws",
    state: "up",
    saved: !answer.error,
    lost: false,
    notice: null,
    in_use: [],
    needs_root: [],
    error: null,
    ...answer,
  };

  return `profile noise\n${JSON.stringify(command === "up" ? mount : { mounts: [mount] })}\n`;
}

/** The script core sends to run `code` in the workspace mounted at `path`. */
export function inMount(path: string, code: string): string {
  return `exec byeol session exec '${path}' -- bash -c '${code.replaceAll("'", "'\\''")}'`;
}
