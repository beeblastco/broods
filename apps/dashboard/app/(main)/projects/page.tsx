"use client";

import {
  DataTable,
  DataTableBody,
  DataTableHead,
  DataTableHeader,
} from "@/app/components/DataTable";
import { EmptyState } from "@/app/components/EmptyState";
import { LazyCreateProjectDialog } from "@/app/components/LazyCreateProjectDialog";
import { ListTitle } from "@/app/components/ListTitle";
import { ProjectRow } from "@/app/components/ProjectRow";
import { SearchInput } from "@/app/components/SearchInput";
import { useShortcut } from "@/app/components/ShortcutProvider";
import { Toolbar } from "@/app/components/Toolbar";
import { Button } from "@/app/components/ui/button";
import { useListState } from "@/app/hooks/useListState";
import { useNow } from "@/app/hooks/useNow";
import { useOrgRole } from "@/app/hooks/useOrgRole";
import { useSignedIn } from "@/app/hooks/useSignedIn";
import { formatAge } from "@/app/lib/formatTime";
import { applyProjectRename } from "@/app/lib/projectOptimistic";
import type { SortKey } from "@/app/lib/tableState";
import { api } from "@broods/convex/_generated/api";
import type { Doc } from "@broods/convex/_generated/dataModel";
import { useMutation, useQuery } from "convex/react";
import { Plus } from "lucide-react";
import { useState } from "react";

type Column = "project" | "updated";

const NO_FIELDS: readonly never[] = [];
const NO_PROJECTS: Doc<"projects">[] = [];
const NO_STAGES: readonly never[] = [];

const SORT_KEY: Record<Column, (project: Doc<"projects">) => SortKey> = {
  project: (project) => project.name,
  updated: (project) => project.updatedAt,
};

export default function ProjectsPage(): React.JSX.Element {
  const { canWrite } = useOrgRole();
  const signedIn = useSignedIn();
  const projects = useQuery(
    api.dashboardReads.projects,
    signedIn ? {} : "skip",
  ) as Doc<"projects">[] | undefined;
  const rename = useMutation(api.project.update).withOptimisticUpdate(
    applyProjectRename,
  );
  const list = useListState({
    rows: projects ?? NO_PROJECTS,
    fields: NO_FIELDS,
    initialSort: { column: "updated", dir: "desc" },
    sortKey: SORT_KEY,
    text: projectText,
  });
  const now = useNow();
  const [dialogOpen, setDialogOpen] = useState(false);

  useShortcut("table.create", () => canWrite && setDialogOpen(true));

  if (projects === undefined) {
    return (
      <div className="flex h-full items-center justify-center">
        <p className="text-xs text-muted-foreground">Loading projects…</p>
      </div>
    );
  }

  return (
    <section className="flex h-full flex-col overflow-y-auto">
      <ListTitle
        page
        title="Projects"
        description="Every project in this organization."
      />
      <Toolbar>
        <SearchInput
          value={list.query}
          onChange={list.setQuery}
          fields={NO_FIELDS}
          placeholder="Search projects"
        />
        {canWrite && (
          <Button
            size="sm"
            className="cursor-pointer"
            onClick={() => setDialogOpen(true)}
          >
            <Plus />
            New project
          </Button>
        )}
      </Toolbar>
      {projects.length === 0 ? (
        <EmptyState
          title="No projects yet"
          detail="A project holds your agents, stages, and project keys."
        />
      ) : (
        <DataTable>
          <DataTableHeader>
            <tr>
              <DataTableHead sort={list.sortFor("project")}>
                Project
              </DataTableHead>
              <DataTableHead>Open a stage</DataTableHead>
              <DataTableHead
                align="right"
                sort={list.sortFor("updated", ["Oldest first", "Newest first"])}
              >
                Updated
              </DataTableHead>
            </tr>
          </DataTableHeader>
          <DataTableBody>
            {list.shown.map((project) => (
              <LiveProjectRow
                key={project._id}
                project={project}
                updated={formatAge(project.updatedAt, now)}
                canWrite={canWrite}
                onRename={(name) =>
                  rename({ name: name, projectId: project._id })
                }
              />
            ))}
          </DataTableBody>
        </DataTable>
      )}

      <LazyCreateProjectDialog open={dialogOpen} onOpenChange={setDialogOpen} />
    </section>
  );
}

// The stage list is the same query the project's own pages read, so opening one finds it loaded.
function LiveProjectRow({
  project,
  updated,
  canWrite,
  onRename,
}: {
  project: Doc<"projects">;
  updated: string;
  canWrite: boolean;
  onRename: (name: string) => Promise<unknown>;
}): React.JSX.Element {
  const stages = useQuery(api.dashboardReads.stages, {
    projectId: project._id,
  });

  return (
    <ProjectRow
      name={project.name}
      description={project.description}
      href={`/${project._id}`}
      stages={stages ?? NO_STAGES}
      updated={updated}
      canWrite={canWrite}
      onRename={onRename}
    />
  );
}

function projectText(project: Doc<"projects">): string {
  return `${project.name} ${project.description ?? ""}`;
}
