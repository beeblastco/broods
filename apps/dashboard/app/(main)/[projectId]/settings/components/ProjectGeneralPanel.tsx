"use client";

import { AutoSaveField } from "@/app/components/AutoSaveField";
import { Section } from "@/app/components/Section";
import { useOrgRole } from "@/app/hooks/useOrgRole";
import { api } from "@broods/convex/_generated/api";
import type { Id } from "@broods/convex/_generated/dataModel";
import { useMutation, useQuery } from "convex/react";

interface Props {
  projectId: Id<"projects">;
}

export function ProjectGeneralPanel({ projectId }: Props): React.JSX.Element {
  const { canWrite } = useOrgRole();
  const project = useQuery(api.dashboardReads.projectById, {
    projectId: projectId,
  });
  const update = useMutation(api.project.update);

  if (!project) {
    return (
      <Section description="Rename this project or update its description.">
        <p className="text-xs text-muted-foreground">Loading…</p>
      </Section>
    );
  }

  return (
    <Section
      title="Project details"
      description="Rename this project or update its description."
    >
      <div className="grid gap-4">
        <AutoSaveField
          id="project-name"
          label="Name"
          value={project.name}
          readOnly={!canWrite}
          validate={(next) => (next ? null : "Name is required.")}
          // Without a description, the server keeps one someone else saved meanwhile.
          onSave={(next) => update({ projectId: projectId, name: next })}
          hint={
            <>
              Slug: <code className="font-mono">{project.slug}</code>
            </>
          }
        />
        <AutoSaveField
          id="project-description"
          label="Description"
          value={project.description ?? ""}
          readOnly={!canWrite}
          multiline={true}
          placeholder="Optional project description"
          onSave={(next) =>
            update({
              projectId: projectId,
              name: project.name,
              description: next,
            })
          }
        />
      </div>
    </Section>
  );
}
