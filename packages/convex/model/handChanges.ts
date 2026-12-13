// What people changed in a stage outside a sync since its last one: `broods deploy` stops on it
// and the dashboard's deploy list shows it.

import { type Infer, v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";

const handChangeValidator = v.object({
  change: v.union(
    v.literal("added"),
    v.literal("changed"),
    v.literal("removed"),
  ),
  kind: v.union(
    v.literal("agent"),
    v.literal("sandbox"),
    v.literal("workspace"),
  ),
  name: v.string(),
  by: v.string(),
  at: v.number(),
});

type HandChange = Infer<typeof handChangeValidator>;

// A sync's own writes carry these actors: only a person's or an API caller's change counts.
const SYNC_ACTORS: ReadonlySet<string> = new Set(["cli", "deployKey"]);
const HAND_CHANGE_KINDS = ["agent", "sandbox", "workspace"] as const;
const HAND_CHANGE_SCAN = 300;

const HAND_CHANGE_BY_ACTION: Record<string, HandChange["change"] | undefined> =
  { created: "added", updated: "changed", deleted: "removed" };

const HAND_ACTOR: Record<Doc<"auditEvents">["actor"]["kind"], string> = {
  dashboardUser: "dashboard",
  apiAccountSecret: "API",
  accountApiKey: "API",
  admin: "admin",
  service: "service",
  cli: "CLI",
  deployKey: "project key",
  role: "API",
  agent: "agent",
};

export const handChangesValidator = v.object({
  syncedAt: v.number(),
  changes: v.array(handChangeValidator),
});

export type HandChanges = Infer<typeof handChangesValidator>;

/** `null` when the stage never synced, so there is nothing to compare with. */
export async function handChangesForStage(
  ctx: QueryCtx,
  scope: {
    accountId: Id<"accounts">;
    projectId: Id<"projects">;
    stageId: Id<"stages">;
  },
): Promise<HandChanges | null> {
  const sync = await ctx.db
    .query("stageSyncs")
    .withIndex("by_stageId", (q) => q.eq("stageId", scope.stageId))
    .unique();
  const syncedAt = sync?.syncedAt;
  if (syncedAt === undefined) return null;

  const changes = new Map<string, HandChange>();
  const recent = (
    await Promise.all(
      HAND_CHANGE_KINDS.map((kind) =>
        ctx.db
          .query("auditEvents")
          .withIndex("by_accountId_and_resourceKind_and_seq", (q) =>
            q.eq("accountId", scope.accountId).eq("resource.kind", kind),
          )
          .order("desc")
          .take(HAND_CHANGE_SCAN),
      ),
    )
  ).flat();
  // Oldest first, so the newest event on a resource is the one reported.
  for (const event of recent.sort((a, b) => a.seq - b.seq)) {
    const change = HAND_CHANGE_BY_ACTION[event.action];
    const { name } = event.resource;
    const kind = HAND_CHANGE_KINDS.find(
      (known) => known === event.resource.kind,
    );
    if (
      event.at <= syncedAt ||
      SYNC_ACTORS.has(event.actor.kind) ||
      !change ||
      !name ||
      !kind ||
      onlySecretsChanged(event)
    ) {
      continue;
    }
    // The agents API records no stage on its events: the agent's config names it.
    const agentId =
      kind === "agent" && !event.stageId ? event.resource.id : undefined;
    const config = agentId
      ? await ctx.db
          .query("agentConfigs")
          .withIndex("by_agentId", (q) => q.eq("agentId", agentId))
          .first()
      : null;
    // An agent the API made sits in the account's first stage by default, not by choice.
    if (config?.managedBy === "api") continue;
    if ((event.stageId ?? config?.stageId) !== scope.stageId) continue;
    const earlier = changes.get(`${kind}:${name}`);
    changes.set(`${kind}:${name}`, {
      // Added then edited is still new to the code; added then removed never mattered.
      change:
        earlier?.change === "added" && change === "changed" ? "added" : change,
      kind: kind,
      name: name,
      by: event.actor.name ?? event.actor.email ?? HAND_ACTOR[event.actor.kind],
      at: event.at,
    });
    if (earlier?.change === "added" && change === "removed") {
      changes.delete(`${kind}:${name}`);
    }
  }

  // The canvas writes no audit event for a sandbox or workspace it makes.
  const rows = {
    agent: await ctx.db
      .query("agentConfigs")
      .withIndex("by_projectId_and_stageId", (q) =>
        q.eq("projectId", scope.projectId).eq("stageId", scope.stageId),
      )
      .collect(),
    sandbox: await ctx.db
      .query("sandboxConfigs")
      .withIndex("by_stageId_and_name", (q) => q.eq("stageId", scope.stageId))
      .collect(),
    workspace: await ctx.db
      .query("workspaceConfigs")
      .withIndex("by_stageId_and_name", (q) => q.eq("stageId", scope.stageId))
      .collect(),
  };
  for (const kind of HAND_CHANGE_KINDS) {
    for (const row of rows[kind]) {
      if (
        row.managedBy === "cli" ||
        row.managedBy === "api" ||
        row._creationTime <= syncedAt ||
        changes.has(`${kind}:${row.name}`)
      ) {
        continue;
      }
      changes.set(`${kind}:${row.name}`, {
        change: "added",
        kind: kind,
        name: row.name,
        by: "dashboard",
        at: row._creationTime,
      });
    }
  }

  return {
    syncedAt: syncedAt,
    changes: [...changes.values()].sort((a, b) => a.at - b.at),
  };
}

// The dashboard's agent editor also stores the agent's secrets, and a secret is not config.
function onlySecretsChanged(event: Doc<"auditEvents">): boolean {
  if (!event.detailsJson) return false;
  const { changedFields } = JSON.parse(event.detailsJson) as {
    changedFields?: unknown;
  };

  return (
    Array.isArray(changedFields) &&
    changedFields.length > 0 &&
    changedFields.every((field) => field === "runtimeVariables")
  );
}
