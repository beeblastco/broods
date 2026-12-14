"use client";

import { PLAN_CONFIGS } from "@/app/lib/pricing";
import { Section } from "@/app/components/Section";
import { Badge } from "@/app/components/ui/badge";
import { Button } from "@/app/components/ui/button";
import { useOrgRole } from "@/app/hooks/useOrgRole";
import { Input } from "@/app/components/ui/input";
import { Label } from "@/app/components/ui/label";
import { api } from "@broods/convex/_generated/api";
import type { Doc } from "@broods/convex/_generated/dataModel";
import { useMutation } from "convex/react";
import { useState } from "react";
import { toErrorMessage } from "@/app/lib/errors";

interface Props {
  org: Doc<"orgs">;
}

export function OrgGeneralPanel({ org }: Props): React.JSX.Element {
  const { canWrite } = useOrgRole();
  const updateOrg = useMutation(api.org.orgs.update).withOptimisticUpdate(
    (localStore, args) => {
      const active = localStore.getQuery(api.dashboardReads.activeOrg, {});
      if (active && active._id === args.orgId && args.name !== undefined) {
        localStore.setQuery(
          api.dashboardReads.activeOrg,
          {},
          { ...active, name: args.name },
        );
      }
    },
  );

  // Null until edited, so a rename from another tab shows here.
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);

  const name = draft ?? org.name;
  const dirty = name.trim() !== org.name && name.trim().length > 0;

  async function handleSave(): Promise<void> {
    if (!dirty) return;
    setSaving(true);
    setSaveError(null);
    setSaveNotice(null);
    try {
      await updateOrg({ orgId: org._id, name: name.trim() });
      setDraft((current) => (current === draft ? null : current));
      setSaveNotice("Saved.");
    } catch (err) {
      setSaveError(toErrorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Section
      title="Organization details"
      description="Rename this organization or review its plan."
    >
      <div className="grid gap-4">
        <div className="grid gap-1">
          <Label htmlFor="org-name" variant="muted">
            Name
          </Label>
          <div className="flex items-center gap-2">
            <Input
              id="org-name"
              value={name}
              onChange={(e) => {
                setDraft(e.target.value);
                setSaveError(null);
                setSaveNotice(null);
              }}
              className="flex-1"
              readOnly={!canWrite}
            />
            {canWrite && (
              <Button
                size="sm"
                className="cursor-pointer"
                disabled={!dirty || saving}
                onClick={handleSave}
              >
                {saving ? "Saving..." : "Save"}
              </Button>
            )}
          </div>
          <p className="text-sm text-muted-foreground">
            Slug: <code className="font-mono">{org.slug}</code>
          </p>
          {saveError && (
            <p role="alert" className="text-sm text-destructive">
              {saveError}
            </p>
          )}
          {saveNotice && (
            <p className="text-sm text-muted-foreground">{saveNotice}</p>
          )}
        </div>

        <div className="grid gap-1">
          <Label variant="muted">Plan</Label>
          <div>
            <Badge variant="secondary">{PLAN_CONFIGS[org.plan].label}</Badge>
          </div>
        </div>
      </div>
    </Section>
  );
}
