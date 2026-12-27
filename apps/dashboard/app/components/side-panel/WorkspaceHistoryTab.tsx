"use client";

import { relativeTime } from "@/app/(main)/[projectId]/sandbox/components/sandboxFormat";
import { ConfirmDialog } from "@/app/components/ConfirmDialog";
import { DeleteConfirmDialog } from "@/app/components/DeleteConfirmDialog";
import { EmptyState } from "@/app/components/EmptyState";
import { IconTooltip } from "@/app/components/IconTooltip";
import { StatusWord } from "@/app/components/StatusDot";
import {
  FileTypeIcon,
  RowAction,
  RUNTIME_FILES_POLL_MS,
  rowActionsClassName,
  treeRowClassName,
} from "@/app/components/side-panel/WorkspaceFilesTab";
import { Button } from "@/app/components/ui/button";
import { InlineEdit } from "@/app/components/ui/inline-edit";
import { useOrgRole } from "@/app/hooks/useOrgRole";
import { toErrorMessage } from "@/app/lib/errors";
import { cn } from "@/app/lib/utils";
import { useNow } from "@/app/hooks/useNow";
import { api } from "@broods/convex/_generated/api";
import type { Id } from "@broods/convex/_generated/dataModel";
import {
  CHECKPOINTS_UNAVAILABLE,
  defaultCheckpointName,
  type WorkspaceChange,
  type WorkspaceChanges,
  type WorkspaceCheckpoint,
  type WorkspaceCheckpoints,
} from "@broods/convex/model/workspaceCheckpoints";
import { useAction } from "convex/react";
import {
  Bookmark,
  BookmarkPlus,
  ChevronDown,
  ChevronRight,
  GitBranch,
  RefreshCw,
  RotateCcw,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";

const CHANGE_MARK: Record<
  WorkspaceChange["change"],
  { letter: string; tone: string }
> = {
  added: { letter: "A", tone: "text-success" },
  changed: { letter: "M", tone: "text-warning" },
  removed: { letter: "D", tone: "text-destructive" },
  renamed: { letter: "R", tone: "text-muted-foreground" },
};

/** The History tab of a workspace: its checkpoints, what changed since each, restore and delete. */
export function WorkspaceHistoryTab({
  projectId,
  workspaceId,
  ownBucket,
  onOpenFile,
}: {
  projectId: Id<"projects"> | undefined;
  workspaceId: string;
  /** Its files are plain objects in that bucket, which keeps no checkpoints. */
  ownBucket: boolean;
  onOpenFile: (path: string) => void;
}): React.JSX.Element {
  if (ownBucket) return <EmptyState title={CHECKPOINTS_UNAVAILABLE} />;

  return (
    <CheckpointHistory
      projectId={projectId}
      workspaceId={workspaceId}
      onOpenFile={onOpenFile}
    />
  );
}

function CheckpointHistory({
  projectId,
  workspaceId,
  onOpenFile,
}: {
  projectId: Id<"projects"> | undefined;
  workspaceId: string;
  onOpenFile: (path: string) => void;
}): React.JSX.Element {
  const { canWrite } = useOrgRole();
  const listCheckpoints = useAction(api.workspace.filesPublic.checkpoints);
  const listChanges = useAction(api.workspace.filesPublic.checkpointChanges);
  const createCheckpoint = useAction(
    api.workspace.filesPublic.createCheckpoint,
  );
  const deleteCheckpoint = useAction(
    api.workspace.filesPublic.deleteCheckpoint,
  );
  const restoreCheckpoint = useAction(
    api.workspace.filesPublic.restoreCheckpoint,
  );
  const forkCheckpoint = useAction(api.workspace.filesPublic.forkCheckpoint);

  const [listing, setListing] = useState<WorkspaceCheckpoints>();
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [changes, setChanges] = useState<Record<string, WorkspaceChanges>>({});
  const [newName, setNewName] = useState<string | null>(null);
  const [pendingRestore, setPendingRestore] = useState<string | null>(null);
  const [isRestoring, setIsRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [pendingFork, setPendingFork] = useState<string | null>(null);
  const [isForking, setIsForking] = useState(false);
  const [forkError, setForkError] = useState<string | null>(null);
  const [forkedAs, setForkedAs] = useState<string | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  const loadChanges = useCallback(
    async (name: string): Promise<void> => {
      if (!projectId) return;
      try {
        const next = await listChanges({
          projectId: projectId,
          workspaceId: workspaceId,
          name: name,
        });
        setChanges((prev) => ({ ...prev, [name]: next }));
      } catch (err) {
        setError(toErrorMessage(err));
      }
    },
    [listChanges, projectId, workspaceId],
  );

  const refresh = useCallback(async (): Promise<void> => {
    if (!projectId) return;
    try {
      setListing(
        await listCheckpoints({
          projectId: projectId,
          workspaceId: workspaceId,
        }),
      );
      setUnavailable(null);
    } catch (err) {
      setUnavailable(toErrorMessage(err));
    }
  }, [listCheckpoints, projectId, workspaceId]);

  // oxlint-disable-next-line broods/no-unreasoned-state-sync -- loads the list from the file server via Convex
  useEffect(() => {
    void Promise.resolve().then(refresh);
  }, [refresh]);

  // oxlint-disable-next-line broods/no-unreasoned-state-sync -- a poll timer and focus listeners
  useEffect(() => {
    if (unavailable) return;
    const refreshWhenVisible = (): void => {
      if (document.visibilityState !== "visible") return;
      void refresh();
      if (open) void loadChanges(open);
    };
    const interval = window.setInterval(
      refreshWhenVisible,
      RUNTIME_FILES_POLL_MS,
    );
    window.addEventListener("focus", refreshWhenVisible);
    document.addEventListener("visibilitychange", refreshWhenVisible);

    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", refreshWhenVisible);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, [loadChanges, open, refresh, unavailable]);

  const toggle = (name: string): void => {
    const next = open === name ? null : name;
    setOpen(next);
    if (next) void loadChanges(next);
  };

  const handleCreate = (name: string): void => {
    setNewName(null);
    if (!projectId) return;
    const optimistic: WorkspaceCheckpoint = {
      name: name,
      createdAt: new Date().toISOString(),
    };
    setListing((prev) =>
      prev && !prev.checkpoints.some((entry) => entry.name === name)
        ? { ...prev, checkpoints: [optimistic, ...prev.checkpoints] }
        : prev,
    );
    void createCheckpoint({
      projectId: projectId,
      workspaceId: workspaceId,
      name: name,
    })
      .catch((err) => setError(toErrorMessage(err)))
      .finally(() => void refresh());
  };

  const handleRefresh = (): void => {
    setIsRefreshing(true);
    void Promise.all([refresh(), open ? loadChanges(open) : undefined]).finally(
      () => setIsRefreshing(false),
    );
  };

  const handleRestore = async (name: string): Promise<void> => {
    if (!projectId) return;
    setIsRestoring(true);
    setRestoreError(null);
    try {
      await restoreCheckpoint({
        projectId: projectId,
        workspaceId: workspaceId,
        name: name,
      });
      setPendingRestore(null);
      setChanges({});
      await Promise.all([refresh(), open ? loadChanges(open) : undefined]);
    } catch (err) {
      setRestoreError(toErrorMessage(err));
    } finally {
      setIsRestoring(false);
    }
  };

  const handleFork = async (name: string): Promise<void> => {
    if (!projectId) return;
    setIsForking(true);
    setForkError(null);
    try {
      const fork = await forkCheckpoint({
        projectId: projectId,
        workspaceId: workspaceId,
        name: name,
      });
      setPendingFork(null);
      setForkedAs(fork.name);
    } catch (err) {
      setForkError(toErrorMessage(err));
    } finally {
      setIsForking(false);
    }
  };

  const startRestore = (name: string): void => {
    setPendingRestore(name);
    if (!changes[name]) void loadChanges(name);
  };

  return (
    <div className="relative flex flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 items-center justify-end gap-0.5 px-3 py-2">
        {listing && !unavailable && (
          <span className="mr-auto text-xs text-muted-foreground">
            <StatusWord tone="ok">
              Live · {listing.writers}{" "}
              {listing.writers === 1 ? "writer" : "writers"}
            </StatusWord>
          </span>
        )}
        <IconTooltip label="Refresh checkpoints">
          <Button
            size="icon-xs"
            variant="ghost"
            className="cursor-pointer"
            disabled={isRefreshing}
            onClick={handleRefresh}
          >
            <RefreshCw className="size-3.5" />
          </Button>
        </IconTooltip>
        {canWrite && !unavailable && (
          <IconTooltip label="Create checkpoint">
            <Button
              size="icon-xs"
              variant="ghost"
              className="cursor-pointer"
              disabled={!listing}
              onClick={() =>
                setNewName(defaultCheckpointName("checkpoint", Date.now()))
              }
            >
              <BookmarkPlus className="size-3.5" />
            </Button>
          </IconTooltip>
        )}
      </div>

      {forkedAs && (
        <div className="mx-3 mb-2 rounded-md bg-muted px-3 py-2 text-sm text-muted-foreground">
          Forked as workspace {forkedAs}.
          <button
            className="ml-2 cursor-pointer underline"
            onClick={() => setForkedAs(null)}
          >
            Dismiss
          </button>
        </div>
      )}

      {error && (
        <div className="mx-3 mb-2 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
          <button
            className="ml-2 cursor-pointer underline"
            onClick={() => setError(null)}
          >
            Dismiss
          </button>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto">
        {unavailable ? (
          <EmptyState title={unavailable} />
        ) : !listing ? (
          <div className="flex items-center justify-center py-10">
            <span className="text-sm text-muted-foreground">Loading…</span>
          </div>
        ) : listing.checkpoints.length === 0 && newName === null ? (
          <EmptyState title="No checkpoints yet." />
        ) : (
          <div role="tree" aria-label="Checkpoints" className="min-h-full">
            {newName !== null && (
              <div
                role="treeitem"
                aria-selected
                className={treeRowClassName(true)}
                style={{ "--indent": "4px" }}
              >
                <span className="w-4 shrink-0" />
                <Bookmark className="mr-1.5 size-3.5 shrink-0 text-muted-foreground" />
                <span className="flex min-w-0 flex-1 font-mono">
                  <InlineEdit
                    value={newName}
                    label="Name the checkpoint"
                    commitUnchanged
                    onCommit={handleCreate}
                    onCancel={() => setNewName(null)}
                  />
                </span>
              </div>
            )}
            {listing.checkpoints.map((checkpoint) => (
              <CheckpointRow
                key={checkpoint.name}
                checkpoint={checkpoint}
                isOpen={open === checkpoint.name}
                changes={changes[checkpoint.name]}
                canWrite={canWrite}
                onToggle={toggle}
                onRestore={startRestore}
                onFork={setPendingFork}
                onDelete={setPendingDelete}
                onOpenFile={onOpenFile}
              />
            ))}
          </div>
        )}
      </div>

      {pendingRestore && (
        <ConfirmDialog
          title={`Restore ${pendingRestore}?`}
          description={restoreDescription(
            pendingRestore,
            changes[pendingRestore],
          )}
          verb="Restore"
          pending={isRestoring}
          error={restoreError}
          onConfirm={() => void handleRestore(pendingRestore)}
          onClose={() => {
            setPendingRestore(null);
            setRestoreError(null);
          }}
        />
      )}

      {pendingFork && (
        <ConfirmDialog
          title={`Fork ${pendingFork}?`}
          description={`A new workspace with this one's config, its files as ${pendingFork} holds them. The two change apart from then on.`}
          verb="Fork"
          variant="default"
          pending={isForking}
          error={forkError}
          onConfirm={() => void handleFork(pendingFork)}
          onClose={() => {
            setPendingFork(null);
            setForkError(null);
          }}
        />
      )}

      {pendingDelete && (
        <DeleteConfirmDialog
          open
          onOpenChange={(next) => {
            if (!next) setPendingDelete(null);
          }}
          resourceName={pendingDelete}
          resourceType="checkpoint"
          critical={false}
          isDeleting={isDeleting}
          onConfirm={async () => {
            if (!projectId) return;
            setIsDeleting(true);
            try {
              await deleteCheckpoint({
                projectId: projectId,
                workspaceId: workspaceId,
                name: pendingDelete,
              });
              setListing((prev) =>
                prev
                  ? {
                      ...prev,
                      checkpoints: prev.checkpoints.filter(
                        (entry) => entry.name !== pendingDelete,
                      ),
                    }
                  : prev,
              );
              if (open === pendingDelete) setOpen(null);
              setPendingDelete(null);
            } finally {
              setIsDeleting(false);
            }
          }}
        />
      )}
    </div>
  );
}

function CheckpointRow({
  checkpoint,
  isOpen,
  changes,
  canWrite,
  onToggle,
  onRestore,
  onFork,
  onDelete,
  onOpenFile,
}: {
  checkpoint: WorkspaceCheckpoint;
  isOpen: boolean;
  changes: WorkspaceChanges | undefined;
  canWrite: boolean;
  onToggle: (name: string) => void;
  onRestore: (name: string) => void;
  onFork: (name: string) => void;
  onDelete: (name: string) => void;
  onOpenFile: (path: string) => void;
}): React.JSX.Element {
  const { name } = checkpoint;
  const now = useNow();
  const files = changes?.changes.filter(isShownChange);

  return (
    <>
      <div
        role="treeitem"
        tabIndex={0}
        aria-label={name}
        aria-level={1}
        aria-expanded={isOpen}
        aria-selected={isOpen}
        aria-keyshortcuts={canWrite ? "Delete" : undefined}
        className={treeRowClassName(isOpen)}
        style={{ "--indent": "4px" }}
        title={name}
        onClick={() => onToggle(name)}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onToggle(name);
          } else if (
            canWrite &&
            (e.key === "Delete" || e.key === "Backspace")
          ) {
            e.preventDefault();
            onDelete(name);
          }
        }}
      >
        <span className="flex w-4 shrink-0 items-center justify-center">
          {isOpen ? (
            <ChevronDown className="size-3 text-muted-foreground" />
          ) : (
            <ChevronRight className="size-3 text-muted-foreground" />
          )}
        </span>
        <Bookmark className="mr-1.5 size-3.5 shrink-0 text-muted-foreground" />
        <span className="flex-1 truncate font-mono">{name}</span>
        <span
          className="mr-1 shrink-0 text-xs text-muted-foreground"
          title={checkpoint.createdAt}
        >
          {relativeTime(Date.parse(checkpoint.createdAt), now)}
        </span>
        {canWrite && (
          <span className={rowActionsClassName(isOpen)}>
            <RowAction
              label={`Restore ${name}`}
              focusable={isOpen}
              onClick={() => onRestore(name)}
            >
              <RotateCcw className="size-3.5" />
            </RowAction>
            <RowAction
              label={`Fork ${name}`}
              focusable={isOpen}
              onClick={() => onFork(name)}
            >
              <GitBranch className="size-3.5" />
            </RowAction>
            <RowAction
              label={`Delete ${name}`}
              tone="destructive"
              focusable={isOpen}
              onClick={() => onDelete(name)}
            >
              <Trash2 className="size-3.5" />
            </RowAction>
          </span>
        )}
      </div>

      {isOpen &&
        (!files ? (
          <ChangeNote>Loading…</ChangeNote>
        ) : files.length === 0 ? (
          <ChangeNote>No changes since {name}.</ChangeNote>
        ) : (
          files.map((entry) => (
            <ChangeRow
              key={entry.path}
              change={entry}
              onOpenFile={onOpenFile}
            />
          ))
        ))}
      {isOpen && changes?.truncated && (
        <ChangeNote>
          Only the first {files?.length} changes are listed.
        </ChangeNote>
      )}
    </>
  );
}

function ChangeNote({
  children,
}: {
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <div className="flex h-5.5 items-center pl-14 text-sm text-muted-foreground">
      {children}
    </div>
  );
}

// A renamed folder is one entry for all it holds; any other folder's files have their own.
function isShownChange(entry: WorkspaceChange): boolean {
  return entry.kind !== "dir" || entry.change === "renamed";
}

// A removed path is not in live, and a folder, pipe or socket has no preview: nothing to open.
function ChangeRow({
  change,
  onOpenFile,
}: {
  change: WorkspaceChange;
  onOpenFile: (path: string) => void;
}): React.JSX.Element {
  const removed = change.change === "removed";
  const opens =
    !removed && (change.kind === "file" || change.kind === "symlink");
  const mark = CHANGE_MARK[change.change];
  const label =
    change.from === undefined ? change.path : `${change.from} → ${change.path}`;

  return (
    <div
      role="treeitem"
      tabIndex={opens ? 0 : -1}
      aria-level={2}
      aria-selected={false}
      aria-disabled={!opens || undefined}
      className={cn(treeRowClassName(false), !opens && "cursor-default")}
      style={{ "--indent": "20px" }}
      title={
        removed
          ? `${change.path} is not in live. Restore brings it back.`
          : label
      }
      onClick={opens ? () => onOpenFile(change.path) : undefined}
      onKeyDown={(e) => {
        if (!opens || (e.key !== "Enter" && e.key !== " ")) return;
        e.preventDefault();
        onOpenFile(change.path);
      }}
    >
      <span className="w-4 shrink-0" />
      <FileTypeIcon name={change.path.split("/").at(-1) ?? change.path} />
      <span
        className={cn(
          "flex-1 truncate font-mono",
          removed && "text-muted-foreground",
        )}
      >
        {label}
      </span>
      <span
        className={cn(
          "w-3 shrink-0 text-center font-mono text-xs font-medium",
          mark.tone,
        )}
      >
        {mark.letter}
      </span>
    </div>
  );
}

function restoreDescription(
  name: string,
  diff: WorkspaceChanges | undefined,
): string {
  const saved = "Live is saved as a checkpoint first";
  if (!diff) return `${saved}, then the changes since ${name} are undone.`;
  const files = diff.changes.filter(isShownChange);
  if (files.length === 0) return `${saved}. Nothing changed since ${name}.`;
  const count = (change: WorkspaceChange["change"]): number =>
    files.filter((entry) => entry.change === change).length;

  return `${saved}, then ${files.length} changes since ${name} are undone: ${count("added")} added, ${count("changed")} modified, ${count("removed")} deleted, ${count("renamed")} renamed.`;
}
