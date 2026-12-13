import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BROODS_CLI_PATH } from "./cli.ts";
import type { VerifyContext } from "./harness.ts";

export interface GitRun {
  status: number | null;
  output: string;
}

/** A git with its own HOME whose only credential helper is `broods repo credential`. */
export function gitClient(
  context: VerifyContext,
  env: Record<string, string> = {},
): { home: string; run: (cwd: string, args: string[]) => GitRun } {
  const home = mkdtempSync(join(tmpdir(), "broods-git-"));
  const helper = `!bun '${BROODS_CLI_PATH}' repo credential`;

  return {
    home: home,
    run: (cwd, args): GitRun => {
      const result = spawnSync(
        "git",
        [
          "-c",
          "credential.helper=",
          "-c",
          `credential.helper=${helper}`,
          "-c",
          "credential.useHttpPath=true",
          "-c",
          "user.name=verify",
          "-c",
          "user.email=verify@example.com",
          "-c",
          "init.defaultBranch=main",
          ...args,
        ],
        {
          cwd: cwd,
          encoding: "utf8",
          env: {
            PATH: process.env.PATH ?? "",
            HOME: home,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_TERMINAL_PROMPT: "0",
            BROODS_BASE_URL: context.edgeUrl,
            BROODS_TOKEN: context.accountSecret,
            NO_COLOR: "1",
            ...env,
          },
        },
      );

      return {
        status: result.status,
        output: `${result.stdout}${result.stderr}`,
      };
    },
  };
}

/** Basic auth as git sends it: any username, the token as password. */
export function gitBasicAuth(token: string): string {
  return `Basic ${btoa(`broods:${token}`)}`;
}

export function p50(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);

  return sorted[Math.floor((sorted.length - 1) / 2)] ?? 0;
}
