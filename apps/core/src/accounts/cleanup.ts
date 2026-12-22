import {
  destroyByeolWorkspace,
  revokeByeolWorkspaces,
} from "@broods/convex/model/byeol";
import { ClientError } from "@broods/convex/model/clientError";
import type { ReservedSandbox } from "../harness/sandbox/types.ts";
import { runtime } from "../shared/convex/runtime.ts";
import type { AccountRecord } from "../shared/domain/accounts.ts";
import type { WorkspaceConfigRecord } from "../shared/domain/workspace-config.ts";
import { optionalEnv, requireEnv } from "../shared/env.ts";
import { attachmentStorePrefix } from "../shared/media-ticket.ts";
import { deleteLegacyFiles } from "../shared/legacy-import.ts";
import { deleteS3Prefix } from "../shared/s3.ts";
import { releaseReservedSandboxes } from "../shared/sandbox-cleanup.ts";
import { skillsBucketName } from "../shared/skills.ts";
import { toErrorMessage } from "../shared/errors.ts";
import { logWarn } from "../shared/log.ts";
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

interface SandboxReservationPage {
  page: ReservedSandbox[];
  cursor: string | null;
  isDone: boolean;
}

export async function deleteAccountAttachments(
  accountId: string,
): Promise<number> {
  const bucket = optionalEnv("FILESYSTEM_BUCKET_NAME");
  if (!bucket) return 0;

  return deleteS3Prefix(bucket, attachmentStorePrefix(accountId));
}

export async function deleteAccountBundles(accountId: string): Promise<number> {
  const bucket = requireEnv("TOOL_BUNDLES_BUCKET_NAME");
  const encodedAccountId = encodeURIComponent(accountId);
  const [hooks, mcp] = await Promise.all([
    deleteS3Prefix(bucket, `account-hooks/${encodedAccountId}/`),
    deleteS3Prefix(bucket, `account-mcp/${encodedAccountId}/`),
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

// Best effort, after the disable: a mount token sits in a sandbox for up to 24 h; this ends it
// and its live mount now. Never throws, so a Byeol outage cannot stop the account's delete.
export async function revokeAccountWorkspaceTokens(
  accountId: string,
  before: number,
): Promise<void> {
  for (let attempt = 1; attempt <= REVOKE_ATTEMPTS; attempt++) {
    try {
      const workspaces = await getStorage().workspaceConfigs.list(accountId);
      if (workspaces.length === 0) return;
      await revokeByeolWorkspaces(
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
  return deleteS3Prefix(skillsBucketName(), `${accountId}/`);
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

async function deleteWorkspaceFilesystems(
  accountId: string,
  workspaces: WorkspaceConfigRecord[],
): Promise<number> {
  // Byeol forgets an own bucket's disk; its files stay the customer's, as on a workspace delete.
  let deleted = 0;
  for (const workspace of workspaces)
    deleted += await destroyByeolWorkspace(
      workspaceNamespace(accountId, workspace.workspaceId),
    );
  // Those in the trash too: their disks are in Byeol's already, their old objects are not.
  if (optionalEnv("LEGACY_WORKSPACE_BUCKET"))
    for (const workspace of [
      ...workspaces,
      ...(await getStorage().workspaceConfigs.list(accountId, true)),
    ])
      if (!workspace.config.storage?.bucket)
        deleted += await deleteLegacyFiles(
          workspaceNamespace(accountId, workspace.workspaceId),
        );

  return deleted;
}
