import {
  destroyFileSystemWorkspace,
  revokeFileSystemWorkspaces,
} from "@broods/convex/model/fileSystem";
import { ClientError } from "@broods/convex/model/clientError";
import { runtime } from "../shared/convex/runtime.ts";
import type { AccountRecord } from "../shared/domain/accounts.ts";
import type { WorkspaceConfigRecord } from "../shared/domain/workspace-config.ts";
import { optionalEnv } from "../shared/env.ts";
import { toErrorMessage } from "../shared/errors.ts";
import { logWarn } from "../shared/log.ts";
import { attachmentStorePrefix } from "../shared/media-ticket.ts";
import { deleteLegacyFiles } from "../shared/legacy-import.ts";
import { deleteS3Prefix } from "../shared/s3.ts";
import {
  accountReservationKeys,
  releaseReservedSandboxes,
} from "../shared/sandbox-cleanup.ts";
import { getStorage } from "../shared/storage.ts";
import { workspaceNamespace } from "../shared/workspaces.ts";

const ACCOUNT_RUNTIME_DELETE_MAX_BATCHES = 100;
const REVOKE_ATTEMPTS = 3;
const REVOKE_RETRY_MS = 500;

export interface AccountCleanupSummary {
  conversationsDeleted: number;
  processedEventsDeleted: number;
  asyncAgentResultDeleted: number;
  asyncToolResultDeleted: number;
  sandboxReservationDeleted: number;
  filesystemObjectsDeleted: number;
  reservedSandboxesReleased: number;
}

export async function deleteAccountAttachments(
  accountId: string,
): Promise<number> {
  return deletePlatformPrefix(
    "FILESYSTEM_BUCKET_NAME",
    attachmentStorePrefix(accountId),
  );
}

export async function deleteAccountBundles(accountId: string): Promise<number> {
  const bucket = "TOOL_BUNDLES_BUCKET_NAME";
  const encodedAccountId = encodeURIComponent(accountId);
  const [hooks, mcp] = await Promise.all([
    deletePlatformPrefix(bucket, `account-hooks/${encodedAccountId}/`),
    deletePlatformPrefix(bucket, `account-mcp/${encodedAccountId}/`),
  ]);

  return hooks + mcp;
}

export async function deleteAccountRuntimeData(
  account: AccountRecord,
): Promise<AccountCleanupSummary> {
  const workspaces = await getStorage().workspaceConfigs.list(
    account.accountId,
  );
  // Stored keys, read before the cascade: keys derived from configs miss isolated and harness ones.
  const reservedSandboxesReleased = await releaseReservedSandboxes(
    account.accountId,
    await accountReservationKeys(account.accountId),
  );
  const runtimeDeleted = await deleteConvexRuntimeRows(account.accountId);
  // Last before the rows: it also takes a disk made by a call that was still running.
  const filesystemObjectsDeleted = await deleteWorkspaceFilesystems(
    account.accountId,
    workspaces,
  );
  await Promise.all([
    getStorage().sandboxConfigs.removeAllForAccount(account.accountId),
    getStorage().workspaceConfigs.removeAllForAccount(account.accountId),
  ]);

  return {
    ...runtimeDeleted,
    filesystemObjectsDeleted: filesystemObjectsDeleted,
    reservedSandboxesReleased: reservedSandboxesReleased,
  };
}

// Best effort, after the disable: a mount token sits in a sandbox for up to 24 h; this ends it
// and its live mount now. Never throws, so a file server outage cannot stop the account's delete.
export async function revokeAccountWorkspaceTokens(
  accountId: string,
  before: number,
): Promise<void> {
  for (let attempt = 1; attempt <= REVOKE_ATTEMPTS; attempt++) {
    try {
      const workspaces = await getStorage().workspaceConfigs.list(accountId);
      if (workspaces.length === 0) return;
      await revokeFileSystemWorkspaces(
        workspaces.map((workspace): string =>
          workspaceNamespace(accountId, workspace.workspaceId),
        ),
        before,
      );

      return;
    } catch (error) {
      logWarn("Workspace token revoke failed", {
        accountId: accountId,
        attempt: attempt,
        error: toErrorMessage(error),
      });
      if (attempt < REVOKE_ATTEMPTS)
        await new Promise((resolve): void => {
          setTimeout(resolve, REVOKE_RETRY_MS * attempt);
        });
    }
  }
}

export async function deleteAccountSkills(accountId: string): Promise<number> {
  return deletePlatformPrefix("SKILLS_BUCKET_NAME", `${accountId}/`);
}

async function deleteConvexRuntimeRows(
  accountId: string,
): Promise<
  Omit<
    AccountCleanupSummary,
    "filesystemObjectsDeleted" | "reservedSandboxesReleased"
  >
> {
  const totals = {
    conversationsDeleted: 0,
    processedEventsDeleted: 0,
    asyncAgentResultDeleted: 0,
    asyncToolResultDeleted: 0,
    sandboxReservationDeleted: 0,
  };
  for (
    let batchNumber = 0;
    batchNumber < ACCOUNT_RUNTIME_DELETE_MAX_BATCHES;
    batchNumber += 1
  ) {
    const batch = await runtime.mutate("deleteAccountRuntimeData", {
      accountId: accountId,
    });
    totals.conversationsDeleted += batch.conversationsDeleted;
    totals.processedEventsDeleted += batch.processedEventsDeleted;
    totals.asyncAgentResultDeleted += batch.asyncAgentResultDeleted;
    totals.asyncToolResultDeleted += batch.asyncToolResultDeleted;
    totals.sandboxReservationDeleted += batch.sandboxReservationDeleted;
    if (batch.totalDeleted === 0) return totals;
  }

  throw new ClientError(
    `Account runtime cleanup exceeded ${ACCOUNT_RUNTIME_DELETE_MAX_BATCHES} Convex batches; retry deletion to continue`,
    "conflict",
  );
}

// A local stack has no buckets, and nothing was ever stored in one that is not set.
async function deletePlatformPrefix(
  bucketEnv: string,
  prefix: string,
): Promise<number> {
  const bucket = optionalEnv(bucketEnv);
  if (!bucket) {
    logWarn("Account files skipped: bucket is not set", {
      bucket: bucketEnv,
      prefix: prefix,
    });

    return 0;
  }

  return deleteS3Prefix(bucket, prefix);
}

async function deleteWorkspaceFilesystems(
  accountId: string,
  workspaces: WorkspaceConfigRecord[],
): Promise<number> {
  let deleted = 0;
  // Every old object before any disk, or a disk that a late call makes would import them. Those of
  // the trash too: their disks are in the file server's already, their old objects are not. One
  // that moved to its own bucket can have older files left behind, so it is cleared as well.
  for (const workspace of [
    ...workspaces,
    ...(await getStorage().workspaceConfigs.list(accountId, true)),
  ])
    deleted += await deleteLegacyFiles(
      workspaceNamespace(accountId, workspace.workspaceId),
    );
  // The file server forgets an own bucket's disk; its files stay the customer's, as on a workspace
  // delete.
  for (const workspace of workspaces)
    deleted += await destroyFileSystemWorkspace(
      workspaceNamespace(accountId, workspace.workspaceId),
    );

  return deleted;
}
