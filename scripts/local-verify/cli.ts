import { join } from "node:path";

import type { VerifyContext } from "./harness.ts";

export const BROODS_CLI_PATH = join(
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

/**
 * The CLI from source on the case's account credential; stdout is piped, so verbs print JSON.
 * Async, so a machine daemon in this process still answers while it runs.
 */
export async function broodsCli(
  context: VerifyContext,
  args: string[],
  input?: string,
): Promise<CliResult> {
  const child = startBroodsCli(context, args, input);
  const [stdout, stderr, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  return { status: status, stdout: stdout, stderr: stderr };
}

/** `broods` from source left running, for a verb that only ends when stopped. */
export function startBroodsCli(
  context: VerifyContext,
  args: string[],
  input?: string,
): Bun.Subprocess<"ignore" | Uint8Array, "pipe", "pipe"> {
  return Bun.spawn(["bun", BROODS_CLI_PATH, ...args], {
    stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      BROODS_BASE_URL: context.edgeUrl,
      BROODS_TOKEN: context.accountSecret,
      NO_COLOR: "1",
    },
  });
}
