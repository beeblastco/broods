// Bundles reach S3 through file storage: a "use node" action caps its args at 5 MiB.
// The stored blob is only a courier; whoever stores it deletes it, pass or fail.
// A client-sent storage id is claimed first, so a blob some row owns is never deleted.

import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import type { McpInput } from "./mcp";

const BUNDLE_CONTENT_TYPE = "application/javascript";

type PutBundleAction = typeof internal.aws.bundles.putHookBundle;

export interface StoredMcpBundle {
  bundleStorageKey: string;
  sha256: string;
  workersCompatible?: boolean;
}

/** The bundle a server row holds. One stored before placement existed has no flag: not held. */
export function heldMcpBundle(
  row: Pick<Doc<"mcp">, "sha256" | "bundleStorageKey" | "workersCompatible">,
): StoredMcpBundle | null {
  return row.sha256 &&
    row.bundleStorageKey &&
    row.workersCompatible !== undefined
    ? {
        bundleStorageKey: row.bundleStorageKey,
        sha256: row.sha256,
        workersCompatible: row.workersCompatible,
      }
    : null;
}

export async function putHookBundle(
  ctx: ActionCtx,
  options: { accountId: Id<"accounts">; sha256: string; bundle: string },
): Promise<string> {
  return await putBundle(ctx, internal.aws.bundles.putHookBundle, options);
}

export async function storeMcpBundle(
  ctx: ActionCtx,
  accountId: Id<"accounts">,
  input: Pick<McpInput, "bundle" | "bundleStorageId" | "sha256">,
  existing: Pick<
    Doc<"mcp">,
    "sha256" | "bundleStorageKey" | "workersCompatible"
  > | null,
): Promise<StoredMcpBundle | undefined> {
  if (
    (input.bundle === undefined && input.bundleStorageId === undefined) ||
    input.sha256 === undefined
  ) {
    return undefined;
  }
  if (input.bundleStorageId !== undefined) {
    await ctx.runMutation(internal.account.uploads.claim, {
      storageId: input.bundleStorageId as Id<"_storage">,
    });
  }
  const held = existing && heldMcpBundle(existing);
  if (held?.sha256 === input.sha256) {
    if (input.bundleStorageId !== undefined) {
      await ctx.storage.delete(input.bundleStorageId as Id<"_storage">);
    }

    return held;
  }
  const storageId =
    input.bundleStorageId !== undefined
      ? (input.bundleStorageId as Id<"_storage">)
      : await ctx.storage.store(
          new Blob([input.bundle!], { type: BUNDLE_CONTENT_TYPE }),
        );
  try {
    const stored = await ctx.runAction(internal.aws.bundles.putMcpBundle, {
      accountId: accountId,
      sha256: input.sha256,
      storageId: storageId,
    });

    return {
      bundleStorageKey: stored.key,
      sha256: input.sha256,
      workersCompatible: stored.workersCompatible,
    };
  } finally {
    await ctx.storage.delete(storageId);
  }
}

async function putBundle(
  ctx: ActionCtx,
  action: PutBundleAction,
  options: { accountId: Id<"accounts">; sha256: string; bundle: string },
): Promise<string> {
  const storageId = await ctx.storage.store(
    new Blob([options.bundle], { type: BUNDLE_CONTENT_TYPE }),
  );
  try {
    return await ctx.runAction(action, {
      accountId: options.accountId,
      sha256: options.sha256,
      storageId: storageId,
    });
  } finally {
    await ctx.storage.delete(storageId);
  }
}
