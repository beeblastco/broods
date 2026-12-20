"use client";

import { useWarmPanel } from "@/app/hooks/useWarmPanel";
import { ORG_TABS, pickTab } from "@/app/lib/navigation";
import { cn } from "@/app/lib/utils";
import { api } from "@broods/convex/_generated/api";
import { useQuery } from "convex/react";
import { lazyComponent } from "@/app/components/LazyComponent";
import { useSearchParams } from "next/navigation";
import { OrgGeneralPanel } from "./components/OrgGeneralPanel";
import {
  loadAllowanceUsage,
  loadApiAccessPanel,
  loadBillingPanel,
  loadMembersPanel,
  loadOrgDangerPanel,
  loadOrgPoliciesPanel,
  loadPermissionsPanel,
  loadRolesPanel,
  loadSsoPanel,
  ORG_PANELS,
} from "./panels";

function ColumnLoading(): React.JSX.Element {
  return <p className="text-sm text-muted-foreground">Loading…</p>;
}

function FlushLoading(): React.JSX.Element {
  return <p className="px-6 pt-6 text-sm text-muted-foreground">Loading…</p>;
}

const AllowanceUsage = lazyComponent(loadAllowanceUsage, ColumnLoading);
const BillingPanel = lazyComponent(loadBillingPanel, ColumnLoading);
const MembersPanel = lazyComponent(loadMembersPanel, FlushLoading);
const RolesPanel = lazyComponent(loadRolesPanel, FlushLoading);
const OrgPoliciesPanel = lazyComponent(loadOrgPoliciesPanel, FlushLoading);
const PermissionsPanel = lazyComponent(loadPermissionsPanel, FlushLoading);
const ApiAccessPanel = lazyComponent(loadApiAccessPanel, FlushLoading);
const SsoPanel = lazyComponent(loadSsoPanel, ColumnLoading);
const OrgDangerPanel = lazyComponent(loadOrgDangerPanel, ColumnLoading);

const FLUSH_TABS = new Set<string>([
  "api-access",
  "members",
  "roles",
  "policies",
  "permissions",
]);

export default function OrgSettingsPage(): React.JSX.Element {
  const org = useQuery(api.dashboardReads.activeOrg, {});
  const searchParams = useSearchParams();
  const tab = pickTab(ORG_TABS, searchParams.get("tab"));
  useWarmPanel(ORG_PANELS[tab.id]);

  const renderPanel = (): React.JSX.Element | null => {
    if (!org) return null;
    switch (tab.id) {
      case "general":
        return <OrgGeneralPanel key={org._id} org={org} />;
      case "usage":
        // Keyed so an org switch resets the held month.
        return <AllowanceUsage key={org._id} view={{ scope: "all" }} />;
      case "billing":
        return <BillingPanel key={org._id} basePath="/settings/org" />;
      case "api-access":
        return <ApiAccessPanel org={org} />;
      case "members":
        return <MembersPanel org={org} />;
      case "roles":
        return <RolesPanel />;
      case "policies":
        return <OrgPoliciesPanel />;
      case "permissions":
        return <PermissionsPanel />;
      case "sso":
        return <SsoPanel org={org} />;
      case "danger":
        return <OrgDangerPanel org={org} />;
      default:
        return <OrgGeneralPanel key={org._id} org={org} />;
    }
  };

  const flush = FLUSH_TABS.has(tab.id);

  const body = (): React.JSX.Element | null => {
    if (org === undefined) {
      return (
        <p className="mx-auto w-full max-w-2xl px-6 pt-6 text-sm text-muted-foreground">
          Loading…
        </p>
      );
    }
    if (org === null) {
      return (
        <div className="mx-auto w-full max-w-2xl px-6 pt-6">
          <div className="rounded-lg border border-border bg-card px-4 py-8 text-center">
            <p className="text-sm text-muted-foreground">
              You do not have an organization yet.
            </p>
          </div>
        </div>
      );
    }

    return (
      <div
        className={cn(
          "mx-auto w-full",
          flush ? "flex min-h-0 flex-1 flex-col" : "px-6 pt-6 pb-12",
          !flush &&
            (tab.id === "usage"
              ? "max-w-6xl"
              : tab.id === "sso"
                ? "max-w-4xl"
                : "max-w-2xl"),
        )}
      >
        {renderPanel()}
      </div>
    );
  };

  return (
    <div
      className={cn(
        "flex h-full min-w-0 flex-col",
        flush ? "overflow-hidden" : "overflow-auto",
      )}
    >
      <h1 className="sr-only">{tab.label}</h1>
      {body()}
    </div>
  );
}
