import { ClientError } from "@broods/convex/model/clientError";
import type { ReservedSandbox } from "../harness/sandbox/types.ts";
import { runtime } from "../shared/convex/runtime.ts";
import type { AccountRecord } from "../shared/domain/accounts.ts";
import { optionalEnv } from "../shared/env.ts";
import { logWarn } from "../shared/log.ts";
import { attachmentStorePrefix } from "../shared/media-ticket.ts";
import { deleteS3Prefix } from "../shared/s3.ts";
import { releaseReservedSandboxes } from "../shared/sandbox-cleanup.ts";
import { getStorage } from "../shared/storage.ts";
import { workspaceNamespace } from "../shared/workspaces.ts";

const ACCOUNT_RUNTIME_DELETE_MAX_BATCHES = 100;

export interface AccountCleanupSummary {
  conversationsDeleted: number;
  processedEventsDeleted: number;
  asyncAgentResultDeleted: number;
  asyncToolResultDeleted: number;
  sandboxReservationDeleted: number;
  filesystemObjectsDeleted: number;
  reservedSandboxesReleased: number;
}

interface SandboxReservationPage {
  page: ReservedSandbox[];
  cursor: string | null;
  isDone: boolean;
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
  const reservationKeys = new Set<string>();
  let cursor: string | null = null;
  do {
    const page: SandboxReservationPage = await runtime.query(
      "listAccountSandboxReservations",
      { accountId: account.accountId, cursor: cursor },
    );
    for (const row of page.page) reservationKeys.add(row.reservationKey);
    cursor = page.isDone ? null : page.cursor;
  } while (cursor !== null);
  const reservedSandboxesReleased = await releaseReservedSandboxes(
    account.accountId,
    [...reservationKeys],
  );
  const [runtimeDeleted, filesystemObjectsDeleted] = await Promise.all([
    deleteConvexRuntimeRows(account.accountId),
    deleteWorkspaceFilesystems(account.accountId, workspaces),
  ]);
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

// Clears only the platform bucket, so files in a customer's own bucket stay. Every workspace is
// cleared there: one that moved to its own bucket or disk can have older files left behind.
async function deleteWorkspaceFilesystems(
  accountId: string,
  workspaces: Array<{ workspaceId: string }>,
): Promise<number> {
  let deleted = 0;
  for (const { workspaceId } of workspaces) {
    deleted += await deletePlatformPrefix(
      "FILESYSTEM_BUCKET_NAME",
      `${workspaceNamespace(accountId, workspaceId)}/`,
    );
  }

  return deleted;
}
