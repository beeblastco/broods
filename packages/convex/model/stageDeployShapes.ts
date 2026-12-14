// Here, not in stageDeploys.ts: schema.ts cannot import a mutation module.

import { v } from "convex/values";

export const stageDeployChangeValidator = v.object({
  change: v.union(
    v.literal("added"),
    v.literal("changed"),
    v.literal("removed"),
  ),
  kind: v.string(),
  name: v.string(),
  fields: v.optional(v.array(v.string())),
});
