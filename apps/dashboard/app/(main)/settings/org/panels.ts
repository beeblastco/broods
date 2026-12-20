// Org tab chunks, loaded lazily by the page and preloaded by the sidebar on hover.
import { chunk } from "@/app/lib/chunk";
import type { AllowanceUsage } from "@/app/(main)/[projectId]/dashboard/components/AllowanceUsage";
import type { BillingPanel } from "@/app/(main)/[projectId]/dashboard/components/BillingPanel";
import type { ORG_TABS } from "@/app/lib/navigation";
import type { ApiAccessPanel } from "./components/ApiAccessPanel";
import type { MembersPanel } from "./components/MembersPanel";
import type { OrgDangerPanel } from "./components/OrgDangerPanel";
import type { OrgPoliciesPanel } from "./components/OrgPoliciesPanel";
import type { PermissionsPanel } from "./components/PermissionsPanel";
import type { RolesPanel } from "./components/RolesPanel";
import type { SsoPanel } from "./components/SsoPanel";

export const loadAllowanceUsage = chunk((): Promise<typeof AllowanceUsage> =>
  import("@/app/(main)/[projectId]/dashboard/components/AllowanceUsage").then(
    (mod) => mod.AllowanceUsage,
  ),
);

export const loadBillingPanel = chunk((): Promise<typeof BillingPanel> =>
  import("@/app/(main)/[projectId]/dashboard/components/BillingPanel").then(
    (mod) => mod.BillingPanel,
  ),
);

export const loadMembersPanel = chunk((): Promise<typeof MembersPanel> =>
  import("./components/MembersPanel").then((mod) => mod.MembersPanel),
);

export const loadRolesPanel = chunk((): Promise<typeof RolesPanel> =>
  import("./components/RolesPanel").then((mod) => mod.RolesPanel),
);

export const loadOrgPoliciesPanel = chunk(
  (): Promise<typeof OrgPoliciesPanel> =>
    import("./components/OrgPoliciesPanel").then((mod) => mod.OrgPoliciesPanel),
);

export const loadPermissionsPanel = chunk(
  (): Promise<typeof PermissionsPanel> =>
    import("./components/PermissionsPanel").then((mod) => mod.PermissionsPanel),
);

export const loadApiAccessPanel = chunk((): Promise<typeof ApiAccessPanel> =>
  import("./components/ApiAccessPanel").then((mod) => mod.ApiAccessPanel),
);

export const loadSsoPanel = chunk((): Promise<typeof SsoPanel> =>
  import("./components/SsoPanel").then((mod) => mod.SsoPanel),
);

export const loadOrgDangerPanel = chunk((): Promise<typeof OrgDangerPanel> =>
  import("./components/OrgDangerPanel").then((mod) => mod.OrgDangerPanel),
);

export const ORG_PANELS: Partial<
  Record<(typeof ORG_TABS)[number]["id"], () => Promise<unknown>>
> = {
  usage: loadAllowanceUsage,
  billing: loadBillingPanel,
  members: loadMembersPanel,
  roles: loadRolesPanel,
  policies: loadOrgPoliciesPanel,
  permissions: loadPermissionsPanel,
  "api-access": loadApiAccessPanel,
  sso: loadSsoPanel,
  danger: loadOrgDangerPanel,
};
