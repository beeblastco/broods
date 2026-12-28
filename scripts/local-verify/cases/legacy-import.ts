import {
  normalizeFilesystemNamespace,
  workspaceNamespace,
} from "../../../packages/convex/model/workspaceRules.ts";
import {
  assertStep,
  convexResult,
  pollUntil,
  type VerifyContext,
} from "../harness.ts";
import { ensureBucket, listKeys, s3Request } from "../s3.ts";

const LOST_FOLDER = `agent/fs-${"0".repeat(40)}`;

interface ImportStatus {
  disks: { folder: string | null; import: { state: string } | null }[];
  waiting: string[];
  unowned: string[];
}

// The cutover: a managed workspace's pre-file-system objects show the moment its disk is first
// made, copy in behind, and leave the old bucket only when an operator verifies and asks. An
// agent's private folder goes to that agent's own disk alone, one nobody owns to none.
export async function legacyImport(context: VerifyContext): Promise<void> {
  const account = context.account;
  const store = context.s3;
  const { accountId } = await account.getAccount();
  const { workspaceId } = await account.createWorkspace({
    name: `cutover-${context.runId}`,
    config: { storage: { provider: "s3" }, isolation: "agent" },
  });
  const { agentId } = await account.createAgent({
    name: `cutover-${context.runId}`,
    config: {},
  });
  const own = `agent/${await normalizeFilesystemNamespace(agentId)}`;
  const prefix = `${await workspaceNamespace(accountId, workspaceId)}/`;
  const big = "x".repeat(3 * 1024 * 1024);
  await ensureBucket(store, store.legacyBucket);
  for (const [key, body] of [
    ["notes/plan.md", "# the old plan\n"],
    ["data/big.bin", big],
    ["empty/", ""],
    [`${own}/private.md`, "the agent's"],
    [`${LOST_FOLDER}/lost.md`, "a deleted agent's"],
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
      "the first write makes the disk over the old prefix: old shared files show beside the new one, private folders do not",
      before?.status === null &&
        ["notes/plan.md", "data/big.bin", "empty", "new.txt"].every((path) =>
          files.includes(path),
        ) &&
        !files.some((path) => path.startsWith("agent")) &&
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

    const run = convexResult<{ done: number; failed: unknown[] }>(
      context,
      "workspace/legacyImport:start",
      ids,
      "the operator makes the disks of the private folders",
    );
    const folders = await context.measure("the private folder copies in", () =>
      pollUntil(
        { initialIntervalMs: 1_000, maxIntervalMs: 2_000, timeoutMs: 60_000 },
        async () => {
          const now = convexResult<ImportStatus>(
            context,
            "workspace/legacyImport:status",
            ids,
            "the operator reads the import's disks",
          );

          return now.disks.every((disk) => disk.import?.state === "complete")
            ? now
            : null;
        },
      ),
    );
    const mine = await (
      await account.readWorkspaceFile(workspaceId, `${own}/private.md`)
    )?.text();
    assertStep(
      "the agent's old files are on its own disk, and a folder nobody owns is only listed",
      run.failed.length === 0 &&
        folders?.disks.length === 2 &&
        folders.disks.some((disk) => disk.folder === own) &&
        folders.waiting.length === 0 &&
        folders.unowned.join() === LOST_FOLDER &&
        mine === "the agent's",
      JSON.stringify({ run: run, folders: folders, mine: mine }),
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
      untouched.length === 5 &&
        reports.length === 2 &&
        reports.every((report) => report.verified),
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
      deleted.reduce((sum, disk) => sum + disk.deleted, 0) === 3 &&
        left.toSorted().join() ===
          [`${prefix}${LOST_FOLDER}/lost.md`, `${prefix}empty/`].join() &&
        after?.length === big.length &&
        status?.sourceDeleted === 2 &&
        status.verifiedAt !== undefined,
      JSON.stringify({ deleted: deleted, left: left, status: status }),
    );
  } finally {
    await account.deleteAgent(agentId);
    await account.deleteWorkspace(workspaceId, { purge: true });
    for (const key of await listKeys(store, store.legacyBucket, prefix))
      await s3Request(store, "DELETE", `/${store.legacyBucket}/${key}`);
  }
}
