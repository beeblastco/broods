"use client";

import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
} from "@/app/components/ui/sidebar";
import { NAV_ITEMS } from "@/app/lib/navigation";
import type { AgentName } from "@/app/lib/queryTokens";
import { MonitoringPanel } from "../(main)/[projectId]/dashboard/components/MonitoringPanel";
import { TracingPanel } from "../(main)/[projectId]/dashboard/components/TracingPanel";

const AGENT_NAMES = new Map([
  ["agent-1", "support"],
  ["agent-2", "researcher"],
  ["agent-3", "triage"],
]);
export const GALLERY_AGENTS: readonly AgentName[] = [
  { id: "agent-support", name: "support" },
  { id: "agent-intake", name: "intake" },
];

export function ObservabilityPageStandIn({
  tab,
}: {
  tab: "monitoring" | "tracing";
}): React.JSX.Element {
  return (
    <SidebarProvider defaultOpen={false} className="h-screen flex-col">
      <div className="flex h-(--header-height) shrink-0 items-center border-b border-border px-2">
        <SidebarTrigger />
      </div>
      <div className="flex min-h-0 flex-1">
        <Sidebar collapsible="icon" className="top-(--header-height) h-auto">
          <SidebarContent>
            <SidebarGroup>
              <SidebarMenu>
                {NAV_ITEMS.map((item) => (
                  <SidebarMenuItem key={item.segment}>
                    <SidebarMenuButton>
                      <item.icon />
                      <span>{item.label}</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                ))}
              </SidebarMenu>
            </SidebarGroup>
          </SidebarContent>
        </Sidebar>
        <SidebarInset className="min-w-0 overflow-hidden">
          <div className="flex h-full flex-col overflow-hidden">
            <h1 className="sr-only">
              {tab === "tracing" ? "Tracing" : "Monitoring"}
            </h1>
            <div className="mx-auto flex min-h-0 w-full max-w-none flex-1 flex-col">
              {tab === "tracing" ? (
                <TracingPanel
                  projectSlug="gallery"
                  stageSlug="dev"
                  apiKey="gallery-viewing-key"
                  revealKey="gallery-viewing-key"
                  canReveal
                  agentNames={AGENT_NAMES}
                  agents={GALLERY_AGENTS}
                />
              ) : (
                <MonitoringPanel
                  projectSlug="gallery"
                  stageSlug="dev"
                  apiKey="gallery-viewing-key"
                  agents={GALLERY_AGENTS}
                />
              )}
            </div>
          </div>
        </SidebarInset>
      </div>
    </SidebarProvider>
  );
}
