// Like sandboxConfigs.ts, but a workspace config holds no secrets, so it is stored in plaintext.

import { v, type Infer } from "convex/values";
import {
  paginationOptsValidator,
  type Expression,
  type FilterBuilder,
  type NamedTableInfo,
  type PaginationResult,
} from "convex/server";
import { internal } from "../_generated/api";
import {
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from "../_generated/server";
import type { DataModel, Doc, Id } from "../_generated/dataModel";
import { loadValuesForAccount } from "../account/envVars";
import { ACCOUNT_ENV_REF_PATTERN } from "../model/envRefs";
import { loadEnvironmentVariableValues } from "../model/environmentValues";
import { createR2Credentials } from "../model/r2Credentials";
import {
  ATTEMPT_MS,
  PURGE_FIRST_RETRY_MS,
  WORKSPACE_TRASH_MS,
  normalizeWorkspaceConfig,
  normalizeWorkspacePrefix,
  workspaceEnvRefFields,
  workspaceStorageOwnAuth,
  workspaceStorageSecretRefs,
  type WorkspaceBucketKeys,
  type WorkspaceConfig,
} from "../model/workspaceRules";
import { workspaceConfigsFields, paginationCursorFields } from "../schema";
import { ClientError } from "../model/clientError";
import { endedTokensUpTo, markMountTokensRevoked } from "./mountTokens";

export const workspaceConfigDoc = v.object({
  ...workspaceConfigsFields,
  _id: v.id("workspaceConfigs"),
  _creationTime: v.number(),
});

export const ownWorkspace = {
  accountId: v.id("accounts"),
  workspaceId: v.id("workspaceConfigs"),
};
/** One delete, purge, restore or fork of a workspace, by the fence it gave the row. */
const workspaceAttempt = { ...ownWorkspace, fence: v.number() };

const storageRuleViolation = v.object({
  workspaceId: v.id("workspaceConfigs"),
  accountId: v.id("accounts"),
  name: v.string(),
  bucket: v.optional(v.string()),
  reason: v.string(),
});

// v.string(), not v.id, so an unknown id resolves to null instead of throwing. A workspace in
// the trash reads as gone unless `deleted` asks for the trash.
export const getById = internalQuery({
  args: {
    accountId: v.id("accounts"),
    workspaceId: v.string(),
    deleted: v.optional(v.boolean()),
  },
  returns: v.union(workspaceConfigDoc, v.null()),
  handler: async (ctx, args): Promise<Doc<"workspaceConfigs"> | null> => {
    const normalized = ctx.db.normalizeId("workspaceConfigs", args.workspaceId);
    if (!normalized) return null;
    const doc = await ctx.db.get(normalized);
    if (!doc || doc.accountId !== args.accountId) return null;

    return (args.deleted ? inTrash(doc) : doc.deletedAt === undefined)
      ? doc
      : null;
  },
});

/** The workspace a delete is for: a live one, and for a purge or a restore any other too. */
export const getToDelete = internalQuery({
  args: {
    accountId: v.id("accounts"),
    workspaceId: v.string(),
    purge: v.boolean(),
  },
  returns: v.union(workspaceConfigDoc, v.null()),
  handler: async (ctx, args): Promise<Doc<"workspaceConfigs"> | null> => {
    const id = ctx.db.normalizeId("workspaceConfigs", args.workspaceId);
    const doc =
      id && (await ownRow(ctx, { accountId: args.accountId, workspaceId: id }));

    return doc && (args.purge || doc.deletedAt === undefined) ? doc : null;
  },
});

// Live workspaces, or with `deleted` the ones in the trash.
export const list = internalQuery({
  args: { accountId: v.id("accounts"), deleted: v.optional(v.boolean()) },
  returns: v.array(workspaceConfigDoc),
  handler: async (ctx, args): Promise<Doc<"workspaceConfigs">[]> => {
    return await ctx.db
      .query("workspaceConfigs")
      .withIndex("by_accountId_and_name", (q) =>
        q.eq("accountId", args.accountId),
      )
      .filter((q) => listed(q, args.deleted))
      .collect();
  },
});

export const listPage = internalQuery({
  args: {
    accountId: v.id("accounts"),
    deleted: v.optional(v.boolean()),
    paginationOpts: paginationOptsValidator,
  },
  returns: v.object({
    page: v.array(workspaceConfigDoc),
    ...paginationCursorFields,
  }),
  handler: async (
    ctx,
    args,
  ): Promise<PaginationResult<Doc<"workspaceConfigs">>> => {
    return await ctx.db
      .query("workspaceConfigs")
      .withIndex("by_accountId_and_name", (q) =>
        q.eq("accountId", args.accountId),
      )
      .filter((q) => listed(q, args.deleted))
      .paginate(args.paginationOpts);
  },
});

// Every workspace of every account, for the sweep that finds disks no workspace owns.
export const listIdsPage = internalQuery({
  args: { paginationOpts: paginationOptsValidator },
  returns: v.object({
    page: v.array(
      v.object({
        accountId: v.id("accounts"),
        workspaceId: v.id("workspaceConfigs"),
        managed: v.boolean(),
        trashed: v.boolean(),
      }),
    ),
    isDone: v.boolean(),
    continueCursor: v.string(),
  }),
  handler: async (
    ctx,
    args,
  ): Promise<{
    page: {
      accountId: Id<"accounts">;
      workspaceId: Id<"workspaceConfigs">;
      managed: boolean;
      trashed: boolean;
    }[];
    isDone: boolean;
    continueCursor: string;
  }> => {
    const result = await ctx.db
      .query("workspaceConfigs")
      .paginate(args.paginationOpts);

    return {
      page: result.page.map((doc) => ({
        accountId: doc.accountId,
        workspaceId: doc._id,
        managed: managedStorage(doc.config),
        trashed: doc.deletedAt !== undefined,
      })),
      isDone: result.isDone,
      continueCursor: result.continueCursor,
    };
  },
});

// Stored rows are never rewritten when a rule lands; a row it refuses fails to resolve.
export const listStorageRuleViolations = internalQuery({
  args: { paginationOpts: paginationOptsValidator },
  returns: v.object({
    violations: v.array(storageRuleViolation),
    isDone: v.boolean(),
    continueCursor: v.string(),
  }),
  handler: async (
    ctx,
    args,
  ): Promise<{
    violations: Infer<typeof storageRuleViolation>[];
    isDone: boolean;
    continueCursor: string;
  }> => {
    const result = await ctx.db
      .query("workspaceConfigs")
      .paginate(args.paginationOpts);
    const violations = result.page.flatMap((doc) => {
      try {
        normalizeWorkspaceConfig(doc.config);

        return [];
      } catch (error) {
        const bucket = (doc.config as Partial<WorkspaceConfig> | null)?.storage
          ?.bucket;

        return [
          {
            workspaceId: doc._id,
            accountId: doc.accountId,
            name: doc.name,
            ...(typeof bucket === "string" ? { bucket: bucket } : {}),
            reason: error instanceof Error ? error.message : String(error),
          },
        ];
      }
    });

    return {
      violations: violations,
      isDone: result.isDone,
      continueCursor: result.continueCursor,
    };
  },
});

// In a project's stage the row is marked `api`: a canvas save deletes a stage's workspaces that
// no node shows and nothing else manages. A fork reads as gone until `publish`, once its disk is
// there; one whose call died is taken away.
export const create = internalMutation({
  args: {
    accountId: v.id("accounts"),
    name: v.string(),
    description: v.optional(v.string()),
    config: v.any(),
    projectId: v.optional(v.id("projects")),
    stageId: v.optional(v.id("stages")),
    forkedFrom: workspaceConfigsFields.forkedFrom,
  },
  returns: v.id("workspaceConfigs"),
  handler: async (ctx, args): Promise<Id<"workspaceConfigs">> => {
    const account = await ctx.db.get(args.accountId);
    if (!account) {
      throw new Error(`Account not found: ${args.accountId}`);
    }
    if (args.stageId) await assertNameFree(ctx, args);

    const now = Date.now();
    const [source] = args.forkedFrom ?? [];
    if (source && (await ctx.db.get(source))?.deletedAt !== undefined)
      throw new ClientError("Workspace not found", "not_found");
    const workspaceId = await ctx.db.insert("workspaceConfigs", {
      accountId: args.accountId,
      ...(args.projectId && args.stageId
        ? {
            projectId: args.projectId,
            stageId: args.stageId,
            managedBy: "api" as const,
          }
        : {}),
      name: args.name,
      description: args.description,
      config: args.config,
      ...workspaceEnvRefFields(args.config),
      ...(args.forkedFrom
        ? {
            forkedFrom: args.forkedFrom,
            deletedAt: now,
            pending: "creating" as const,
          }
        : {}),
      createdAt: now,
      updatedAt: now,
    });
    if (source)
      await ctx.scheduler.runAfter(
        ATTEMPT_MS,
        internal.workspace.configs.giveUp,
        { accountId: args.accountId, workspaceId: workspaceId, fence: 0 },
      );

    return workspaceId;
  },
});

export const update = internalMutation({
  args: {
    accountId: v.id("accounts"),
    workspaceId: v.string(),
    name: v.optional(v.string()),
    description: v.optional(v.string()),
    config: v.optional(v.any()),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const { accountId, workspaceId, ...patch } = args;
    const doc = await ownedWorkspace(ctx, accountId, workspaceId);
    if (!doc || doc.deletedAt !== undefined) {
      throw new ClientError(
        "Workspace config does not belong to the supplied accountId",
      );
    }

    await ctx.db.patch(doc._id, {
      ...(patch.name !== undefined && { name: patch.name }),
      // Routes clear with an empty string: an undefined argument never arrives.
      ...(patch.description !== undefined && {
        description: patch.description || undefined,
      }),
      ...(patch.config !== undefined && {
        config: patch.config,
        ...workspaceEnvRefFields(patch.config),
      }),
      updatedAt: Date.now(),
    });
    if (patch.config !== undefined)
      await applyChangedSaves(ctx, doc, patch.config);

    return null;
  },
});

export const remove = internalMutation({
  args: {
    accountId: v.id("accounts"),
    workspaceId: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const doc = await ownedWorkspace(ctx, args.accountId, args.workspaceId);
    if (!doc) {
      throw new ClientError(
        "Workspace config does not belong to the supplied accountId",
      );
    }

    await ctx.db.delete(doc._id);

    return null;
  },
});

/** To the trash for 7 days. Answers the fence for its disks' deletes. */
export const trash = internalMutation({
  args: ownWorkspace,
  returns: v.number(),
  handler: async (ctx, args): Promise<number> => {
    const doc = await ownRow(ctx, args);
    if (!doc || doc.deletedAt !== undefined)
      throw new ClientError("Workspace not found", "not_found");

    return await trashWorkspace(ctx, doc, PURGE_FIRST_RETRY_MS);
  },
});

/**
 * Starts a purge, or goes on with one, of a live workspace or one in the trash. Final: the row
 * stays, read as gone, until a pass has deleted every disk.
 */
export const purge = internalMutation({
  args: ownWorkspace,
  returns: v.number(),
  handler: async (ctx, args): Promise<number> => {
    const doc = await ownRow(ctx, args);
    if (!doc || doc.pending === "creating")
      throw new ClientError("Workspace not found", "not_found");
    if (doc.pending) return fenceOf(doc);
    const forks = (
      await ctx.db
        .query("workspaceConfigs")
        .withIndex("by_accountId_and_name", (q) =>
          q.eq("accountId", args.accountId),
        )
        .collect()
    ).filter((row) => row.forkedFrom?.includes(args.workspaceId));
    if (forks.length > 0)
      throw new ClientError(
        `Forks of this workspace still read its files: ${forks.map(forkName).join(", ")}. Purge them first`,
        "conflict",
      );

    return await purgeWorkspace(ctx, doc, PURGE_FIRST_RETRY_MS);
  },
});

/** The purge of `fence` has deleted every disk, so the row goes. */
export const finishPurge = internalMutation({
  args: workspaceAttempt,
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const doc = await attempted(ctx, args);
    if (doc?.pending === "purging") await ctx.db.delete(doc._id);

    return null;
  },
});

