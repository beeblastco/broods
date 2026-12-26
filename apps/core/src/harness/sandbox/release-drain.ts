// What a sandbox's file system mounts still hold ships before the sandbox is deleted, or it is
// kept.

import { recordSandboxAuditEvent } from "../../shared/convex/sandbox-audit-events.ts";
import { runtime } from "../../shared/convex/runtime.ts";
import { toErrorMessage } from "../../shared/errors.ts";
import { logWarn } from "../../shared/log.ts";
import { mountCanShip } from "./file-system-mount.ts";
import {
  closeSandbox,
  endSessions,
  oweNotice,
  WRITES_LOST_EXIT,
  type SandboxSessions,
  type SessionEnd,
} from "./file-system-session.ts";
import { getSandboxReservationRecord } from "./instance-store.ts";
import type {
  SandboxProvider,
  SandboxReleaseRequest,
  SandboxReservationRecord,
} from "./types.ts";
import { requestNamespace, WorkspaceUnsavedError } from "./utils.ts";

// Past it a sandbox that cannot save is deleted, so nobody pays for one that never goes.
const UNSAVED_GIVE_UP_MS = 60 * 60 * 1000;

/**
 * Deletes a sandbox once what its mounts hold is saved. `open`, asked once no command can start it,
 * answers nothing when it does not run. Throws `WorkspaceUnsavedError` and deletes nothing while a
 * retry could still save the writes; lost ones leave an audit event and a notice. With `waits` a
 * running command is not stopped, and one that goes on refuses the delete as a conflict.
 */
export async function deleteSaved(
  request: SandboxReleaseRequest & { reservationKey: string },
  provider: SandboxProvider,
  externalId: string,
  ownerId: string | undefined,
  open: () => Promise<SandboxSessions | undefined>,
  remove: () => Promise<void>,
  waits = false,
): Promise<void> {
  const key = request.reservationKey;
  if (request.discard) return await remove();
  await closeSandbox(
    externalId,
    async (): Promise<void> => {
      const sessions = await open();
      if (sessions)
        await drain(request, key, provider, externalId, ownerId, () =>
          endSessions(sessions),
        );
      await remove();
    },
    waits
      ? undefined
      : async (): Promise<void> => {
          const sessions = await open();
          if (sessions) await endSessions(sessions);
        },
  );
}

/** The machine to release and what is known of its mounts; null when there is none. */
export async function releaseTarget(
  provider: SandboxProvider,
  key: string,
  request: SandboxReleaseRequest,
): Promise<Omit<SandboxReservationRecord, "claimedAt" | "expiresAt"> | null> {
  const reserved = await getSandboxReservationRecord(provider, key);
  const externalId = request.expectedExternalId ?? reserved?.externalId;
  if (!externalId) return null;
  const row = reserved?.externalId === externalId ? reserved : undefined;

  return {
    externalId: externalId,
    mountRoot: request.mountRoot ?? row?.mountRoot,
    mountSub: request.mountSub ?? row?.mountSub,
  };
}

async function drain(
  request: SandboxReleaseRequest,
  key: string,
  provider: SandboxProvider,
  externalId: string,
  ownerId: string | undefined,
  end: () => Promise<SessionEnd>,
): Promise<void> {
  let reason: string;
  let lost = false;
  try {
    const { exitCode, output } = await end();
    if (exitCode === 0) return;
    lost = exitCode === WRITES_LOST_EXIT;
    reason = output;
  } catch (error) {
    reason = toErrorMessage(error);
    if (request.mountRoot === undefined && request.mountSub === undefined) {
      logWarn("deleting a sandbox without a workspace that does not answer", {
        provider: provider,
        externalId: externalId,
        error: reason,
      });

      return;
    }
  }
  const [canShip, since] = await Promise.all([
    request.mountRoot === undefined ||
      mountCanShip(
        requestNamespace(request) ?? key,
        request.mountSub ?? externalId,
      ).catch(() => true),
    request.unsavedSince ?? markSandboxUnsaved(provider, key, externalId),
  ]);
  const kept =
    !lost && canShip && Date.now() - since < UNSAVED_GIVE_UP_MS
      ? new WorkspaceUnsavedError(reason, since)
      : undefined;
  // A refused API call has its caller's own audit event.
  const accountId = request.accountId ?? (kept ? undefined : ownerId);
  if (accountId)
    await recordSandboxAuditEvent({
      accountId: accountId,
      reservationKey: key,
      provider: provider,
      action: "terminate",
      result: "error",
      actor: { source: "service" },
      errorMessage:
        kept?.message ??
        `Deleted with workspace writes that were not saved, which are lost (${lost ? "they were gone before the release, or lay outside the workspace and are deleted with the sandbox" : canShip ? "saving them failed for an hour" : "the workspace's disk or the sandbox's access to it is gone"}): ${reason}`,
    });
  if (kept) throw kept;
  oweNotice(
    requestNamespace(request) ?? key,
    `its sandbox was deleted before everything was saved, and files moved aside are deleted with it: ${reason}`,
  );
}

// Answers when a release first kept this machine for its unsaved writes. The row keeps the time, so
// a restart of core does not start the hour again.
async function markSandboxUnsaved(
  provider: SandboxProvider,
  reservationKey: string,
  externalId: string,
): Promise<number> {
  try {
    return await runtime.mutate("markSandboxUnsaved", {
      provider: provider,
      reservationKey: reservationKey,
      externalId: externalId,
    });
  } catch {
    return Date.now();
  }
}
