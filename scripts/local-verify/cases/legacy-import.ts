import { workspaceNamespace } from "../../../packages/convex/model/workspaceRules.ts";
import {
  assertStep,
  convexResult,
  pollUntil,
  type VerifyContext,
} from "../harness.ts";
import { ensureBucket, listKeys, s3Request } from "../s3.ts";

// The cutover: a managed workspace's pre-Byeol objects show the moment its disk is first made,
// copy in behind, and leave the old bucket only when an operator verifies and asks.
export async function legacyImport(context: VerifyContext): Promise<void> {
  const account = context.account;
  const store = context.s3;
  const { accountId } = await account.getAccount();
  const { workspaceId } = await account.createWorkspace({
    name: `cutover-${context.runId}`,
  });
  const prefix = `${await workspaceNamespace(accountId, workspaceId)}/`;
  const big = "x".repeat(3 * 1024 * 1024);
  await ensureBucket(store, store.legacyBucket);
  for (const [key, body] of [
    ["notes/plan.md", "# the old plan\n"],
    ["data/big.bin", big],
    ["empty/", ""],
  ] as const)
    await s3Request(store, "PUT", `/${store.legacyBucket}/${prefix}${key}`, {
      body: body,
    });
  const ids = { accountId: accountId, workspaceId: workspaceId };
  try {
    const before = await account.getWorkspace(workspaceId);
    await account.writeWorkspaceFile(workspaceId, "new.txt", "written now");
    const files = (await account.listWorkspaceFiles(workspaceId)).map(
      (file) => file.path,
    );
    const plan = await (
      await account.readWorkspaceFile(workspaceId, "notes/plan.md")
    )?.text();
    assertStep(
      "the first write makes the disk over the old prefix: old files show beside the new one",
      before?.status === null &&
        ["notes/plan.md", "data/big.bin", "empty", "new.txt"].every((path) =>
          files.includes(path),
        ) &&
        plan === "# the old plan\n",
      JSON.stringify({ before: before?.status, files: files, plan: plan }),
    );
    const complete = await context.measure("the import copies in", () =>
      pollUntil(
        { initialIntervalMs: 200, maxIntervalMs: 1_000, timeoutMs: 60_000 },
        async () => {
          const copy = (await account.getWorkspace(workspaceId))?.status
            ?.import;

          return copy?.state === "complete" ? copy : null;
        },
      ),
    );
    assertStep(
      "the workspace status shows the import complete, every byte copied",
      complete !== null &&
        complete.files === 2 &&
        complete.bytesDone === complete.bytes &&
        complete.errorCount === 0,
      JSON.stringify(complete),
    );

    const untouched = await listKeys(store, store.legacyBucket, prefix);
    const reports = convexResult<{ disk: string; verified: boolean }[]>(
      context,
      "workspace/legacyImport:verify",
      ids,
      "the operator verifies the import",
    );
    assertStep(
      "the copy alone deletes nothing, and the operator's verify matches every file",
      untouched.length === 3 && reports.length === 1 && reports[0]!.verified,
      JSON.stringify({ untouched: untouched, reports: reports }),
    );
    const deleted = convexResult<{ disk: string; deleted: number }[]>(
      context,
      "workspace/legacyImport:deleteSource",
      ids,
      "the operator deletes the old objects of this workspace",
    );
    const left = await listKeys(store, store.legacyBucket, prefix);
    const after = await (
      await account.readWorkspaceFile(workspaceId, "data/big.bin")
    )?.text();
    const status = (await account.getWorkspace(workspaceId))?.status?.import;
    assertStep(
      "only the listed files leave the old bucket, and they still read from the copy",
      deleted[0]?.deleted === 2 &&
        left.length === 1 &&
        left[0] === `${prefix}empty/` &&
        after?.length === big.length &&
        status?.sourceDeleted === 2 &&
        status.verifiedAt !== undefined,
      JSON.stringify({ deleted: deleted, left: left, status: status }),
    );
  } finally {
    await account.deleteWorkspace(workspaceId, { purge: true });
    for (const key of await listKeys(store, store.legacyBucket, prefix))
      await s3Request(store, "DELETE", `/${store.legacyBucket}/${key}`);
  }
}
