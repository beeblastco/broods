import type { Suite } from "../suite.ts";

const BYEOL = "packages/convex/model/byeol.ts";
const RUNBOOK = "packages/convex/workspace/legacyImport.ts";
const CORE = "apps/core/src/shared/legacy-import.ts";
const DRAIN = "apps/core/src/harness/sandbox/release-drain.ts";
const SESSION = "apps/core/src/harness/sandbox/byeol-session.ts";

/** Workspace files: their move to Byeol, and the end of a sandbox that still holds some. */
export const suite: Suite = {
  name: "cutover",
  tests: ["formal/replay/cutover.test.ts"],
  env: {},
  mutations: [
    {
      name: "a first disk is made without a look for old files",
      file: BYEOL,
      find: "      await assertNoOldFiles(this);\n",
      replace: "",
    },
    {
      name: "a missing disk reads as empty without a look for old files",
      file: BYEOL,
      find: "return await assertNoOldFiles();",
      replace: "return;",
    },
    {
      name: "old files in the platform bucket are not refused",
      file: BYEOL,
      find: "if (folders.some((folder) => LEGACY_FOLDER.test(folder)))",
      replace: "if (false)",
    },
    {
      name: "no old files is remembered before the bucket is read",
      file: BYEOL,
      find: "  const folders = await platformFolders(",
      replace: "  noOldFiles = true;\n  const folders = await platformFolders(",
    },
    {
      name: "an opened disk is never looked at again",
      file: BYEOL,
      find: "openedDisks.has(this.id) && !process.env.LEGACY_WORKSPACE_BUCKET",
      replace: "openedDisks.has(this.id)",
    },
    {
      name: "a process without keys makes a first disk",
      file: BYEOL,
      find: 'if (!status) throw legacyBucketUnread("this process has no keys to it");',
      replace: "",
    },
    {
      name: "a listing that failed is not asked for again",
      file: BYEOL,
      find: 'status?.import?.state === "copying" &&',
      replace: "status?.import &&",
    },
    {
      name: "a complete import is sent keys again",
      file: BYEOL,
      find: '(!status.import || status.import.state === "complete")',
      replace: "!status.import",
    },
    {
      name: "a copy without keys gets none",
      file: BYEOL,
      find: 'status.import.credentials === "valid"',
      replace: "true",
    },
    {
      name: "a disk that was never listed is opened",
      file: BYEOL,
      find: 'if (from.state === "listing")',
      replace: "if (false)",
    },
    {
      name: "an import takes the private folders inside",
      file: BYEOL,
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
      name: "core cannot list the platform bucket",
      file: CORE,
      find: "importLegacyFilesWith(platformBucketKeys, listS3Folders);",
      replace: "importLegacyFilesWith(platformBucketKeys);",
    },
    {
      name: "a sandbox is deleted without the drain",
      file: DRAIN,
      find: "if (sessions)\n        await drain(",
      replace: "if (false)\n        await drain(",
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
