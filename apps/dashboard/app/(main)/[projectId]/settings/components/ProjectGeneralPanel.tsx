"use client";

import { AutoSaveField } from "@/app/components/AutoSaveField";
import { Section } from "@/app/components/Section";
import {
  CopyValue,
  SettingRow,
  SettingRows,
} from "@/app/components/SettingRow";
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
      <Section title="General">
        <p className="text-sm text-muted-foreground">Loading…</p>
      </Section>
    );
  }

  return (
    <Section title="General">
      <SettingRows>
        <AutoSaveField
          id="project-name"
          label="Name"
          value={project.name}
          readOnly={!canWrite}
          validate={(next) => (next ? null : "Name is required.")}
          // Without a description, the server keeps one someone else saved meanwhile.
          onSave={(next) => update({ projectId: projectId, name: next })}
        />
        <SettingRow label="Slug">
          <CopyValue value={project.slug} label="slug" />
        </SettingRow>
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
      </SettingRows>
    </Section>
  );
}
