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
  ReservedMounts,
  SandboxProvider,
  SandboxReleaseRequest,
  SandboxReservationRecord,
} from "./types.ts";
import {
  isSandboxGoneError,
  requestNamespace,
  WorkspaceUnsavedError,
} from "./utils.ts";

/**
 * Asked once no command can start the sandbox. One that does not run is started when `start` and
 * else answers nothing, as does one that is being deleted.
 */
export type OpenSessions = (
  start: boolean,
) => Promise<SandboxSessions | SessionEnd | undefined>;

/** The end of the mounts of a sandbox that never runs again. */
export const SANDBOX_FAILED: SessionEnd = {
  exitCode: WRITES_LOST_EXIT,
  output:
    "it failed and cannot be started, so what it had not saved is gone with it",
};
// Past it a sandbox that cannot save is deleted, so nobody pays for one that never goes.
const UNSAVED_GIVE_UP_MS = 60 * 60 * 1000;

/**
 * Deletes a sandbox once what its mounts hold is saved. Throws `WorkspaceUnsavedError` and deletes
 * nothing while a retry could still save the writes; lost ones leave an audit event and a notice.
 * With `waits` a running command is not stopped, and one that goes on refuses the delete as a
 * conflict.
 */
export async function deleteSaved(
  request: SandboxReleaseRequest & { reservationKey: string },
  provider: SandboxProvider,
  externalId: string,
  ownerId: string | undefined,
  open: OpenSessions,
  remove: () => Promise<void>,
  waits = false,
): Promise<void> {
  const key = request.reservationKey;
  if (request.discard) return await remove();
  const mounted = hadWorkspace(request);
  await closeSandbox(
    externalId,
    async (): Promise<void> => {
      const opened = open(mounted);
      // One that does not start may still hold writes, one that is gone holds none.
      await opened.catch((error: unknown): void => {
        if (!mounted || isSandboxGoneError(error)) throw error;
      });
      await drain(request, key, provider, externalId, ownerId, async () =>
        endOpened(await opened),
      );
      await remove();
    },
    waits
      ? undefined
      : async (): Promise<void> => {
          await endOpened(await open(false));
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

async function endOpened(
  opened: Awaited<ReturnType<OpenSessions>>,
): Promise<SessionEnd> {
  if (!opened) return { exitCode: 0, output: "" };

  return "shell" in opened ? await endSessions(opened) : opened;
}

function hadWorkspace(mounts: ReservedMounts): boolean {
  return mounts.mountRoot !== undefined || mounts.mountSub !== undefined;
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
    if (!hadWorkspace(request)) {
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
        `Deleted with workspace writes that were not saved, which are lost (${lost ? "they were gone before the release, or lay outside the workspace and are deleted with the sandbox" : canShip ? "they were not saved within an hour" : "the workspace's disk or the sandbox's access to it is gone"}): ${reason}`,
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
