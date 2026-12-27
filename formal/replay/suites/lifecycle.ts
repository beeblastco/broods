import type { Suite } from "../suite.ts";

const ACTIONS = "packages/convex/aws/workspaceFiles.ts";
const CHECKPOINTS = "packages/convex/model/workspaceCheckpoints.ts";
const CONFIGS = "packages/convex/workspace/configs.ts";
const FILE_SYSTEM = "packages/convex/model/fileSystem.ts";
const TOKENS = "packages/convex/workspace/mountTokens.ts";
const CORE_TOKENS = "apps/core/src/workspace-mount-tokens.ts";
const ROUTES = "packages/convex/config/routes/shared.ts";
const MOUNT = "apps/core/src/harness/sandbox/file-system-mount.ts";

/** A workspace that is deleted, purged, restored or forked while requests are under way. */
export const suite: Suite = {
  name: "lifecycle",
  tests: ["formal/replay/lifecycle.test.ts"],
  env: {},
  mutations: [
    {
      name: "a delete does not name its fence",
      file: FILE_SYSTEM,
      find: "...(options.fence === undefined ? [] : [`fence=${options.fence}`]),",
      replace: "",
    },
    {
      name: "a delete keeps the fence of the row",
      file: CONFIGS,
      find: "const fence = raisedFence(doc);\n  await ctx.db.patch(doc._id, { ...change",
      replace:
        "const fence = fenceOf(doc);\n  await ctx.db.patch(doc._id, { ...change",
    },
    {
      name: "a restore keeps the fence of the delete",
      file: CONFIGS,
      find: "const fence = raisedFence(doc);\n    await ctx.db.patch(doc._id, { fence: fence });",
      replace: "const fence = fenceOf(doc);",
    },
    {
      name: "a pass does not ask again after it listed the disks",
      file: CONFIGS,
      find: "if (args.fence === undefined || fenceOf(doc) !== args.fence) return false;",
      replace: "",
    },
    {
      name: "a restore skips the disks that are not in the trash",
      file: FILE_SYSTEM,
      find: "    ...disks,\n    ...Object.keys(trash).filter(",
      replace: "    ...Object.keys(trash).filter(",
    },
    {
      name: "a restore is live before its disks answered",
      file: ACTIONS,
      find: "      await undeleteFileSystemWorkspace(",
      replace:
        "      await ctx.runMutation(internal.workspace.configs.publish, attempt);\n      await undeleteFileSystemWorkspace(",
    },
    {
      name: "a fork is live before its disk is there",
      file: CHECKPOINTS,
      find: "    await disk.branch(name, branch);",
      replace:
        "    await ctx.runMutation(internal.workspace.configs.publish, fork);\n    await disk.branch(name, branch);",
    },
    {
      name: "a fork that failed stays",
      file: CHECKPOINTS,
      find: "    await ctx.runMutation(internal.workspace.configs.giveUp, fork);\n",
      replace: "",
    },
    {
      name: "a restore that failed leaves its disks out of the trash",
      file: ACTIONS,
      find: "      await ctx.runMutation(internal.workspace.configs.giveUp, attempt);\n",
      replace: "",
    },
    {
      name: "a repeat of a purge changes nothing",
      file: CONFIGS,
      find: "    const forks = (\n",
      replace:
        "    if (doc.pending) return fenceOf(doc);\n    const forks = (\n",
    },
    {
      name: "a purge can be taken back",
      file: CONFIGS,
      find: `if (doc?.pending === "purging")
      throw new ClientError(
        "The workspace was purged: it cannot be restored",
        "conflict",
      );
    if (!doc?.deletedAt || doc.pending)`,
      replace: "if (!doc?.deletedAt)",
    },
    {
      name: "the 7 days end a restore that is under way",
      file: CONFIGS,
      find: "if (doc && inTrash(doc) && fenceOf(doc) === args.fence)",
      replace: "if (doc && inTrash(doc))",
    },
    {
      name: "the row goes though a later call has it",
      file: CONFIGS,
      find: "return doc && fenceOf(doc) === attempt.fence ? doc : null;",
      replace: "return doc;",
    },
    {
      name: "a restore ends tokens only up to the delete",
      file: TOKENS,
      find: "return Math.max(deletedAt, ...rows.map((row) => row.createdAt));",
      replace: "return deletedAt;",
    },
    {
      name: "a delete leaves the tokens listed as active",
      file: CONFIGS,
      find: "  await markMountTokensRevoked(ctx, ownerOf(doc), now);\n\n  return await schedulePasses(",
      replace: "  return await schedulePasses(",
    },
    {
      name: "a token is stamped below what the disk takes",
      file: MOUNT,
      find: "return Math.max(Date.now(), from);",
      replace: "return Date.now() + 0 * from;",
    },
    {
      name: "a token is listed as revoked though the file server did not answer",
      file: CORE_TOKENS,
      find: "  try {\n    await (\n      await fileSystemDisk(",
      replace:
        "  await adminMutation(internal.workspace.mountTokens.revoke, {\n    ...keys,\n    tokenId: tokenId,\n    actor: auditActorOf(auth),\n  });\n  try {\n    await (\n      await fileSystemDisk(",
    },
    {
      name: "a caller with an old setting makes a new disk fast itself",
      file: FILE_SYSTEM,
      find: 'ack: "store",',
      replace: "ack: ackOf(saves?.asked),",
    },
    {
      name: "a mount takes a disk that still saves early as it is",
      file: FILE_SYSTEM,
      find: "if (saves && ack && ack !== ackOf(saves.asked))",
      replace: "if (saves && !ack)",
    },
    {
      name: "a pass ends the sandboxes though a later call has the workspace",
      file: ROUTES,
      find: "  if (onlyIf && !(await onlyIf())) return;\n",
      replace: "",
    },
    {
      name: "a pass ends whatever sandbox has the key by then",
      file: ROUTES,
      find: "...(onlyIf ? { externalId: instance.externalId } : {}),",
      replace: "",
    },
  ],
};
