import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { assertStep, type VerifyContext } from "../harness.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");
const CLI = join(REPO_ROOT, "packages", "broods", "src", "cli", "index.ts");

// `broods workspace` and `broods sandbox` against the stack. Files need a store.
export async function cliWorkspaceSandbox(
  context: VerifyContext,
): Promise<void> {
  const broods = (
    args: string[],
  ): { status: number | null; stdout: string; stderr: string } =>
    spawnSync("bun", [CLI, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        BROODS_BASE_URL: context.edgeUrl,
        BROODS_TOKEN: context.accountSecret,
        NO_COLOR: "1",
      },
    });
  const name = `cli-${context.runId}`;

  const created = broods(["workspace", "create", name]);
  assertStep(
    "workspace create exits cleanly",
    created.status === 0,
    created.stderr,
  );
  const { workspaceId } = JSON.parse(created.stdout) as {
    workspaceId: string;
  };
  assertStep(
    "workspace create prints the new workspace as JSON when piped",
    workspaceId.length > 0,
    created.stdout,
  );

  const listed = broods(["workspace", "list"]);
  const sandboxes = broods(["sandbox", "list"]);
  assertStep(
    "workspace list and sandbox list exit cleanly",
    listed.status === 0 && sandboxes.status === 0,
    `${listed.stderr} ${sandboxes.stderr}`,
  );
  assertStep(
    "workspace list names the workspace and sandbox list answers JSON",
    listed.stdout.includes(workspaceId) &&
      Array.isArray(
        (JSON.parse(sandboxes.stdout) as { sandboxes: unknown }).sandboxes,
      ),
    `${listed.stdout} ${sandboxes.stdout}`,
  );

  const dryRun = broods(["workspace", "delete", name, "--yes", "--dry-run"]);
  const read = broods(["workspace", "get", name]);
  assertStep(
    "a delete with an unknown option is refused and deletes nothing",
    dryRun.status === 1 &&
      dryRun.stderr.includes("Unknown option --dry-run") &&
      read.status === 0,
    `${dryRun.stderr} ${read.stderr}`,
  );
  assertStep(
    "get finds a workspace by its name",
    read.status === 0 && read.stdout.includes(workspaceId),
    read.stderr,
  );
}