/**
 * Whether a pass may still delete: its workspace is gone, or nothing came after the delete that
 * gave `fence`. `disks` are those it put in the trash: a restore needs them all, so a repeat never
 * lowers the count. Told only then, as a conversation that closes may purge its folder before.
 */
export const claimDelete = internalMutation({
  args: {
    ...ownWorkspace,
    fence: v.optional(v.number()),
    disks: v.number(),
  },
  returns: v.boolean(),
  handler: async (ctx, args): Promise<boolean> => {
    const doc = await ctx.db.get(args.workspaceId);
    if (!doc) return true;
    if (args.fence === undefined || fenceOf(doc) !== args.fence) return false;
    if (args.disks > (doc.trashedDisks ?? 0))
      await ctx.db.patch(doc._id, { trashedDisks: args.disks });

    return true;
  },
});

/**
 * Reserves a workspace in the trash for a restore. Its disks come back with this fence and every
 * token issued up to `before` ends, then `publish` makes it live.
 */
export const beginRestore = internalMutation({
  args: ownWorkspace,
  returns: v.object({
    fence: v.number(),
    before: v.number(),
    disks: v.optional(v.number()),
  }),
  handler: async (
    ctx,
    args,
  ): Promise<{ fence: number; before: number; disks?: number }> => {
    const doc = await ownRow(ctx, args);
    if (doc?.pending === "purging")
      throw new ClientError(
        "The workspace was purged: it cannot be restored",
        "conflict",
      );
    if (!doc?.deletedAt || doc.pending)
      throw new ClientError("Workspace is not in the trash", "not_found");
    await assertNameFree(ctx, doc);
    const fence = raisedFence(doc);
    await ctx.db.patch(doc._id, { fence: fence });
    await ctx.scheduler.runAfter(
      ATTEMPT_MS,
      internal.workspace.configs.giveUp,
      { ...args, fence: fence },
    );

    return {
      fence: fence,
      before: await endedTokensUpTo(ctx, args, doc.deletedAt),
      // An own bucket still holds the files of a disk that is gone.
      ...(managedStorage(doc.config) ? { disks: doc.trashedDisks ?? 0 } : {}),
    };
  },
});

