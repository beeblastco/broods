// A stage's deploy history: what one `broods deploy`, Apply or CI deploy changed. No zod here,
// stageDeploySchema.ts holds the wire check.
import type { z } from "zod/mini";
import { snapshotResource } from "./manifestSnapshot";
import { stableJson } from "./objects";
import type { stageDeployInfoSchema } from "./stageDeploySchema";

export const STAGE_DEPLOY_LIMIT = 50;
export const STAGE_DEPLOY_ORIGINS = ["cli", "apply", "github"] as const;
export const STAGE_DEPLOY_ERROR_CHARS = 500;

export type StageDeployInfo = z.infer<typeof stageDeployInfoSchema>;
export type StageDeployOrigin = (typeof STAGE_DEPLOY_ORIGINS)[number];
export type StageDeployChange = {
  change: "added" | "changed" | "removed";
  kind: string;
  name: string;
  /** Top-level config keys that differ, for a changed resource. */
  fields?: string[];
};

type DeployResource = {
  kind: string;
  name: string;
  description?: string;
  config: unknown;
};

/** What differs between a stage's resources before and after a deploy, by `kind:name`. */
export function stageDeployChanges(
  before: readonly DeployResource[],
  after: readonly DeployResource[],
): StageDeployChange[] {
  const earlier = new Map(
    before.map((resource) => [`${resource.kind}:${resource.name}`, resource]),
  );
  const changes: StageDeployChange[] = [];
  for (const resource of after) {
    const key = `${resource.kind}:${resource.name}`;
    const old = earlier.get(key);
    earlier.delete(key);
    if (!old) {
      changes.push({
        change: "added",
        kind: resource.kind,
        name: resource.name,
      });
      continue;
    }
    const fields = changedFields(old, resource);
    if (fields.length > 0)
      changes.push({
        change: "changed",
        kind: resource.kind,
        name: resource.name,
        fields: fields,
      });
  }
  for (const resource of earlier.values())
    changes.push({
      change: "removed",
      kind: resource.kind,
      name: resource.name,
    });

  return changes.sort((a, b) =>
    `${a.kind}:${a.name}` < `${b.kind}:${b.name}` ? -1 : 1,
  );
}

function changedFields(old: DeployResource, next: DeployResource): string[] {
  const a = configOf(old);
  const b = configOf(next);

  return [
    ...(old.description === next.description ? [] : ["description"]),
    ...[...new Set([...Object.keys(a), ...Object.keys(b)])].filter(
      (key) => stableJson(a[key]) !== stableJson(b[key]),
    ),
  ].sort();
}

function configOf(resource: DeployResource): Record<string, unknown> {
  const { config } = snapshotResource(resource) as { config: unknown };

  return config && typeof config === "object"
    ? (config as Record<string, unknown>)
    : { config: config };
}
