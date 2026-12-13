import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { workspaceNamespace } from "../../../packages/convex/model/workspaceRules.ts";
import { broodsCli } from "../cli.ts";
import {
  assertStep,
  convexResult,
  pollUntil,
  unmountWorkspace,
  type VerifyContext,
} from "../harness.ts";
import { mountDisk } from "./workspace-sharing.ts";

// A workspace's disk now and its daily sizes, on the API, the CLI and the SDK.
export async function workspaceStatus(context: VerifyContext): Promise<void> {
  const account = context.account;
  const { accountId } = await account.getAccount();
  const name = `status-${context.runId}`;
  const { workspaceId } = await account.createWorkspace({ name: name });
  const fresh = await account.getWorkspace(workspaceId);
  await account.writeWorkspaceFile(workspaceId, "notes.txt", "twelve bytes");

  const scratch = mkdtempSync(join(tmpdir(), "broods-status-"));
  const mountPath = join(scratch, "mount");
  try {
    const mount = mountDisk(
      context.byeol,
      await workspaceNamespace(accountId, workspaceId),
      mountPath,
    );
    writeFileSync(join(mountPath, "from-mount.txt"), "written on the mount\n");
    const mounted = await pollUntil(
      { initialIntervalMs: 100, maxIntervalMs: 500, timeoutMs: 10_000 },
      async () => {
        const status = (await account.getWorkspace(workspaceId))?.status;

        return status && status.writers === 1 ? status : null;
      },
    );
    const cli = await broodsCli(context, ["workspace", "get", name, "--json"]);
    const printed = (JSON.parse(cli.stdout) as { status: { writers: number } })
      .status;
    assertStep(
      "with a mount writing, GET and broods workspace get show one writer and the bytes",
      fresh?.status === null &&
        mount.ok &&
        mounted !== null &&
        mounted.bytes >= 12 &&
        printed.writers === 1,
      JSON.stringify({
        fresh: fresh?.status,
        mounted: mounted,
        cli: cli.stdout,
      }),
    );
  } finally {
    unmountWorkspace(mountPath);
    rmSync(scratch, { recursive: true, force: true });
  }
  const drained = await pollUntil(
    { initialIntervalMs: 100, maxIntervalMs: 500, timeoutMs: 15_000 },
    async () =>
      (await account.getWorkspace(workspaceId))?.status?.writers === 0
        ? true
        : null,
  );
  assertStep("once the mount is gone, writers is 0", drained === true, "");

  // The daily meter needs the stack's buckets; the case writes the snapshot it would.
  convexResult(
    context,
    "workspace/usage:recordSnapshots",
    {
      accountId: accountId,
      at: Date.now(),
      workspaces: [{ workspaceId: workspaceId, bytes: 1234 }],
    },
    "a storage snapshot is recorded",
  );
  const usage = await account.readWorkspaceUsage(workspaceId, "7d");
  const cliUsage = await broodsCli(context, ["workspace", "usage", name]);
  assertStep(
    "the usage route and broods workspace usage answer the snapshot",
    usage?.storage.at(-1)?.bytes === 1234 &&
      (JSON.parse(cliUsage.stdout) as { storage: { bytes: number }[] }).storage
        .length === 1,
    `${JSON.stringify(usage)} ${cliUsage.stderr}`,
  );

  await account.deleteWorkspace(workspaceId, { purge: true });
}