/** Makes a restored workspace, or a fork, live: its disks are right now. */
export const publish = internalMutation({
  args: workspaceAttempt,
  returns: workspaceConfigDoc,
  handler: async (ctx, args): Promise<Doc<"workspaceConfigs">> => {
    const doc = await attempted(ctx, args);
    if (!doc?.deletedAt || doc.pending === "purging")
      throw new ClientError(
        "The workspace was deleted again meanwhile",
        "conflict",
      );
    if (doc.stageId || !doc.pending) await assertNameFree(ctx, doc);
    const live = {
      ...doc,
      deletedAt: undefined,
      trashedDisks: undefined,
      pending: undefined,
      // No canvas node shows it, so the next canvas save would delete a `dashboard` one again.
      ...(doc.managedBy === "dashboard" ? { managedBy: "api" as const } : {}),
      updatedAt: Date.now(),
    };
    await ctx.db.replace(doc._id, live);

    return live;
  },
});

/**
 * Ends a restore or a fork that failed, or whose call died: back to the trash with the disks it had
 * brought back, or away with the fork's own. Does nothing once the workspace is live.
 */
export const giveUp = internalMutation({
  args: workspaceAttempt,
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const doc = await attempted(ctx, args);
    if (!doc?.deletedAt || doc.pending === "purging") return null;
    if (doc.pending) await purgeWorkspace(ctx, doc, 0);
    else await schedulePasses(ctx, doc, {}, 0);

    return null;
  },
});

