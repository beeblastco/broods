"use client";

import {
  DataTable,
  DataTableBody,
  DataTableHead,
  DataTableHeader,
} from "@/app/components/DataTable";
import { DeleteConfirmDialog } from "@/app/components/DeleteConfirmDialog";
import { EmptyState } from "@/app/components/EmptyState";
import { LazyCreateProjectDialog } from "@/app/components/LazyCreateProjectDialog";
import { ListTitle } from "@/app/components/ListTitle";
import { ProjectRow } from "@/app/components/ProjectRow";
import type { RunHour } from "@/app/components/RunStrip";
import { SearchInput } from "@/app/components/SearchInput";
import { useShortcut } from "@/app/components/ShortcutProvider";
import { Toolbar } from "@/app/components/Toolbar";
import { Button } from "@/app/components/ui/button";
import { useNow } from "@/app/hooks/useNow";
import { useOptionalQuery } from "@/app/hooks/useOptionalQuery";
import { useOrgRole } from "@/app/hooks/useOrgRole";
import { useRunWindow } from "@/app/hooks/useRunWindow";
import { useSignedIn } from "@/app/hooks/useSignedIn";
import { toErrorMessage } from "@/app/lib/errors";
import { formatAge } from "@/app/lib/formatTime";
import { applyProjectRename } from "@/app/lib/projectOptimistic";
import { api } from "@broods/convex/_generated/api";
import type { Doc } from "@broods/convex/_generated/dataModel";
import { useMutation, useQuery } from "convex/react";
import { Plus } from "lucide-react";
import { useState } from "react";

const NO_FIELDS: readonly never[] = [];
const NO_PROJECTS: Doc<"projects">[] = [];
const NO_STAGES: readonly never[] = [];

export default function ProjectsPage(): React.JSX.Element {
  const { canWrite } = useOrgRole();
  const signedIn = useSignedIn();
  const projects = useQuery(
    api.dashboardReads.projects,
    signedIn ? {} : "skip",
  );
  const runsSince = useRunWindow();
  const projectRuns = useOptionalQuery(
    api.logs.fetchProjectRuns,
    signedIn ? { since: runsSince } : "skip",
  );
  const rename = useMutation(api.project.update).withOptimisticUpdate(
    applyProjectRename,
  );
  const [renameError, setRenameError] = useState<string | null>(null);
  const removeProject = useMutation(api.project.remove);
  const [deleting, setDeleting] = useState<Doc<"projects"> | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const shown = (projects ?? NO_PROJECTS).filter((project) =>
    projectText(project).includes(needle),
  );
  const now = useNow();
  const [dialogOpen, setDialogOpen] = useState(false);

  useShortcut("table.create", () => canWrite && setDialogOpen(true));

  if (projects === undefined) {
    return (
      <div className="flex h-full items-center justify-center">
        <p data-loading="" className="text-sm text-muted-foreground">
          Loading projects…
        </p>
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
          value={query}
          onChange={setQuery}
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
      {renameError && (
        <p role="alert" className="px-4 py-2 text-xs text-destructive">
          {renameError}
        </p>
      )}
      {projects.length === 0 ? (
        <EmptyState
          title="No projects yet"
          detail="A project holds your agents, stages, and project keys."
        />
      ) : shown.length === 0 ? (
        <EmptyState title="No projects match your search." />
      ) : (
        <DataTable>
          <DataTableHeader>
            <tr>
              <DataTableHead>Project</DataTableHead>
              <DataTableHead>Stages</DataTableHead>
              <DataTableHead>Runs, 24h</DataTableHead>
              <DataTableHead align="right">Updated</DataTableHead>
              <DataTableHead align="right" />
            </tr>
          </DataTableHeader>
          <DataTableBody>
            {shown.map((project) => (
              <LiveProjectRow
                key={project._id}
                project={project}
                runs={
                  projectRuns?.find((runs) => runs.projectId === project._id)
                    ?.hours
                }
                runsSince={runsSince}
                updated={formatAge(project.updatedAt, now, true)}
                canWrite={canWrite}
                onDelete={() => setDeleting(project)}
                onRename={async (name): Promise<void> => {
                  setRenameError(null);
                  try {
                    await rename({ name: name, projectId: project._id });
                  } catch (error) {
                    setRenameError(toErrorMessage(error));
                  }
                }}
              />
            ))}
          </DataTableBody>
        </DataTable>
      )}

      <LazyCreateProjectDialog open={dialogOpen} onOpenChange={setDialogOpen} />
      {deleting && (
        <DeleteConfirmDialog
          open
          onOpenChange={(open) => !open && setDeleting(null)}
          resourceName={deleting.name}
          resourceType="project"
          critical={true}
          isDeleting={isDeleting}
          onConfirm={async (): Promise<void> => {
            setIsDeleting(true);
            try {
              await removeProject({ projectId: deleting._id });
              setDeleting(null);
            } finally {
              setIsDeleting(false);
            }
          }}
        />
      )}
    </section>
  );
}

// The stage list is the same query the project's own pages read, so opening one finds it loaded.
function LiveProjectRow({
  project,
  runs,
  runsSince,
  updated,
  canWrite,
  onDelete,
  onRename,
}: {
  project: Doc<"projects">;
  runs: readonly RunHour[] | undefined;
  runsSince: number;
  updated: string;
  canWrite: boolean;
  onDelete: () => void;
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
      runs={runs}
      runsSince={runsSince}
      updated={updated}
      canWrite={canWrite}
      onDelete={onDelete}
      onRename={onRename}
    />
  );
}

function projectText(project: Doc<"projects">): string {
  return `${project.name} ${project.description ?? ""}`.toLowerCase();
}
