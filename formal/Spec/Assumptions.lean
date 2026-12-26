/-!
What every theorem takes as given about the world outside the runtime. Read this with
`Statements.lean`: a theorem says nothing where one of these fails.

A1. Signatures are unforgeable. Nobody without a key can make a token, ticket or webhook signature
    that verifies. Forging is modelled as impossible, not as unlikely, so no theorem carries a
    probability bound. A real HMAC or AES-GCM failure is outside every theorem.
A2. Convex mutations are serialisable transactions: each runs alone and either commits whole or not
    at all, and a reader sees its own writes.
A3. Operators, Convex and cloud providers are honest. Anyone holding an admin key or pod access is
    outside the attacker model (`DECISIONS.md`, D4).
A4. Core runs as a single replica. The worker queue and machine registry live in its memory.
A5. Tenant code cannot escape its isolate, MicroVM or sandbox provider. Isolation inside those
    boundaries is assumed, not proved.
A6. Time only moves forward, and every timer the model treats as an input eventually can fire.
A7. Workspace cutover: from its start each process has `FILESYSTEM_BUCKET_NAME` set to the bucket with
    the old files, or it is not set and `LEGACY_WORKSPACE_BUCKET` names that bucket. A process that read
    a wrong `FILESYSTEM_BUCKET_NAME` is restarted after the correction.
A8. Workspace cutover: the version before the file system has stopped writing to the old bucket, with every job
    it left in an old sandbox, before the first disk is made.
A9. Workspace cutover: a disk is purged by hand only while no call runs on it, and
    `LEGACY_WORKSPACE_BUCKET` is set in every process that opened it until the disk is made again.
A10. Release of a sandbox with a workspace: it is not a `discard`, its provider is not already
    deleting it, its mount is on record, and its account or owner is known.
A11. The file server keeps its word. A create with an import is answered only after one whole listing; a disk
    still listing serves no file; a second create keeps what is there; a verify answers yes only when
    each copy is as its object; `delete-source` verifies again and takes only what was copied; and
    `file-system session down` answers 0 only when every write is in the file system. It runs the deletes
    and undeletes of one disk one at a time, remembers the highest fence of either for as long as the disk
    is there, in its trash too, and does nothing for a lower one. An undelete ends every token stamped up
    to its `before` for good, a purged disk never comes back, and a branch onto a disk that is there fails.
A12. The file server keeps a disk in its trash at least as long as Convex keeps the workspace's row there:
    its `--trash-days` is 8 or more, and it deletes nothing else by itself. A restore that failed keeps the
    row for 7 more days, and the next one refuses when a disk is gone by then.
-/

namespace Spec

/-- The assumptions theorems rest on, named for reference. Theorems cite them in prose, so nothing checks a citation. -/
inductive Assumption where
  | unforgeable
  | serialisableConvex
  | trustedOperators
  | singleReplica
  | sandboxIsolation
  | monotonicTime
  | oldBucketNamed
  | oldVersionStopped
  | purgeAlone
  | sandboxOnRecord
  | fileSystemContract
  | trashOutlivesRow
  deriving DecidableEq, Repr

end Spec