// `fence` pins the delete it was scheduled for, so a restore and a second delete keep the row.
export const expireTrashed = internalMutation({
  args: { workspaceId: v.id("workspaceConfigs"), fence: v.number() },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const doc = await ctx.db.get(args.workspaceId);
    if (doc && inTrash(doc) && fenceOf(doc) === args.fence)
      await ctx.db.delete(args.workspaceId);

    return null;
  },
});

// Here because only Convex can decrypt the env vars an own bucket's keys reference. R2 keys
// become temporary ones for `prefix`. A mutation: a cached query would hand back expired keys.
export const bucketCredentials = internalMutation({
  args: {
    accountId: v.string(),
    workspaceId: v.string(),
    prefix: v.string(),
  },
  returns: v.union(
    v.object({
      accessKeyId: v.string(),
      secretAccessKey: v.string(),
      sessionToken: v.optional(v.string()),
      expiration: v.optional(v.string()),
    }),
    v.object({ serviceAccountKey: v.string() }),
    v.object({ accountKey: v.string() }),
    v.object({
      tenantId: v.string(),
      clientId: v.string(),
      clientSecret: v.string(),
    }),
  ),
  handler: async (ctx, args): Promise<WorkspaceBucketKeys> => {
    const workspace = await ownedWorkspace(
      ctx,
      args.accountId,
      args.workspaceId,
    );
    if (!workspace) throw new Error("Workspace not found");
    const storage = normalizeWorkspaceConfig(workspace.config).storage;
    const auth = workspaceStorageOwnAuth(storage);
    const references = workspaceStorageSecretRefs(auth);
    if (!auth || !storage.bucket || references.length === 0)
      throw new Error("Workspace storage has no keys of its own");
    const base = normalizeWorkspacePrefix(storage.prefix);
    if (!args.prefix.startsWith(base))
      throw new Error("Credential prefix is outside the workspace prefix");
    // Normalization keeps each key one `${NAME}` ref.
    const names = references.map((reference): string => {
      const name = ACCOUNT_ENV_REF_PATTERN.exec(reference)?.[1];
      if (!name) throw new Error("Workspace key is not an env reference");

      return name;
    });
    const { projectId, stageId } = workspace;
    const values =
      projectId && stageId
        ? await loadEnvironmentVariableValues(ctx, projectId, stageId, [
            ...new Set(names),
          ])
        : await loadValuesForAccount(ctx, workspace.accountId, [
            ...new Set(names),
          ]);
    const [first, second] = names.map((name): string => {
      const value = values[name];
      if (!value)
        throw new ClientError(
          `Workspace storage credential \${${name}} has no value; set it with ${projectId && stageId ? "broods env set" : "PUT /v1/env"}`,
        );

      return value;
    });
    switch (auth.type) {
      case "r2":
        if (!storage.endpoint)
          throw new Error("Workspace storage is not an R2 bucket");

        return await createR2Credentials({
          endpoint: storage.endpoint,
          bucket: storage.bucket,
          prefix: args.prefix,
          accessKeyId: first!,
          secretAccessKey: second!,
        });
      case "keys":
        return { accessKeyId: first!, secretAccessKey: second! };
      case "gcs":
        return { serviceAccountKey: first! };
      case "azure":
        return "accountKey" in auth
          ? { accountKey: first! }
          : {
              tenantId: auth.tenantId,
              clientId: auth.clientId,
              clientSecret: first!,
            };
      default:
        throw new Error("Workspace storage has no keys of its own");
    }
  },
});

