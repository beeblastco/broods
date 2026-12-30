import type { Suite } from "../suite.ts";

const FILE_SYSTEM = "packages/convex/model/fileSystem.ts";
const RUNBOOK = "packages/convex/workspace/legacyImport.ts";
const ACCOUNTS = "apps/core/src/accounts/cleanup.ts";
const CORE = "apps/core/src/shared/legacy-import.ts";
const INTEGRATIONS = "apps/core/src/harness/integrations.ts";
const S3 = "apps/core/src/shared/s3.ts";
const DRAIN = "apps/core/src/harness/sandbox/release-drain.ts";
const SESSION = "apps/core/src/harness/sandbox/file-system-session.ts";

/**
 * Workspace files: their move to the file server, and the end of a sandbox that still holds some.
 */
export const suite: Suite = {
  name: "cutover",
  tests: ["formal/replay/cutover.test.ts"],
  env: {},
  mutations: [
    {
      name: "a first disk is made without a look for old files",
      file: FILE_SYSTEM,
      find: "      await assertNoOldFiles(this);\n",
      replace: "",
    },
    {
      name: "a missing disk reads as empty without a look for old files",
      file: FILE_SYSTEM,
      find: "return await assertNoOldFiles();",
      replace: "return;",
    },
    {
      name: "old files in the platform bucket are not refused",
      file: FILE_SYSTEM,
      find: "if (folders.some((folder) => LEGACY_FOLDER.test(folder)))",
      replace: "if (false)",
    },
    {
      name: "a wrong old bucket's name passes for the right one",
      file: FILE_SYSTEM,
      find: "if (noOldFiles || !bucket || named === bucket) return;",
      replace: "if (noOldFiles || !bucket || named) return;",
    },
    {
      name: "an import does not compare the old bucket's name",
      file: FILE_SYSTEM,
      find: "    if (!status) await assertNoOldFiles();\n",
      replace: "",
    },
    {
      name: "start does not compare the old bucket's name",
      file: RUNBOOK,
      find: "    await assertNoOldFiles();\n    if (args.accountId",
      replace: "    if (args.accountId",
    },
    {
      name: "no old files is remembered before the bucket is read",
      file: FILE_SYSTEM,
      find: "  const folders = await platformFolders(",
      replace: "  noOldFiles = true;\n  const folders = await platformFolders(",
    },
    {
      name: "an opened disk is never looked at again",
      file: FILE_SYSTEM,
      find: "openedDisks.has(this.id) && !process.env.LEGACY_WORKSPACE_BUCKET",
      replace: "openedDisks.has(this.id)",
    },
    {
      name: "a process without keys makes a first disk",
      file: FILE_SYSTEM,
      find: 'if (!status) throw legacyBucketUnread("this process has no keys to it");',
      replace: "",
    },
    {
      name: "a listing that failed is not asked for again",
      file: FILE_SYSTEM,
      find: 'status?.import?.state === "copying" &&',
      replace: "status?.import &&",
    },
    {
      name: "a complete import is sent keys again",
      file: FILE_SYSTEM,
      find: '(!status.import || status.import.state === "complete")',
      replace: "!status.import",
    },
    {
      name: "a copy without keys gets none",
      file: FILE_SYSTEM,
      find: 'status.import.credentials === "valid"',
      replace: "true",
    },
    {
      name: "a disk that was never listed is opened",
      file: FILE_SYSTEM,
      find: 'if (from.state === "listing")',
      replace: "if (false)",
    },
    {
      name: "an import takes the private folders inside",
      file: FILE_SYSTEM,
      find: 'const PRIVATE_FOLDERS = "*/fs-[0-9a-f]{40}/";',
      replace: 'const PRIVATE_FOLDERS = "*/fs-[0-9a-f]{41}/";',
    },
    {
      name: "a finished import gets no keys before a verify",
      file: RUNBOOK,
      find: "await disk.refreshImport(true);",
      replace: "await disk.refreshImport();",
    },
    {
      name: "old objects are deleted though a disk does not verify",
      file: RUNBOOK,
      find: "if (reports.length === 0 || failed.length > 0)",
      replace: "if (reports.length === 0)",
    },
    {
      name: "a verify leaves out unfinished imports",
      file: RUNBOOK,
      find: "if (!(await disk.summary())?.import) continue;",
      replace:
        'if ((await disk.summary())?.import?.state !== "complete") continue;',
    },
    {
      name: "a folder without an owner counts as waiting",
      file: RUNBOOK,
      find: "(owned(folder) ? waiting : unowned).push(folder);",
      replace: "waiting.push(folder);",
    },
    {
      name: "folders inside a private folder are not found",
      file: RUNBOOK,
      find: "    ...(await inside(outer.map((folder): string => `${folder}/`))),\n",
      replace: "",
    },
    {
      name: "start makes only the shared disk",
      file: RUNBOOK,
      find: "const page = folders.slice(0, FOLDER_PAGE_SIZE);",
      replace: "const page = folders.slice(0, 0);",
    },
    {
      name: "an ended conversation leaves its old files",
      file: CORE,
      find: 'if (!optionalEnv("LEGACY_WORKSPACE_BUCKET")) return 0;',
      replace: "return 0;",
    },
    {
      name: "an ended conversation loses its disk before its old files",
      file: INTEGRATIONS,
      find: "      deleted += await deleteLegacyFiles(namespace);\n",
      replace:
        "      await disk.destroy({ purge: true });\n      deleted += await deleteLegacyFiles(namespace);\n",
    },
    {
      name: "an ended conversation loses its disk though old files are left",
      file: INTEGRATIONS,
      find: "deleted += await deleteLegacyFiles(namespace);\n",
      replace:
        "deleted += await deleteLegacyFiles(namespace).catch((): number => 0);\n",
    },
    {
      name: "an ended conversation's disk goes to the trash",
      file: INTEGRATIONS,
      find: "          purge: true,\n          fence: fence,\n",
      replace: "          fence: fence,\n",
    },
    {
      name: "an ended conversation's folder goes in whatever state it is",
      file: INTEGRATIONS,
      find: "          since: mark,\n",
      replace: "",
    },
    {
      name: "a purge names no disk, only how often it changed",
      file: FILE_SYSTEM,
      find: "`if_identity=${options.since.identity}`",
      replace: "`if_identity=${(await this.mark())?.identity}`",
    },
    {
      name: "nobody asks for a new message after the look",
      file: INTEGRATIONS,
      find: "const kept = (await isReopened())",
      replace: "const kept = pass < 0 && (await isReopened())",
    },
    {
      name: "nobody asks for a new message before the old files go",
      file: INTEGRATIONS,
      find: "      if (await isReopened())\n",
      replace: "      if (pass < 0 && (await isReopened()))\n",
    },
    {
      name: "a message is looked for before the disk's state is read",
      file: INTEGRATIONS,
      find: "    const mark = await disk.mark();\n    const kept = (await isReopened())",
      replace:
        "    const again = await isReopened();\n    const mark = await disk.mark();\n    const kept = again",
    },
    {
      name: "a folder without a disk is not looked for in the trash",
      file: INTEGRATIONS,
      find: "!mark && KEPT_IN_TRASH",
      replace: "!mark && pass < 0 && KEPT_IN_TRASH",
    },
    {
      name: "a changed folder is not looked at again",
      file: INTEGRATIONS,
      find: "const CLOSE_PASSES = 3;",
      replace: "const CLOSE_PASSES = 1;",
    },
    {
      name: "a disk made while the old files go is left",
      file: INTEGRATIONS,
      find: ": !(await disk.mark());",
      replace: ": (await disk.mark(), true);",
    },
    {
      name: "a deleted account loses its disks before its old files",
      file: ACCOUNTS,
      find: "  // Every old object before any disk",
      replace:
        "  for (const { workspaceId } of workspaces)\n    await destroyFileSystemWorkspace(workspaceNamespace(accountId, workspaceId));\n  // Every old object before any disk",
    },
    {
      name: "a cleanup without the setting passes old files over",
      file: CORE,
      find: "  await assertNoOldFiles();\n  if (",
      replace: "  if (",
    },
    {
      name: "a failed delete of old files is not tried again",
      file: CORE,
      find: "DELETE_RETRY_DELAYS_MS = [1_000, 5_000]",
      replace: "DELETE_RETRY_DELAYS_MS: number[] = []",
    },
    {
      name: "only the first page of old files is deleted",
      file: S3,
      find: "    continuationToken = page.NextContinuationToken;\n  } while (continuationToken);\n\n  return deleted;",
      replace: "  } while (continuationToken);\n\n  return deleted;",
    },
    {
      name: "core cannot list the platform bucket",
      file: CORE,
      find: "importLegacyFilesWith(platformBucketKeys, listS3Folders);",
      replace: "importLegacyFilesWith(platformBucketKeys);",
    },
    {
      name: "a sandbox is deleted without the drain",
      file: DRAIN,
      find: "      await drain(request, key",
      replace: "      if (!mounted) await drain(request, key",
    },
    {
      name: "a stopped sandbox is deleted without a start",
      file: DRAIN,
      find: "const opened = open(mounted);",
      replace: "const opened = open(false);",
    },
    {
      name: "a sandbox that cannot save is deleted at once",
      file: DRAIN,
      find: "Date.now() - since < UNSAVED_GIVE_UP_MS",
      replace: "false",
    },
    {
      name: "a sandbox that cannot save is kept for ever",
      file: DRAIN,
      find: "Date.now() - since < UNSAVED_GIVE_UP_MS",
      replace: "true",
    },
    {
      name: "the first try's time is not used",
      file: DRAIN,
      find: "request.unsavedSince ?? markSandboxUnsaved(provider, key, externalId)",
      replace: "Date.now()",
    },
    {
      name: "lost writes are tried again",
      file: DRAIN,
      find: "!lost && canShip",
      replace: "canShip",
    },
    {
      name: "a disk that is gone is waited for",
      file: DRAIN,
      find: "!lost && canShip",
      replace: "!lost",
    },
    {
      name: "a delete that loses writes has no audit event",
      file: DRAIN,
      find: "request.accountId ?? (kept ? undefined : ownerId)",
      replace: "kept ? request.accountId : undefined",
    },
    {
      name: "commands enter a sandbox that is closing",
      file: SESSION,
      find: "  while (gates.get(sandboxId)?.closed) await gates.get(sandboxId)?.closed;\n  const gate = gateOf(sandboxId);\n  const running",
      replace: "  const gate = gateOf(sandboxId);\n  const running",
    },
  ],
};
