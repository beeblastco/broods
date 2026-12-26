import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { assertStep, type VerifyContext } from "../harness.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");
const CLI = join(REPO_ROOT, "packages", "broods", "src", "cli", "index.ts");
const TEXT = "written by the cli\n";

// The `broods workspace` and `sandbox` verbs against the stack: create, put, cat, link, delete.
export async function cliWorkspaceSandbox(
  context: VerifyContext,
): Promise<void> {
  const broods = (
    args: string[],
    input?: string,
  ): { status: number | null; stdout: string; stderr: string } =>
    spawnSync("bun", [CLI, ...args], {
      encoding: "utf8",
      input: input,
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

  const put = broods(["workspace", "put", name, "cli/hello.txt"], TEXT);
  const cat = broods(["workspace", "cat", name, "cli/hello.txt"]);
  assertStep(
    "put from stdin then cat by name returns the same bytes",
    put.status === 0 && cat.stdout === TEXT,
    `${put.stderr} ${cat.stderr} ${JSON.stringify(cat.stdout)}`,
  );

  const link = broods(["workspace", "link", workspaceId, "cli/hello.txt"]);
  const { url } = JSON.parse(link.stdout) as { url: string };
  const downloaded = await fetch(url);
  assertStep(
    "link hands out a URL that downloads the file without a credential",
    downloaded.ok && (await downloaded.text()) === TEXT,
    `${link.stderr} HTTP ${downloaded.status}`,
  );

  const listed = broods(["workspace", "ls", name, "--output", "text"]);
  const sandboxes = broods(["sandbox", "list"]);
  assertStep(
    "ls and sandbox list exit cleanly",
    listed.status === 0 && sandboxes.status === 0,
    `${listed.stderr} ${sandboxes.stderr}`,
  );
  assertStep(
    "ls lists the file and sandbox list answers JSON",
    listed.stdout.includes("cli/hello.txt") &&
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

  const deleted = broods(["workspace", "delete", name, "--yes", "--purge"]);
  assertStep(
    "delete removes the workspace",
    deleted.status === 0 &&
      (await context.account.getWorkspace(workspaceId)) === null,
    deleted.stderr,
  );
}