/**
 * Tells the disks a workspace has when a save counts, where its new config says otherwise. Every
 * use of a disk says so too, so a file server that does not answer now is told then.
 */
export async function applyChangedSaves(
  ctx: MutationCtx,
  doc: Doc<"workspaceConfigs">,
  next: WorkspaceConfig,
): Promise<void> {
  const before = doc.config as Partial<WorkspaceConfig> | undefined;
  if (next.storage.bucket || before?.storage?.saves === next.storage.saves)
    return;
  await ctx.scheduler.runAfter(
    0,
    internal.aws.workspaceFiles.applySaves,
    ownerOf(doc),
  );
}

/**
 * The one way out of every workspace that may come back: to the trash, its mount tokens ended and
 * its disks deleted by passes, the first after `firstPassMs`. No run is admitted from here on.
 */
export async function trashWorkspace(
  ctx: MutationCtx,
  doc: Doc<"workspaceConfigs">,
  firstPassMs: number,
): Promise<number> {
  const now = Date.now();
  await markMountTokensRevoked(ctx, ownerOf(doc), now);

  return await schedulePasses(
    ctx,
    doc,
    { deletedAt: now, updatedAt: now },
    firstPassMs,
  );
}

function forkName(doc: Doc<"workspaceConfigs">): string {
  if (doc.deletedAt === undefined) return doc.name;

  return `${doc.name} (${inTrash(doc) ? "in the trash" : doc.pending === "creating" ? "being made" : "being purged"})`;
}

async function purgeWorkspace(
  ctx: MutationCtx,
  doc: Doc<"workspaceConfigs">,
  firstPassMs: number,
): Promise<number> {
  const now = Date.now();
  await markMountTokensRevoked(ctx, ownerOf(doc), now);

  return await schedulePasses(
    ctx,
    doc,
    { deletedAt: doc.deletedAt ?? now, pending: "purging", updatedAt: now },
    firstPassMs,
  );
}

// The fence rises in the mutation that changes the state, and the passes carry it. So does the end
// of the days in the trash: a restore that began outlives it, and one that failed starts them anew.
async function schedulePasses(
  ctx: MutationCtx,
  doc: Doc<"workspaceConfigs">,
  change: Partial<
    Pick<Doc<"workspaceConfigs">, "deletedAt" | "pending" | "updatedAt">
  >,
  firstPassMs: number,
): Promise<number> {
  const fence = raisedFence(doc);
  await ctx.db.patch(doc._id, { ...change, fence: fence });
  await ctx.scheduler.runAfter(
    firstPassMs,
    internal.aws.workspaceFiles.purgeDeleted,
    {
      ...ownerOf(doc),
      fence: fence,
      ...(change.pending ? { purge: true } : {}),
    },
  );
  if (!change.pending)
    await ctx.scheduler.runAfter(
      WORKSPACE_TRASH_MS,
      internal.workspace.configs.expireTrashed,
      { workspaceId: doc._id, fence: fence },
    );

  return fence;
}

