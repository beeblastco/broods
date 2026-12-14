"use client";

import { NAV_ITEMS, navHref, tabHref } from "@/app/lib/navigation";
import type { SearchItem } from "@/app/lib/paletteSearch";
import { useStage } from "@/app/hooks/useStage";
import { api } from "@broods/convex/_generated/api";
import type { Id } from "@broods/convex/_generated/dataModel";
import { useQuery } from "convex/react";
import { usePathname } from "next/navigation";
import { useMemo } from "react";

// A null project subscribes to nothing: the shell passes null until the palette or dock is
// first wanted, since most pages never read the index.
export function useDashboardIndex(
  projectId: Id<"projects"> | null,
): readonly SearchItem[] {
  const pathname = usePathname();
  const { stageId, stageArgs } = useStage();
  const projectArgs = projectId ? { projectId: projectId } : "skip";

  const canvas = useQuery(
    api.canvas.getByProject,
    projectId ? stageArgs : "skip",
  );
  const crons = useQuery(api.agent.crons.listForProject, projectArgs);
  const envVars = useQuery(
    api.environmentVariables.list,
    projectId && stageId ? { projectId: projectId, stageId: stageId } : "skip",
  );
  const projects = useQuery(
    api.dashboardReads.projects,
    projectId ? {} : "skip",
  );
  const stages = useQuery(api.dashboardReads.stages, projectArgs);

  return useMemo(() => {
    if (!projectId) return [];
    const items: SearchItem[] = [];

    for (const item of NAV_ITEMS) {
      items.push({
        group: "Go to",
        id: `page:${item.segment}`,
        keywords: item.keywords,
        target: {
          href: navHref(projectId, item.segment, stageId),
          type: "navigate",
        },
        title: item.label,
      });
      for (const tab of item.tabs) {
        items.push({
          detail: item.label,
          group: "Go to",
          id: `page:${item.segment}:${tab.id}`,
          target: {
            href: tabHref(
              `/${projectId}${item.segment}`,
              tab.id,
              stageId ? `stage=${stageId}` : "",
            ),
            type: "navigate",
          },
          title: tab.label,
        });
      }
    }

    for (const node of canvas?.nodes ?? []) {
      const label =
        typeof node.data.label === "string" ? node.data.label : node.id;
      items.push({
        detail: node.type,
        group: "Nodes",
        id: `node:${node.id}`,
        keywords: [node.type],
        target: { nodeId: node.id, type: "openNode" },
        title: label,
      });
    }

    for (const cron of crons ?? []) {
      items.push({
        detail: `${cron.scheduleExpression} · ${cron.status}`,
        group: "Crons",
        id: `cron:${cron._id}`,
        keywords: ["cron", "schedule", cron.status],
        target: {
          href: navHref(projectId, "/scheduler", stageId),
          type: "navigate",
        },
        title: cron.name,
      });
    }

    for (const envVar of envVars ?? []) {
      items.push({
        detail: "env var",
        group: "Config",
        id: `env:${envVar._id}`,
        keywords: ["environment", "variable", "secret"],
        target: {
          href: tabHref(
            `/${projectId}/settings`,
            "variables",
            stageId ? `stage=${stageId}` : "",
          ),
          type: "navigate",
        },
        title: envVar.name,
      });
    }

    for (const stage of stages ?? []) {
      items.push({
        detail: stage.kind,
        group: "Stages",
        id: `stage:${stage._id}`,
        keywords: ["stage", "environment"],
        target: { href: `${pathname}?stage=${stage._id}`, type: "navigate" },
        title: stage.name,
      });
    }

    for (const project of projects ?? []) {
      if (project._id === projectId) continue;
      items.push({
        detail: "project",
        group: "Projects",
        id: `project:${project._id}`,
        keywords: ["project", project.slug],
        target: { href: `/${project._id}`, type: "navigate" },
        title: project.name,
      });
    }

    return items;
  }, [canvas, crons, envVars, pathname, projectId, projects, stageId, stages]);
}
