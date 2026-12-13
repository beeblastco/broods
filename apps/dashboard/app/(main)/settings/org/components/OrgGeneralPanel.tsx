"use client";

import { PLAN_CONFIGS } from "@/app/lib/pricing";
import { AutoSaveField } from "@/app/components/AutoSaveField";
import { Section } from "@/app/components/Section";
import { Badge } from "@/app/components/ui/badge";
import { useOrgRole } from "@/app/hooks/useOrgRole";
import { Label } from "@/app/components/ui/label";
import { api } from "@broods/convex/_generated/api";
import type { Doc } from "@broods/convex/_generated/dataModel";
import { useMutation } from "convex/react";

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

  return (
    <Section
      title="Organization details"
      description="Rename this organization or review its plan."
    >
      <div className="grid gap-4">
        <AutoSaveField
          id="org-name"
          label="Name"
          value={org.name}
          readOnly={!canWrite}
          validate={(next) => (next ? null : "Name is required.")}
          onSave={(next) => updateOrg({ orgId: org._id, name: next })}
          hint={
            <>
              Slug: <code className="font-mono">{org.slug}</code>
            </>
          }
        />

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