async function assertNameFree(
  ctx: Pick<QueryCtx, "db">,
  workspace: Pick<
    Doc<"workspaceConfigs">,
    "accountId" | "stageId" | "name" | "deletedAt" | "pending"
  >,
): Promise<void> {
  const { name } = workspace;
  if (!(await liveNamed(ctx, workspace, name))) return;
  throw new ClientError(
    workspace.deletedAt === undefined || workspace.pending
      ? `A workspace named ${name} exists in this stage; pick another name`
      : `A workspace named ${name} exists: rename it, then restore this one`,
    "conflict",
  );
}

/** The row while nothing came after the call that gave it this fence. */
async function attempted(
  ctx: Pick<QueryCtx, "db">,
  attempt: {
    accountId: Id<"accounts">;
    workspaceId: Id<"workspaceConfigs">;
    fence: number;
  },
): Promise<Doc<"workspaceConfigs"> | null> {
  const doc = await ownRow(ctx, attempt);

  return doc && fenceOf(doc) === attempt.fence ? doc : null;
}

function fenceOf(doc: Doc<"workspaceConfigs">): number {
  return doc.fence ?? 0;
}

/** Whether a user can still restore it. */
function inTrash(doc: Doc<"workspaceConfigs">): boolean {
  return doc.deletedAt !== undefined && doc.pending === undefined;
}

function ownerOf(doc: Doc<"workspaceConfigs">): {
  accountId: Id<"accounts">;
  workspaceId: Id<"workspaceConfigs">;
} {
  return { accountId: doc.accountId, workspaceId: doc._id };
}

async function ownRow(
  ctx: Pick<QueryCtx, "db">,
  key: { accountId: Id<"accounts">; workspaceId: Id<"workspaceConfigs"> },
): Promise<Doc<"workspaceConfigs"> | null> {
  const doc = await ctx.db.get(key.workspaceId);

  return doc?.accountId === key.accountId ? doc : null;
}

/**
 * The fence of the next delete, purge or restore. The time, so a row that lost its own (going back
 * takes it off, a database backup holds an older one) still gets one no disk has seen.
 */
function raisedFence(doc: Doc<"workspaceConfigs">): number {
  return Math.max(fenceOf(doc) + 1, Date.now());
}

// Live workspaces, or with `deleted` the ones a user can restore.
function listed(
  q: FilterBuilder<NamedTableInfo<DataModel, "workspaceConfigs">>,
  deleted: boolean | undefined,
): Expression<boolean> {
  return deleted
    ? q.and(
        q.neq(q.field("deletedAt"), undefined),
        q.eq(q.field("pending"), undefined),
      )
    : q.eq(q.field("deletedAt"), undefined);
}

// A live workspace of that name in the stage, or among the account's own that no stage has.
async function liveNamed(
  ctx: Pick<QueryCtx, "db">,
  scope: Pick<Doc<"workspaceConfigs">, "accountId" | "stageId">,
  name: string,
): Promise<Doc<"workspaceConfigs"> | null> {
  return await ctx.db
    .query("workspaceConfigs")
    .withIndex("by_accountId_and_name", (q) =>
      q.eq("accountId", scope.accountId).eq("name", name),
    )
    .filter((q) =>
      q.and(
        q.eq(q.field("stageId"), scope.stageId),
        q.eq(q.field("deletedAt"), undefined),
      ),
    )
    .first();
}

// A row that breaks the storage rule reads as not managed, so nothing makes it a managed disk.
function managedStorage(config: unknown): boolean {
  try {
    return !normalizeWorkspaceConfig(config).storage.bucket;
  } catch {
    return false;
  }
}

// The id is a string, so an unknown or malformed one reads as not owned instead of throwing.
async function ownedWorkspace(
  ctx: QueryCtx,
  accountId: string,
  workspaceId: string,
): Promise<Doc<"workspaceConfigs"> | null> {
  const id = ctx.db.normalizeId("workspaceConfigs", workspaceId);
  const doc = id ? await ctx.db.get(id) : null;

  return doc?.accountId === accountId ? doc : null;
}
