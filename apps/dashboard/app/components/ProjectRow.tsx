"use client";

import {
  DataTableCell,
  DataTableSub,
  RowContextMenu,
} from "@/app/components/DataTable";
import { RunCount, RunStrip, type RunHour } from "@/app/components/RunStrip";
import { StageDot } from "@/app/components/StageDot";
import { Button } from "@/app/components/ui/button";
import {
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
} from "@/app/components/ui/context-menu";
import { InlineEdit } from "@/app/components/ui/inline-edit";
import { useRouteIntent } from "@/app/hooks/useRouteIntent";
import { toErrorMessage } from "@/app/lib/errors";
import { cn } from "@/app/lib/utils";
import type { Doc } from "@broods/convex/_generated/dataModel";
import { Folder, FolderOpen, Pencil, Trash2 } from "lucide-react";
import { useRef, useState } from "react";

type RowStage = Pick<Doc<"stages">, "_id" | "name" | "kind">;

// One project in the projects list: the row opens the project, the name renames it, a stage
// button opens that stage.
export function ProjectRow({
  name,
  description,
  href,
  stages,
  runs,
  runsSince,
  updated,
  canWrite,
  onRename,
  onDelete,
}: {
  name: string;
  description?: string;
  href: string;
  stages: readonly RowStage[];
  /** Undefined until the counts have loaded. */
  runs: readonly RunHour[] | undefined;
  runsSince: number;
  updated: string;
  canWrite: boolean;
  /** Must update optimistically: the field closes before the save lands. */
  onRename: (name: string) => Promise<unknown>;
  /** Opens the caller's confirmation; the row never deletes on its own. */
  onDelete?: () => void;
}): React.JSX.Element {
  const { handlers, navigate } = useRouteIntent();
  const [renaming, setRenaming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const renameButtonRef = useRef<HTMLButtonElement>(null);

  // The open button is a layer under the row's controls, not around them: buttons must not nest.
  const row = (
    <tr className="group render-lazy relative transition-colors hover:bg-accent/20 data-popup-open:bg-accent/20 [&>td]:border-b [&>td]:border-border/40">
      <DataTableCell>
        <button
          type="button"
          aria-label={`Open ${name}`}
          className="absolute inset-0 cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          {...handlers(href)}
        />
        <div className="flex min-h-6 items-center gap-2 font-medium">
          <Folder className="size-4 shrink-0 text-muted-foreground" />
          {/* The name keeps its place under the field, so a rename never resizes the column. */}
          <span className="relative flex min-w-0 flex-1">
            {canWrite ? (
              <button
                ref={renameButtonRef}
                type="button"
                aria-label={`Rename ${name}`}
                tabIndex={renaming ? -1 : 0}
                aria-hidden={renaming || undefined}
                className={cn(
                  "relative cursor-text truncate rounded-sm font-medium outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring",
                  renaming && "pointer-events-none opacity-0",
                )}
                onClick={() => setRenaming(true)}
              >
                {name}
              </button>
            ) : (
              <span className="truncate">{name}</span>
            )}
            {renaming && (
              <InlineEdit
                value={name}
                label={`Rename ${name}`}
                returnFocusEl={renameButtonRef}
                className="absolute inset-0"
                onCommit={(next) => {
                  setRenaming(false);
                  setError(null);
                  void onRename(next).catch((err: unknown) =>
                    setError(toErrorMessage(err)),
                  );
                }}
                onCancel={() => setRenaming(false)}
              />
            )}
          </span>
        </div>
        {error ? (
          <p role="alert" className="pl-6 text-sm text-destructive">
            {error}
          </p>
        ) : (
          description && (
            <DataTableSub className="max-w-md pl-6">{description}</DataTableSub>
          )
        )}
      </DataTableCell>
      <DataTableCell>
        <span className="relative inline-flex flex-wrap gap-1.5">
          {stages.map((stage) => (
            <Button
              key={stage._id}
              variant="outline"
              size="xs"
              aria-label={`${stage.name} stage of ${name}`}
              className="cursor-pointer"
              {...handlers(`${href}?stage=${stage._id}`)}
            >
              <StageDot kind={stage.kind} />
              {stage.name}
            </Button>
          ))}
        </span>
      </DataTableCell>
      <DataTableCell muted className="tabular-nums">
        {runs && (
          <span className="flex items-center gap-2">
            <RunStrip
              hours={runs}
              since={runsSince}
              className="pointer-events-none w-24"
            />
            <RunCount hours={runs} />
          </span>
        )}
      </DataTableCell>
      <DataTableCell muted align="right" className="tabular-nums">
        {updated}
      </DataTableCell>
      <DataTableCell align="right">
        {canWrite && onDelete && (
          <span className="relative inline-flex opacity-0 group-hover:opacity-100 has-focus-visible:opacity-100 pointer-coarse:opacity-100">
            <Button
              variant="ghost"
              size="icon-xs"
              tone="muted-destructive"
              aria-label={`Delete ${name}`}
              className="cursor-pointer"
              onClick={onDelete}
            >
              <Trash2 />
            </Button>
          </span>
        )}
      </DataTableCell>
    </tr>
  );

  return (
    <RowContextMenu
      row={row}
      menu={
        <>
          <ContextMenuGroup>
            <ContextMenuItem
              className="cursor-pointer"
              onClick={() => navigate(href)}
            >
              <FolderOpen />
              Open
            </ContextMenuItem>
            {canWrite && (
              <ContextMenuItem
                className="cursor-pointer"
                onClick={() => setRenaming(true)}
              >
                <Pencil />
                Rename
              </ContextMenuItem>
            )}
          </ContextMenuGroup>
          {stages.length > 0 && (
            <>
              <ContextMenuSeparator />
              <ContextMenuGroup>
                <ContextMenuLabel variant="muted">Stages</ContextMenuLabel>
                {stages.map((stage) => (
                  <ContextMenuItem
                    key={stage._id}
                    className="cursor-pointer"
                    onClick={() => navigate(`${href}?stage=${stage._id}`)}
                  >
                    <StageDot kind={stage.kind} />
                    {stage.name}
                  </ContextMenuItem>
                ))}
              </ContextMenuGroup>
            </>
          )}
          {canWrite && onDelete && (
            <>
              <ContextMenuSeparator />
              <ContextMenuGroup>
                <ContextMenuItem
                  variant="destructive"
                  className="cursor-pointer"
                  onClick={onDelete}
                >
                  <Trash2 />
                  Delete
                </ContextMenuItem>
              </ContextMenuGroup>
            </>
          )}
        </>
      }
    />
  );
}
