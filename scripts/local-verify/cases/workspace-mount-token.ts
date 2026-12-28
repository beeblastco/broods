import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startBroodsCli } from "../cli.ts";
import {
  assertStep,
  mountsUnder,
  pollUntil,
  unmountWorkspace,
  type VerifyContext,
} from "../harness.ts";
import { broodsMcpTools } from "../mcp-client.ts";

// A workspace mounted from outside Broods: `broods workspace mount` writes, a read-only token
// answers EROFS, a revoke ends its mount, and the list tells active, expired and revoked apart.
export async function workspaceMountToken(
  context: VerifyContext,
): Promise<void> {
  const name = `mount-${context.runId}`;
  const { workspaceId } = await context.account.createWorkspace({
    name: name,
  });
  const scratch = mkdtempSync(join(tmpdir(), "broods-mount-"));
  const writable = join(scratch, "rw");
  const readable = join(scratch, "ro");
  const cli = startBroodsCli(context, [
    "workspace",
    "mount",
    name,
    writable,
    "--file-system",
    context.fileSystem.bin,
  ]);
  try {
    const up = await pollUntil(
      { initialIntervalMs: 100, maxIntervalMs: 250, timeoutMs: 20_000 },
      async (): Promise<true | null> =>
        mountsUnder(scratch).includes(writable) ? true : null,
    );
    if (up !== true) cli.kill();
    assertStep(
      "broods workspace mount mounts the workspace",
      up === true,
      up === true ? "" : await new Response(cli.stderr).text(),
    );
    writeFileSync(join(writable, "hello.txt"), "from outside\n");
    const stored = await pollUntil(
      { initialIntervalMs: 100, maxIntervalMs: 500, timeoutMs: 15_000 },
      async (): Promise<string | null> => {
        const response = await context.account.readWorkspaceFile(
          workspaceId,
          "hello.txt",
        );
        const text = await response?.text();

        return text === "from outside\n" ? text : null;
      },
    );
    assertStep(
      "a write through the mount reads back over the files API",
      stored !== null,
      String(stored),
    );

    const reader = await context.account.createWorkspaceMountToken(
      workspaceId,
      { name: "reader", readOnly: true },
    );
    const mounted = mountWithToken(
      context.fileSystem.bin,
      reader.server,
      reader.token,
      readable,
    );
    assertStep("the read-only token mounts", mounted.ok, mounted.detail);
    const refused = attempt(() => writeFileSync(join(readable, "no.txt"), "x"));
    assertStep(
      "a read-only mount answers EROFS and reads the workspace",
      refused === "EROFS" &&
        readFileSync(join(readable, "hello.txt"), "utf8") === "from outside\n",
      String(refused),
    );

    await context.account.revokeWorkspaceMountToken(
      workspaceId,
      reader.tokenId,
    );
    // Cached reads may still answer; a file written after the revoke never reaches the mount.
    await Bun.sleep(7_000);
    await context.account.writeWorkspaceFile(workspaceId, "after.txt", "new\n");
    await Bun.sleep(2_000);
    const ended = attempt(() => readFileSync(join(readable, "after.txt")));
    const rwSees = attempt(() => readFileSync(join(writable, "after.txt")));
    assertStep(
      "revoking the token ends its mount, and the other mount goes on",
      ended !== null && rwSees === null,
      JSON.stringify({ ended: ended, rwSees: rwSees }),
    );

    await context.account.createWorkspaceMountToken(workspaceId, {
      name: "short",
      ttlSeconds: 1,
    });
    await Bun.sleep(1_500);
    const statuses = Object.fromEntries(
      (await context.account.listWorkspaceMountTokens(workspaceId)).map(
        (token): [string, string] => [token.name, token.status],
      ),
    );
    const tools = await broodsMcpTools(context);
    let mcpCount = -1;
    try {
      const listed = await tools.call("workspace-files", {
        action: "mount-token-list",
        workspaceId: workspaceId,
      });
      mcpCount = listed.isError ? -1 : (JSON.parse(listed.text) as []).length;
    } finally {
      await tools.close();
    }
    assertStep(
      "the list shows the CLI's token active, the short one expired and the reader revoked, on SDK and MCP",
      statuses.reader === "revoked" &&
        statuses.short === "expired" &&
        Object.values(statuses).filter((status) => status === "active")
          .length === 1 &&
        mcpCount === 3,
      JSON.stringify({ statuses: statuses, mcpCount: mcpCount }),
    );
  } finally {
    unmountWorkspace(readable);
    spawnSync("fusermount3", ["-u", writable]);
  }
  const exited = await Promise.race([cli.exited, Bun.sleep(15_000)]);
  const after = await context.account.listWorkspaceMountTokens(workspaceId);
  assertStep(
    "the mount stops when unmounted and revokes its own token",
    exited === 0 && after.every((token) => token.status !== "active"),
    `${String(exited)} ${JSON.stringify(after)} ${await new Response(cli.stderr).text()}`,
  );
  writeFileSync(join(scratch, "mine.txt"), "mine\n");
  const over = startBroodsCli(context, ["workspace", "mount", name, scratch]);
  assertStep(
    "the folder it made is gone, and a folder with files in it is refused",
    !existsSync(writable) &&
      (await over.exited) === 1 &&
      (await new Response(over.stderr).text()).includes("is not empty"),
    String(existsSync(writable)),
  );
  unmountWorkspace(writable);
  rmSync(scratch, { recursive: true, force: true });
}

// The errno code a call fails with, or null when it succeeds.
function attempt(call: () => unknown): string | null {
  try {
    call();

    return null;
  } catch (error) {
    return error instanceof Error && "code" in error
      ? String(error.code)
      : String(error);
  }
}

function mountWithToken(
  bin: string,
  server: string,
  token: string,
  mountPath: string,
): { ok: boolean; detail: string } {
  const result = spawnSync(
    bin,
    ["session", "up", "--server", server, mountPath],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        FILE_SYSTEM_TOKEN: token,
      },
    },
  );

  return {
    ok:
      result.status === 0 &&
      mountsUnder(join(mountPath, "..")).includes(mountPath),
    detail: `${result.status} ${result.stderr}`,
  };
}
