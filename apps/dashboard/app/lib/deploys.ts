import type { api } from "@broods/convex/_generated/api";
import type { FunctionReturnType } from "convex/server";

export type StageDeploy = FunctionReturnType<
  typeof api.stageDeploys.list
>[number];
export type DeployResource = { kind: string; name: string };

export const DEPLOY_FROM: Record<StageDeploy["origin"], string> = {
  apply: "Apply",
  cli: "laptop",
  github: "CI",
};

/** The commit subject, or a count of what changed when the deploy named no commit. */
export function deployTitle(deploy: StageDeploy): string {
  if (deploy.title) return deploy.title;
  const counts = (["added", "changed", "removed"] as const)
    .map((change) => ({
      change: change,
      count: deploy.changes.filter((entry) => entry.change === change).length,
    }))
    .filter(({ count }) => count > 0)
    .map(({ change, count }) => `${count} ${change}`);

  return counts.length > 0 ? counts.join(", ") : "No changes";
}

/** The deploys that touched one resource, or all of them without one. */
export function deploysOf(
  deploys: readonly StageDeploy[],
  resource: DeployResource | null,
): StageDeploy[] {
  return resource
    ? deploys.filter((deploy) => touches(deploy, resource))
    : [...deploys];
}

/** The newest deploy that worked and changed this resource. */
export function lastDeployOf(
  deploys: readonly StageDeploy[],
  resource: DeployResource,
): StageDeploy | undefined {
  return deploys.find(
    (deploy) => deploy.status !== "failed" && touches(deploy, resource),
  );
}

/** Whether the list holds news: a failed newest deploy, or one this browser has not seen. */
export function deployNews(
  deploys: readonly StageDeploy[],
  seenNumber: number,
): "failed" | "new" | null {
  const newest = deploys[0];
  if (!newest || newest.number <= seenNumber) return null;

  return newest.status === "failed" ? "failed" : "new";
}

function touches(deploy: StageDeploy, resource: DeployResource): boolean {
  return deploy.changes.some(
    (entry) => entry.kind === resource.kind && entry.name === resource.name,
  );
}
