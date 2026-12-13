import { broodsCli, type CliResult } from "../cli.ts";
import { assertStep, type VerifyContext } from "../harness.ts";

const TEXT = "written by the cli\n";

// The `broods workspace` and `sandbox` verbs against the stack: create, put, cat, link, delete.
export async function cliWorkspaceSandbox(
  context: VerifyContext,
): Promise<void> {
  const broods = (args: string[], input?: string): CliResult =>
    broodsCli(context, args, input);
  const name = `cli-${context.runId}`;

  const created = broods(["workspace", "create", name]);
  const { workspaceId } = JSON.parse(created.stdout) as {
    workspaceId: string;
  };
  assertStep(
    "workspace create prints the new workspace as JSON when piped",
    created.status === 0 && workspaceId.length > 0,
    created.stderr,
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
    "ls lists the file and sandbox list answers JSON",
    listed.stdout.includes("cli/hello.txt") &&
      Array.isArray(
        (JSON.parse(sandboxes.stdout) as { sandboxes: unknown }).sandboxes,
      ),
    `${listed.stderr} ${sandboxes.stderr}`,
  );

  const deleted = broods(["workspace", "delete", name, "--yes", "--purge"]);
  assertStep(
    "delete removes the workspace",
    deleted.status === 0 &&
      (await context.account.getWorkspace(workspaceId)) === null,
    deleted.stderr,
  );
}
