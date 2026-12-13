import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { workspaceTools } from "../../../packages/broods/src/tools.ts";
import { workspaceNamespace } from "../../../packages/convex/model/workspaceRules.ts";
import {
  assertStep,
  unmountWorkspace,
  type VerifyContext,
} from "../harness.ts";
import { mountDisk } from "./workspace-sharing.ts";

const MOUNTS = 3;
const LINES = 50;

// The shared-logs guide: three mounts append to their own log on one workspace, grep finds all.
export async function workspaceSharedLogs(
  context: VerifyContext,
): Promise<void> {
  const { accountId } = await context.account.getAccount();
  const { workspaceId } = await context.account.createWorkspace({
    name: `logs-${context.runId}`,
  });
  const scratch = mkdtempSync(join(tmpdir(), "broods-logs-"));
  const mounts = Array.from({ length: MOUNTS }, (_, index): string =>
    join(scratch, `mount-${index}`),
  );
  try {
    await context.account.writeWorkspaceFile(
      workspaceId,
      "README.md",
      "logs\n",
    );
    const disk = await workspaceNamespace(accountId, workspaceId);
    for (const [index, mountPath] of mounts.entries()) {
      const mount = mountDisk(context.byeol, disk, mountPath);
      assertStep(`mount ${index} is up`, mount.ok, mount.detail);
      mkdirSync(join(mountPath, "logs"), { recursive: true });
    }
    for (let line = 0; line < LINES; line += 1) {
      for (const [index, mountPath] of mounts.entries()) {
        appendFileSync(
          join(mountPath, "logs", `worker-${index}.log`),
          `worker-${index} line ${line} status=ok\n`,
        );
      }
    }
    for (const mountPath of mounts) unmountWorkspace(mountPath);

    const grep = workspaceTools(context.account, {
      workspaceId: workspaceId,
      only: ["grep"],
    })[0];
    const found =
      (await grep?.execute({
        pattern: "status=ok",
        path: "logs/*.log",
      })) ?? "";
    const lines = found.split("\n").filter((entry): boolean => entry !== "");
    assertStep(
      "grep finds every line all three mounts appended",
      lines.length === MOUNTS * LINES,
      `${lines.length} lines: ${found.slice(-300)}`,
    );
  } finally {
    for (const mountPath of mounts) unmountWorkspace(mountPath);
    rmSync(scratch, { recursive: true, force: true });
    await context.account.deleteWorkspace(workspaceId, { purge: true });
  }
}
