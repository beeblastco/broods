"use client";

import {
  DataTable,
  DataTableBody,
  DataTableCell,
  DataTableCopyItem,
  DataTableHead,
  DataTableHeader,
  DataTableRow,
} from "@/app/components/DataTable";
import { EmptyState, PageLink } from "@/app/components/EmptyState";
import { SearchInput } from "@/app/components/SearchInput";
import { StatusWord } from "@/app/components/StatusDot";
import { Toolbar } from "@/app/components/Toolbar";
import {
  ContextMenuGroup,
  ContextMenuItem,
} from "@/app/components/ui/context-menu";
import { useListState } from "@/app/hooks/useListState";
import { useNow } from "@/app/hooks/useNow";
import type { SortKey } from "@/app/lib/tableState";
import { snapshotStage } from "@/app/lib/sandboxSnapshots";
import { parseAsId } from "@/app/lib/urlState";
import type { Doc, Id } from "@broods/convex/_generated/dataModel";
import { PanelRight } from "lucide-react";
import { useQueryState } from "nuqs";
import { SandboxSnapshotSheet } from "./SandboxSnapshotSheet";
import { formatProvider, relativeTime, SNAPSHOT_TONE } from "./sandboxFormat";

const QUERY_FIELDS = ["provider", "status", "stage"] as const;

const SNAPSHOT_ID = parseAsId<"sandboxSnapshots">();

type Snapshot = Doc<"sandboxSnapshots"> & { stageName?: string };
type Field = (typeof QUERY_FIELDS)[number];
type Column =
  | "name"
  | "status"
  | "stage"
  | "provider"
  | "baseImage"
  | "pulled"
  | "created"
  | "lastUsed";

const SORT_KEY: Record<Column, (snapshot: Snapshot) => SortKey> = {
  name: (snapshot) => snapshot.name,
  status: (snapshot) => snapshot.status,
  stage: (snapshot) => snapshotStage(snapshot),
  provider: (snapshot) => formatProvider(snapshot.provider),
  baseImage: (snapshot) => snapshot.baseImage,
  pulled: (snapshot) => snapshot.pulledCount,
  created: (snapshot) => snapshot.createdAt,
  lastUsed: (snapshot) => snapshot.lastUsedAt ?? null,
};

interface Props {
  projectId: Id<"projects">;
  snapshots: Snapshot[];
}

export function SandboxSnapshotsTable({
  projectId,
  snapshots,
}: Props): React.JSX.Element {
  const now = useNow();
  const [selectedId, setSelectedId] = useQueryState("sel", SNAPSHOT_ID);
  const selected =
    snapshots.find((snapshot) => snapshot._id === selectedId) ?? null;
  const list = useListState({
    rows: snapshots,
    fields: QUERY_FIELDS,
    initialSort: { column: "created", dir: "desc" },
    sortKey: SORT_KEY,
    matches: matchesField,
    text: searchText,
    remember: `snapshots:${projectId}`,
  });

  if (snapshots.length === 0) {
    return (
      <EmptyState
        title="No snapshots yet."
        detail={
          <>
            Capture one from a running{" "}
            <PageLink href={`/${projectId}/sandbox`}>
              instance&apos;s detail panel
            </PageLink>
            , or publish a curated image.
          </>
        }
      />
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Toolbar>
        <SearchInput
          value={list.query}
          onChange={list.setQuery}
          fields={QUERY_FIELDS}
          placeholder="Search snapshots"
        />
      </Toolbar>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="fade-block min-h-0 flex-1 overflow-auto">
          <DataTable>
            <DataTableHeader>
              <tr>
                <DataTableHead sort={list.sortFor("name")}>Name</DataTableHead>
                <DataTableHead sort={list.sortFor("status")}>
                  Status
                </DataTableHead>
                <DataTableHead sort={list.sortFor("stage")}>
                  Stage
                </DataTableHead>
                <DataTableHead sort={list.sortFor("provider")}>
                  Provider
                </DataTableHead>
                <DataTableHead sort={list.sortFor("baseImage")}>
                  Base image
                </DataTableHead>
                <DataTableHead align="right" sort={list.sortFor("pulled")}>
                  Pulled
                </DataTableHead>
                <DataTableHead sort={list.sortFor("created")}>
                  Created
                </DataTableHead>
                <DataTableHead sort={list.sortFor("lastUsed")}>
                  Last used
                </DataTableHead>
              </tr>
            </DataTableHeader>
            <DataTableBody>
              {list.shown.map((snapshot) => (
                <DataTableRow
                  key={snapshot._id}
                  selected={selectedId === snapshot._id}
                  onClick={() => void setSelectedId(snapshot._id)}
                  menu={
                    <ContextMenuGroup>
                      <ContextMenuItem
                        className="cursor-pointer"
                        onClick={() => void setSelectedId(snapshot._id)}
                      >
                        <PanelRight />
                        Open details
                      </ContextMenuItem>
                      <DataTableCopyItem
                        value={snapshot.name}
                        label="Copy name"
                      />
                      <DataTableCopyItem
                        value={snapshot.externalImageId}
                        label="Copy image ID"
                      />
                    </ContextMenuGroup>
                  }
                >
                  <DataTableCell className="max-w-64 truncate font-medium">
                    {snapshot.name}
                  </DataTableCell>
                  <DataTableCell>
                    <StatusWord tone={SNAPSHOT_TONE[snapshot.status]}>
                      {snapshot.status.replace("_", " ")}
                    </StatusWord>
                  </DataTableCell>
                  <DataTableCell muted>{snapshotStage(snapshot)}</DataTableCell>
                  <DataTableCell muted>
                    {formatProvider(snapshot.provider)}
                  </DataTableCell>
                  <DataTableCell muted>{snapshot.baseImage}</DataTableCell>
                  <DataTableCell align="right" muted>
                    {snapshot.pulledCount}
                  </DataTableCell>
                  <DataTableCell muted>
                    {relativeTime(snapshot.createdAt, now)}
                  </DataTableCell>
                  <DataTableCell muted>
                    {relativeTime(snapshot.lastUsedAt, now)}
                  </DataTableCell>
                </DataTableRow>
              ))}
            </DataTableBody>
          </DataTable>
          {list.shown.length === 0 && (
            <EmptyState title="No snapshots match the current filters." />
          )}
        </div>
      </div>

      {selected && (
        <SandboxSnapshotSheet
          snapshot={selected}
          now={now}
          onClose={() => void setSelectedId(null)}
        />
      )}
    </div>
  );
}

function matchesField(
  snapshot: Snapshot,
  field: Field,
  value: string,
): boolean {
  if (field === "provider") {
    return formatProvider(snapshot.provider).toLowerCase().startsWith(value);
  }

  return field === "stage"
    ? snapshotStage(snapshot).toLowerCase().startsWith(value)
    : snapshot.status.startsWith(value);
}

function searchText(snapshot: Snapshot): string {
  return `${snapshot.name} ${snapshot.externalImageId} ${snapshot.baseImage}`;
}
