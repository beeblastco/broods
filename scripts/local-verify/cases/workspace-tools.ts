import {
  aiSdkTools,
  workspaceTools,
} from "../../../packages/broods/src/tools.ts";
import { assertStep, type VerifyContext } from "../harness.ts";

// `broods/tools` on a real workspace: the AI SDK wrapping an outside agent would call.
export async function workspaceToolsCase(
  context: VerifyContext,
): Promise<void> {
  const workspace = await context.account.createWorkspace({
    name: `tools-${context.runId}`,
  });
  try {
    const tools = aiSdkTools(
      workspaceTools(context.account, { workspaceId: workspace.workspaceId }),
    );
    const call = async (
      name: string,
      input: Record<string, string>,
    ): Promise<unknown> => {
      const execute = tools[name]?.execute;
      if (!execute) throw new Error(`no ${name} tool`);
      // Typed off the tool itself: `ai` resolves only from packages/broods.
      const options: Parameters<typeof execute>[1] = {
        toolCallId: `${name}-${context.runId}`,
        messages: [],
        context: {},
      };

      return await execute(input, options);
    };

    await context.measure("write through the tools", async () => {
      await call("write_file", { path: "notes/plan.md", content: "ship it" });
      await call("write_file", { path: "src/app.ts", content: "ship = 1" });
    });
    const read = await call("read_file", { path: "notes/plan.md" });
    assertStep(
      "read_file returns what write_file wrote",
      read === "ship it",
      String(read),
    );
    const listed = await call("list_files", {});
    assertStep(
      "list_files shows both folders",
      listed === "notes/\nsrc/",
      String(listed),
    );
    const globbed = await call("glob", { pattern: "**/*.ts" });
    assertStep(
      "glob finds the source file",
      globbed === "src/app.ts",
      String(globbed),
    );
    const grepped = await call("grep", { pattern: "ship" });
    assertStep(
      "grep finds the word in both files",
      grepped === "notes/plan.md:1:ship it\nsrc/app.ts:1:ship = 1",
      String(grepped),
    );
    await call("delete_file", { path: "notes" });
    const gone = await call("read_file", { path: "notes/plan.md" });
    assertStep(
      "delete_file removes the folder",
      gone === "No such file: notes/plan.md",
      String(gone),
    );
  } finally {
    await context.account.deleteWorkspace(workspace.workspaceId, {
      purge: true,
    });
  }
}
