"use client";

import { Section } from "@/app/components/Section";
import { Button } from "@/app/components/ui/button";
import { useOrgRole } from "@/app/hooks/useOrgRole";
import { Input } from "@/app/components/ui/input";
import { Label } from "@/app/components/ui/label";
import { Textarea } from "@/app/components/ui/textarea";
import { api } from "@broods/convex/_generated/api";
import type { Id } from "@broods/convex/_generated/dataModel";
import { useMutation, useQuery } from "convex/react";
import { useState } from "react";
import { toErrorMessage } from "@/app/lib/errors";

interface Props {
  projectId: Id<"projects">;
}

export function ProjectGeneralPanel({ projectId }: Props): React.JSX.Element {
  const { canWrite } = useOrgRole();
  const project = useQuery(api.dashboardReads.projectById, {
    projectId: projectId,
  });
  const update = useMutation(api.project.update);

  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [syncedProject, setSyncedProject] = useState<typeof project>(undefined);

  // Adjusted during render, not in an effect, to skip a cascading re-render.
  if (project && project !== syncedProject) {
    setSyncedProject(project);
    setName(project.name);
    setDescription(project.description ?? "");
  }

  if (!project) {
    return (
      <Section description="Rename this project or update its description.">
        <p className="text-sm text-muted-foreground">Loading...</p>
      </Section>
    );
  }

  const trimmedName = name.trim();
  const trimmedDesc = description.trim();
  const descriptionChanged = trimmedDesc !== (project.description ?? "");
  const dirty =
    (trimmedName.length > 0 && trimmedName !== project.name) ||
    descriptionChanged;

  async function handleSave(): Promise<void> {
    if (!dirty || !trimmedName) return;
    setSaving(true);
    setSaveError(null);
    try {
      await update({
        projectId: projectId,
        name: trimmedName,
        // Omitted, the server keeps a description someone else saved meanwhile.
        ...(descriptionChanged ? { description: trimmedDesc } : {}),
      });
    } catch (err) {
      setSaveError(toErrorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Section
      title="Project details"
      description="Rename this project or update its description."
    >
      <div className="grid gap-4">
        <div className="grid gap-1">
          <Label htmlFor="project-name" variant="muted" className="text-xs">
            Name
          </Label>
          <Input
            id="project-name"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setSaveError(null);
            }}
          />
          <p className="text-xs text-muted-foreground">
            Slug: <code className="font-mono">{project.slug}</code>
          </p>
        </div>

        <div className="grid gap-1">
          <Label
            htmlFor="project-description"
            variant="muted"
            className="text-xs"
          >
            Description
          </Label>
          <Textarea
            id="project-description"
            value={description}
            onChange={(e) => {
              setDescription(e.target.value);
              setSaveError(null);
            }}
            placeholder="Optional project description"
            className="resize-none"
            rows={3}
          />
        </div>

        <div className="flex items-center justify-between gap-4">
          {saveError && (
            <p role="alert" className="text-xs text-destructive">
              {saveError}
            </p>
          )}
          {canWrite && (
            <Button
              size="sm"
              className="cursor-pointer ml-auto"
              disabled={!dirty || !trimmedName || saving}
              onClick={handleSave}
            >
              {saving ? "Saving..." : "Save changes"}
            </Button>
          )}
        </div>
      </div>
    </Section>
  );
}
