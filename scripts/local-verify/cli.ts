import { spawnSync } from "node:child_process";
import { join } from "node:path";

import type { VerifyContext } from "./harness.ts";

const CLI = join(
  import.meta.dir,
  "..",
  "..",
  "packages",
  "broods",
  "src",
  "cli",
  "index.ts",
);

export interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** The CLI from source on the case's account credential; stdout is piped, so verbs print JSON. */
export function broodsCli(
  context: VerifyContext,
  args: string[],
  input?: string,
): CliResult {
  return spawnSync("bun", [CLI, ...args], {
    encoding: "utf8",
    input: input,
    env: {
      ...process.env,
      BROODS_BASE_URL: context.edgeUrl,
      BROODS_TOKEN: context.accountSecret,
      NO_COLOR: "1",
    },
  });
}
