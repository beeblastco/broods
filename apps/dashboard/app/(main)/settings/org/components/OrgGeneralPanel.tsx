"use client";

import { PLAN_CONFIGS } from "@/app/lib/pricing";
import { AutoSaveField } from "@/app/components/AutoSaveField";
import { Section } from "@/app/components/Section";
import {
  CopyValue,
  SettingRow,
  SettingRows,
} from "@/app/components/SettingRow";
import { Badge } from "@/app/components/ui/badge";
import { useOrgRole } from "@/app/hooks/useOrgRole";
import { useSession } from "@/app/lib/session";
import { api } from "@broods/convex/_generated/api";
import type { Doc } from "@broods/convex/_generated/dataModel";
import { useMutation } from "convex/react";

interface Props {
  org: Doc<"orgs">;
}

export function OrgGeneralPanel({ org }: Props): React.JSX.Element {
  const { canWrite } = useOrgRole();
  // A self-hosted install has no plans.
  const { selfHosted } = useSession();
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
    <Section title="General">
      <SettingRows>
        <AutoSaveField
          id="org-name"
          label="Name"
          value={org.name}
          readOnly={!canWrite}
          validate={(next) => (next ? null : "Name is required.")}
          onSave={(next) => updateOrg({ orgId: org._id, name: next })}
        />
        <SettingRow label="Slug">
          <CopyValue value={org.slug} label="slug" />
        </SettingRow>
        {!selfHosted && (
          <SettingRow label="Plan">
            <Badge variant="secondary">{PLAN_CONFIGS[org.plan].label}</Badge>
          </SettingRow>
        )}
      </SettingRows>
    </Section>
  );
}
