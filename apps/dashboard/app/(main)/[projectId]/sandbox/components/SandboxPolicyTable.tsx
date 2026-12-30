"use client";

// Read-only: broods mirrors each config's approval and egress mode onto its instance rows.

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
import type { SortKey } from "@/app/lib/tableState";
import type { Doc } from "@broods/convex/_generated/dataModel";
import { useRouteIntent } from "@/app/hooks/useRouteIntent";
import type { CanvasNode } from "@broods/convex/model/canvasShapes";
import { PanelRight } from "lucide-react";
import { useParams, useSearchParams } from "next/navigation";
import {
  egressBadge,
  formatProvider,
  INSTANCE_TONE,
  permissionModeBadge,
} from "./sandboxFormat";

const QUERY_FIELDS = ["provider", "status"] as const;
const EMPTY_TITLE = {
  security: "No sandbox instances to show security policies for.",
  networking: "No sandbox instances to show network policies for.",
};

type Instance = Doc<"sandboxInstances">;
type Field = (typeof QUERY_FIELDS)[number];
type Column = "name" | "status" | "provider" | "policy";
type Dimension = "security" | "networking";

interface Props {
  instances: Instance[];
  nodes: CanvasNode[];
  dimension: Dimension;
}

const COPY = {
  security: {
    column: "Permission mode",
    note: "Tool-approval policy enforced per sandbox (edit applies, ask prompts, bypass skips checks).",
  },
  networking: {
    column: "Egress",
    note: "Outbound network policy per sandbox (deny-all blocks egress, restricted allowlists, allow-all opens the internet).",
  },
} as const;

const SORT_KEY: Record<
  Dimension,
  Record<Column, (instance: Instance) => SortKey>
> = {
  security: {
    name: (instance) => instance.name,
    status: (instance) => instance.status,
    provider: (instance) => formatProvider(instance.provider),
    policy: (instance) => instance.permissionMode ?? null,
  },
  networking: {
    name: (instance) => instance.name,
    status: (instance) => instance.status,
    provider: (instance) => formatProvider(instance.provider),
    policy: (instance) => instance.egress ?? null,
  },
};

export function SandboxPolicyTable({
  instances,
  nodes,
  dimension,
}: Props): React.JSX.Element {
  const copy = COPY[dimension];
  const { projectId } = useParams<{ projectId: string }>();
  const { navigate } = useRouteIntent();
  const stage = useSearchParams().get("stage");
  const targets = new Map<string, string>();
  for (const node of nodes) {
    if (node.type !== "sandbox" || typeof node.data.resourceId !== "string")
      continue;
    const params = new URLSearchParams({ node: node.id });
    if (stage) params.set("stage", stage);
    targets.set(node.data.resourceId, `/${projectId}?${params}`);
  }
  const note = (
    <>
      {copy.note} Set it on the{" "}
      <PageLink href={`/${projectId}`}>sandbox config</PageLink>.
    </>
  );
  const list = useListState({
    rows: instances,
    fields: QUERY_FIELDS,
    initialSort: { column: "name", dir: "asc" },
    sortKey: SORT_KEY[dimension],
    matches: matchesField,
    text: searchText,
  });

  if (instances.length === 0) {
    return <EmptyState title={EMPTY_TITLE[dimension]} detail={note} />;
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Toolbar>
        <SearchInput
          value={list.query}
          onChange={list.setQuery}
          fields={QUERY_FIELDS}
          placeholder="Search instances"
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
                <DataTableHead sort={list.sortFor("provider")}>
                  Provider
                </DataTableHead>
                <DataTableHead sort={list.sortFor("policy")}>
                  {copy.column}
                </DataTableHead>
              </tr>
            </DataTableHeader>
            <DataTableBody>
              {list.shown.map((instance) => {
                const href =
                  instance.sandboxConfigId &&
                  !(
                    dimension === "networking" &&
                    instance.provider === "machine"
                  )
                    ? targets.get(instance.sandboxConfigId)
                    : undefined;

                return (
                  <DataTableRow
                    key={instance._id}
                    onClick={href ? () => navigate(href) : undefined}
                    menu={
                      <ContextMenuGroup>
                        {href && (
                          <ContextMenuItem
                            className="cursor-pointer"
                            onClick={() => navigate(href)}
                          >
                            <PanelRight />
                            Open sandbox
                          </ContextMenuItem>
                        )}
                        <DataTableCopyItem
                          value={instance.name}
                          label="Copy name"
                        />
                      </ContextMenuGroup>
                    }
                  >
                    <DataTableCell className="max-w-64 truncate font-medium">
                      {instance.name}
                    </DataTableCell>
                    <DataTableCell>
                      <StatusWord tone={INSTANCE_TONE[instance.status]}>
                        {instance.status}
                      </StatusWord>
                    </DataTableCell>
                    <DataTableCell muted>
                      {formatProvider(instance.provider)}
                    </DataTableCell>
                    <DataTableCell>
                      {dimension === "security"
                        ? permissionModeBadge(instance.permissionMode)
                        : egressBadge(instance.egress)}
                    </DataTableCell>
                  </DataTableRow>
                );
              })}
            </DataTableBody>
          </DataTable>
          {list.shown.length === 0 && (
            <EmptyState title="No instances match the current filters." />
          )}
        </div>
      </div>
    </div>
  );
}

function matchesField(
  instance: Instance,
  field: Field,
  value: string,
): boolean {
  return field === "provider"
    ? formatProvider(instance.provider).toLowerCase().startsWith(value)
    : instance.status.startsWith(value);
}

function searchText(instance: Instance): string {
  return `${instance.name} ${instance.externalId}`;
}
