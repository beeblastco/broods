"use client";

import { DataTableCell, DataTableSub } from "@/app/components/DataTable";
import { RunCount, RunStrip, type RunHour } from "@/app/components/RunStrip";
import { StageDot } from "@/app/components/StageDot";
import { Button } from "@/app/components/ui/button";
import { InlineEdit } from "@/app/components/ui/inline-edit";
import { useRouteIntent } from "@/app/hooks/useRouteIntent";
import { toErrorMessage } from "@/app/lib/errors";
import { cn } from "@/app/lib/utils";
import type { Doc } from "@broods/convex/_generated/dataModel";
import { Folder, Trash2 } from "lucide-react";
import { useRef, useState } from "react";

// How long a click on the name waits for a second one before it opens the project.
const DOUBLE_CLICK_MS = 250;

type RowStage = Pick<Doc<"stages">, "_id" | "name" | "kind">;

// One project in the projects list: the row opens the project, a stage button opens that stage.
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
  const { handlers, navigate, warm } = useRouteIntent();
  const openTimer = useRef<number | undefined>(undefined);
  const [renaming, setRenaming] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The open button is a layer under the row's controls, not around them: buttons must not nest.
  return (
    <tr className="group render-lazy relative border-b border-border/40 transition-colors hover:bg-accent/20">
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
                type="button"
                aria-label={`Rename ${name}`}
                tabIndex={renaming ? -1 : 0}
                className={cn(
                  "relative cursor-pointer truncate rounded-sm font-medium outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring",
                  renaming && "pointer-events-none opacity-0",
                )}
                onPointerDown={() => warm(href)}
                onClick={(event) => {
                  window.clearTimeout(openTimer.current);
                  if (event.detail === 1) {
                    openTimer.current = window.setTimeout(
                      () => navigate(href),
                      DOUBLE_CLICK_MS,
                    );
                  } else setRenaming(true);
                }}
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
}
