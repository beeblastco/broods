// What a sandbox's Byeol mounts still hold ships before the sandbox is deleted, or it is kept.

import { recordSandboxAuditEvent } from "../../shared/convex/sandbox-audit-events.ts";
import { runtime } from "../../shared/convex/runtime.ts";
import { toErrorMessage } from "../../shared/errors.ts";
import { mountCanShip } from "./byeol-mount.ts";
import type { SandboxProvider, SandboxReleaseRequest } from "./types.ts";
import {
  isSandboxGoneError,
  sandboxReservationKey,
  WorkspaceUnsavedError,
} from "./utils.ts";

// Past it a sandbox that cannot save is deleted, so nobody pays for one that never goes.
const UNSAVED_GIVE_UP_MS = 60 * 60 * 1000;

/**
 * Drains a running sandbox before its delete; `drain` answers why the mounts could not ship. Throws
 * `WorkspaceUnsavedError`, which must stop that delete, while a retry could still save the writes.
 */
export async function drainBeforeRelease(
  request: SandboxReleaseRequest,
  provider: SandboxProvider,
  externalId: string,
  ownerId: string | undefined,
  drain: () => Promise<string | undefined>,
): Promise<void> {
  const key = sandboxReservationKey(request);
  if (request.discard || !key) return;
  let reason: string | undefined;
  try {
    reason = await drain();
  } catch (error) {
    if (isSandboxGoneError(error)) throw error;
    reason = toErrorMessage(error);
  }
  if (reason === undefined) return;
  const [canShip, since] = await Promise.all([
    mountCanShip(
      request.namespace ?? key,
      request.mountSub ?? externalId,
    ).catch(() => true),
    request.unsavedSince ?? markSandboxUnsaved(provider, key, externalId),
  ]);
  const kept =
    canShip && Date.now() - since < UNSAVED_GIVE_UP_MS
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
        `Deleted with workspace writes that were not saved, which are lost (${canShip ? "saving them failed for an hour" : "the workspace's disk or the sandbox's access to it is gone"}): ${reason}`,
    });
  if (kept) throw kept;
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
