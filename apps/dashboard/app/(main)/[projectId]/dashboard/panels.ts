// Tabs past Monitoring, each its own chunk. The page renders them lazily; the
// sidebar calls the same loader on hover or focus, so the chunk is on its way before a click.
import { chunk } from "@/app/lib/chunk";
import type { DASHBOARD_TABS } from "@/app/lib/navigation";
import type { BillingPanel } from "./components/BillingPanel";
import type { ResourcesPanel } from "./components/ResourcesPanel";
import type {
  RuntimeKeyDialog,
  RuntimeKeyView,
} from "./components/RuntimeKeyDialog";
import type { TokensUsagePanel } from "./components/TokensUsagePanel";
import type { TracingPanel } from "./components/TracingPanel";

export const loadTracingPanel = chunk((): Promise<typeof TracingPanel> =>
  import("./components/TracingPanel").then((mod) => mod.TracingPanel),
);

export const loadTokensUsagePanel = chunk(
  (): Promise<typeof TokensUsagePanel> =>
    import("./components/TokensUsagePanel").then((mod) => mod.TokensUsagePanel),
);

export const loadBillingPanel = chunk((): Promise<typeof BillingPanel> =>
  import("./components/BillingPanel").then((mod) => mod.BillingPanel),
);

export const loadResourcesPanel = chunk((): Promise<typeof ResourcesPanel> =>
  import("./components/ResourcesPanel").then((mod) => mod.ResourcesPanel),
);

export const loadRuntimeKeyView = chunk((): Promise<typeof RuntimeKeyView> =>
  import("./components/RuntimeKeyDialog").then((mod) => mod.RuntimeKeyView),
);

export const loadRuntimeKeyDialog = chunk(
  (): Promise<typeof RuntimeKeyDialog> =>
    import("./components/RuntimeKeyDialog").then((mod) => mod.RuntimeKeyDialog),
);

export const DASHBOARD_PANELS: Partial<
  Record<(typeof DASHBOARD_TABS)[number]["id"], () => Promise<unknown>>
> = {
  tracing: loadTracingPanel,
  usage: loadTokensUsagePanel,
  resources: loadResourcesPanel,
  billing: loadBillingPanel,
  "api-key": loadRuntimeKeyView,
};
