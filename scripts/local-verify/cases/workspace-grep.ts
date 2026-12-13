import type { WorkspaceGrepResult } from "../../../packages/broods/src/account.ts";
import { broodsCli } from "../cli.ts";
import { assertStep, type VerifyContext } from "../harness.ts";
import { broodsMcpTools } from "../mcp-client.ts";

// Grep on the workspace's file server, through the API and MCP. It needs a Byeol server with
// `POST /v1/disks/{id}/grep`; an older one answers 503 and the case says it waits.
export async function workspaceGrep(context: VerifyContext): Promise<void> {
  const account = context.account;
  const { workspaceId } = await account.createWorkspace({
    name: `grep-${context.runId}`,
  });
  await account.writeWorkspaceFile(
    workspaceId,
    "src/a.ts",
    "const answer = 42;\nanswer();\n",
  );
  await account.writeWorkspaceFile(workspaceId, "docs/b.md", "ANSWER here\n");
  await account.writeWorkspaceFile(workspaceId, "top.txt", "nothing\n");

  const first = await account
    .grepWorkspace(workspaceId, { pattern: "answer" })
    .then(
      (result): WorkspaceGrepResult | string => result,
      (error: unknown): string => String(error),
    );
  if (typeof first === "string") {
    assertStep(
      "a file server without grep answers 503 naming the update it needs",
      first.includes("503") && first.includes("no grep"),
      first,
    );
    console.log(
      "  skip workspace grep results, MCP workspace-files grep and the read-only grep tool: this Byeol has no POST /v1/disks/{id}/grep yet",
    );

    return;
  }
  assertStep(
    "grep finds each match with its workspace path and line, recursive by default",
    JSON.stringify(first.matches.map((found) => [found.path, found.line])) ===
      JSON.stringify([
        ["src/a.ts", 1],
        ["src/a.ts", 2],
      ]) && first.stoppedReason === "completed",
    JSON.stringify(first),
  );
  const narrowed = await account.grepWorkspace(workspaceId, {
    pattern: "answer",
    directory: "docs",
    ignoreCase: true,
  });
  const globbed = await account.grepWorkspace(workspaceId, {
    pattern: "answer",
    ignoreCase: true,
    globs: ["*.md"],
  });
  assertStep(
    "directory, ignoreCase and globs narrow the search",
    narrowed.matches.map((found) => found.path).join() === "docs/b.md" &&
      globbed.matches.map((found) => found.path).join() === "docs/b.md",
    JSON.stringify({ narrowed: narrowed, globbed: globbed }),
  );
  const badPattern = await account
    .grepWorkspace(workspaceId, { pattern: "(" })
    .then(
      (): string => "searched",
      (error: unknown): string => String(error),
    );
  assertStep(
    "a pattern that does not compile is a 400",
    badPattern.includes("400"),
    badPattern,
  );

  const found = await broodsCli(context, [
    "workspace",
    "grep",
    workspaceId,
    "answer",
    "src",
    "--output",
    "text",
  ]);
  const missed = await broodsCli(context, [
    "workspace",
    "grep",
    workspaceId,
    "absent",
  ]);
  assertStep(
    "broods workspace grep prints path:line:text and exits 0, and exits 1 when nothing matches",
    found.status === 0 &&
      found.stdout ===
        "src/a.ts:1:const answer = 42;\nsrc/a.ts:2:answer();\n" &&
      missed.status === 1,
    `${JSON.stringify(found)} ${JSON.stringify(missed)}`,
  );

  const tools = await broodsMcpTools(context);
  try {
    const mcp = await tools.call("workspace-files", {
      action: "grep",
      workspaceId: workspaceId,
      pattern: "answer",
      path: "src",
    });
    assertStep(
      "MCP workspace-files grep answers the same matches",
      !mcp.isError &&
        (JSON.parse(mcp.text) as WorkspaceGrepResult).matches.length === 2,
      mcp.text.slice(0, 300),
    );
  } finally {
    await tools.close();
  }
}
