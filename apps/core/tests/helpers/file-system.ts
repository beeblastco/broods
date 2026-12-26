// The in-memory file server on loopback, with the environment that points core at it.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ShellResult } from "../../src/harness/sandbox/file-system-session.ts";
import {
  fakeFileSystemServer,
  type FakeFileSystemServer,
} from "./fake-file-system.ts";

export type FakeFileSystem = FakeFileSystemServer & { stop: () => void };

export function startFakeFileSystem(): FakeFileSystem {
  const fake = fakeFileSystemServer();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request: Request): Promise<Response> => fake.handle(request),
  });
  process.env.FILE_SYSTEM_URL = server.url.href.replace(/\/$/, "");
  process.env.FILE_SYSTEM_ADMIN_SECRET =
    "admin-secret-0123456789abcdef0123456789";
  process.env.FILE_SYSTEM_TOKEN_SECRET =
    "token-secret-0123456789abcdef0123456789";
  process.env.FILE_SYSTEM_MOUNT_ADDRESS = "127.0.0.1:7001";

  return Object.assign(fake, {
    stop: (): void => {
      void server.stop(true);
    },
  });
}

// What core needs of `file-system session`: a command runs only in a folder that `up` made.
const SMALL_FILE_SYSTEM = `#!/bin/bash
point="\${!#}"
case "$2" in
  up) mkdir -p "$point" && touch "$point.up"
    echo '{"mount":"","notice":null,"needs_root":[],"error":null}' ;;
  exec) [ -e "$3.up" ] || { echo "$3 is not mounted" >&2; exit 125; }
    cd "$3" && shift 4 && exec "$@" ;;
  *) echo '{"mounts":[]}' ;;
esac
`;

export interface ScriptHost {
  /** A workspace root scripts can write to. */
  root: string;
  /** Unmounts everything, as a restart does. */
  restart: () => void;
  run: (
    script: string,
    env?: Record<string, string>,
  ) => Promise<ShellResult & { exitCode: number }>;
  stop: () => void;
}

/** A machine that runs a provider's scripts for real, beside a small stand-in for `file-system`. */
export function startScriptHost(): ScriptHost {
  const dir = mkdtempSync(join(tmpdir(), "script-host-"));
  const root = join(dir, "ws");
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "file-system"), SMALL_FILE_SYSTEM, {
    mode: 0o755,
  });

  return {
    root: root,
    restart: (): void => {
      for (const up of new Bun.Glob("**/*.up").scanSync(root))
        rmSync(join(root, up));
    },
    run: async (script, env) => {
      const ran = Bun.spawnSync(["bash", "-c", script], {
        cwd: dir,
        env: { ...env, HOME: dir, PATH: `${dir}/bin:${process.env.PATH}` },
      });

      return {
        exitCode: ran.exitCode ?? 1,
        stdout: ran.stdout.toString(),
        stderr: ran.stderr.toString(),
      };
    },
    stop: (): void => rmSync(dir, { recursive: true, force: true }),
  };
}

/** Runs a script for real on a machine whose image has no file-system. */
export function runWithoutFileSystem(
  script: string,
): ShellResult & { exitCode: number } {
  const ran = Bun.spawnSync(["/bin/bash", "-c", script], {
    env: { PATH: "/usr/bin:/bin" },
  });

  return {
    exitCode: ran.exitCode ?? 1,
    stdout: ran.stdout.toString(),
    stderr: ran.stderr.toString(),
  };
}

/** What `file-system session` prints for a script core sent; empty for any other script. */
export function sessionStdout(
  script: string,
  answer: {
    error?: string;
    needs_root?: string[];
    notice?: { id: number; text: string };
  } = {},
): string {
  const command = /exec file-system session (down|flush|up) /.exec(script)?.[1];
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

/** The session command a POST to a MicroVM's guest asks for; empty for any other. */
export function guestSession(url: string, body: string | undefined): string {
  if (url.endsWith("/workspace/end"))
    return "exec file-system session down --all";
  const { code } = JSON.parse(body ?? "{}") as { code?: string };

  return code && /file-system session (down|flush) /.test(code) ? code : "";
}

/** The script core sends to run `code` in the workspace mounted at `path`. */
export function inMount(path: string, code: string): string {
  return `exec file-system session exec '${path}' -- bash -c '${code.replaceAll("'", "'\\''")}'`;
}
