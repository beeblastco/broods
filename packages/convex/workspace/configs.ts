// Like sandboxConfigs.ts, but a workspace config holds no secrets, so it is stored in plaintext.

import { v, type Infer } from "convex/values";
import { paginationOptsValidator, type PaginationResult } from "convex/server";
import { internal } from "../_generated/api";
import { internalMutation, internalQuery } from "../_generated/server";
import type { Doc, Id } from "../_generated/dataModel";
import { loadValuesForAccount } from "../account/envVars";
import { ACCOUNT_ENV_REF_PATTERN } from "../model/envRefs";
import { loadEnvironmentVariableValues } from "../model/environmentValues";
import { createR2Credentials } from "../model/r2Credentials";
import {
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
import { assertWorkspaceCap } from "../model/planLimits";
import { scheduleWorkspaceSearch } from "./search";
import { scheduleWorkspaceSources } from "./sources";
import { SNAPSHOT_RETENTION_DAYS } from "./usage";

const workspaceConfigDoc = v.object({
  ...workspaceConfigsFields,
  _id: v.id("workspaceConfigs"),
  _creationTime: v.number(),
});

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

    return (doc.deletedAt !== undefined) === (args.deleted ?? false)
      ? doc
      : null;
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
      .filter((q) =>
        args.deleted
          ? q.neq(q.field("deletedAt"), undefined)
          : q.eq(q.field("deletedAt"), undefined),
      )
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
      .filter((q) =>
        args.deleted
          ? q.neq(q.field("deletedAt"), undefined)
          : q.eq(q.field("deletedAt"), undefined),
      )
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

export const create = internalMutation({
  args: {
    accountId: v.id("accounts"),
    name: v.string(),
    description: v.optional(v.string()),
    config: v.any(),
  },
  returns: v.id("workspaceConfigs"),
  handler: async (ctx, args): Promise<Id<"workspaceConfigs">> => {
    const account = await ctx.db.get(args.accountId);
    if (!account) {
      throw new Error(`Account not found: ${args.accountId}`);
    }
    await assertWorkspaceCap(ctx, args.accountId);

    const now = Date.now();
    const id = await ctx.db.insert("workspaceConfigs", {
      accountId: args.accountId,
      name: args.name,
      description: args.description,
      config: args.config,
      ...workspaceEnvRefFields(args.config),
      createdAt: now,
      updatedAt: now,
    });
    await scheduleWorkspaceSearch(ctx, args.accountId, id, args.config);
    await scheduleWorkspaceSources(ctx, args.accountId, id, args.config);

    return id;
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
    const normalized = ctx.db.normalizeId("workspaceConfigs", workspaceId);
    if (!normalized) {
      throw new ClientError(
        "Workspace config does not belong to the supplied accountId",
      );
    }
    const doc = await ctx.db.get(normalized);
    if (!doc || doc.accountId !== accountId || doc.deletedAt !== undefined) {
      throw new ClientError(
        "Workspace config does not belong to the supplied accountId",
      );
    }

    await ctx.db.patch(normalized, {
      ...(patch.name !== undefined && { name: patch.name }),
      ...(patch.description !== undefined && {
        description: patch.description,
      }),
      ...(patch.config !== undefined && {
        config: patch.config,
        ...workspaceEnvRefFields(patch.config),
      }),
      updatedAt: Date.now(),
    });
    await scheduleWorkspaceSearch(ctx, accountId, normalized, patch.config);
    if (patch.config !== undefined)
      await scheduleWorkspaceSources(ctx, accountId, normalized, patch.config);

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
    const normalized = ctx.db.normalizeId("workspaceConfigs", args.workspaceId);
    if (!normalized) {
      throw new ClientError(
        "Workspace config does not belong to the supplied accountId",
      );
    }
    const doc = await ctx.db.get(normalized);
    if (!doc || doc.accountId !== args.accountId) {
      throw new ClientError(
        "Workspace config does not belong to the supplied accountId",
      );
    }

    await ctx.db.delete(normalized);
    // A year of daily snapshots at most: they go with the workspace.
    const snapshots = await ctx.db
      .query("workspaceStorageSnapshots")
      .withIndex("by_workspaceId_and_at", (q) =>
        q.eq("workspaceId", normalized),
      )
      .take(SNAPSHOT_RETENTION_DAYS + 10);
    for (const row of snapshots) await ctx.db.delete(row._id);

    return null;
  },
});

// Into the trash for as long as Byeol keeps its disks; the row goes for good after that.
export const trash = internalMutation({
  args: { accountId: v.id("accounts"), workspaceId: v.id("workspaceConfigs") },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const doc = await ctx.db.get(args.workspaceId);
    if (!doc || doc.accountId !== args.accountId || doc.deletedAt !== undefined)
      throw new ClientError("Workspace not found", "not_found");
    const now = Date.now();
    await ctx.db.patch(args.workspaceId, { deletedAt: now, updatedAt: now });
    await ctx.scheduler.runAfter(
      WORKSPACE_TRASH_MS,
      internal.workspace.configs.expireTrashed,
      { workspaceId: args.workspaceId, deletedAt: now },
    );

    return null;
  },
});

// Back from the trash, unless a live workspace in its stage took the name meanwhile.
export const untrash = internalMutation({
  args: { accountId: v.id("accounts"), workspaceId: v.id("workspaceConfigs") },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const doc = await ctx.db.get(args.workspaceId);
    if (!doc || doc.accountId !== args.accountId || doc.deletedAt === undefined)
      throw new ClientError("Workspace is not in the trash", "not_found");
    const taken = await ctx.db
      .query("workspaceConfigs")
      .withIndex("by_stageId_and_name", (q) =>
        q.eq("stageId", doc.stageId).eq("name", doc.name),
      )
      .filter((q) => q.eq(q.field("deletedAt"), undefined))
      .first();
    if (taken && taken.accountId === doc.accountId)
      throw new ClientError(
        `A workspace named ${doc.name} exists: rename it, then restore this one`,
        "conflict",
      );
    await assertWorkspaceCap(ctx, args.accountId);
    await ctx.db.patch(args.workspaceId, {
      deletedAt: undefined,
      updatedAt: Date.now(),
    });
    await scheduleWorkspaceSearch(
      ctx,
      args.accountId,
      args.workspaceId,
      normalizeWorkspaceConfig(doc.config),
    );
    await scheduleWorkspaceSources(
      ctx,
      args.accountId,
      args.workspaceId,
      normalizeWorkspaceConfig(doc.config),
    );

    return null;
  },
});

// `deletedAt` pins the delete it was scheduled for, so a restore and a second delete keep it.
export const expireTrashed = internalMutation({
  args: { workspaceId: v.id("workspaceConfigs"), deletedAt: v.number() },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const doc = await ctx.db.get(args.workspaceId);
    if (doc?.deletedAt === args.deletedAt)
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
    const id = ctx.db.normalizeId("workspaceConfigs", args.workspaceId);
    const workspace = id ? await ctx.db.get(id) : null;
    if (!workspace || workspace.accountId !== args.accountId)
      throw new Error("Workspace not found");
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

// A row that breaks the storage rule reads as not managed, so nothing makes it a managed disk.
function managedStorage(config: unknown): boolean {
  try {
    return !normalizeWorkspaceConfig(config).storage.bucket;
  } catch {
    return false;
  }
}
