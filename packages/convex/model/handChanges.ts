// What people changed in a stage outside a sync since its last one: `broods deploy` stops on it
// and the dashboard's deploy list shows it.

import { type Infer, v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { DAY_MS, DEFAULT_RETENTION_DAYS } from "./auditEvents";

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
const HAND_CHANGE_PAGE = 300;
const HAND_CHANGE_SCAN = 5000;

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
  // Why the list may miss changes: too many events to read, or events past retention.
  unchecked: v.union(v.null(), v.literal("busy"), v.literal("old")),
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
  const recent: Doc<"auditEvents">[] = [];
  let busy = false;
  for (const kind of HAND_CHANGE_KINDS) {
    const events = await auditEventsSince(
      ctx,
      scope.accountId,
      kind,
      syncedAt,
      HAND_CHANGE_SCAN - recent.length,
    );
    busy ||= events === null;
    recent.push(...(events ?? []));
  }
  // The agents API records no stage on its events: the stage's own agents name it.
  const stageAgents = new Set(rows.agent.map((row) => row.agentId));
  // What the API made sits in the account's first stage by default, not by choice.
  const apiMade = new Set<string | undefined>([
    ...HAND_CHANGE_KINDS.flatMap((kind) =>
      rows[kind].flatMap((row) =>
        row.managedBy !== "api"
          ? []
          : [row._id, "agentId" in row ? row.agentId : row._id],
      ),
    ),
    // A deleted row is known only by what its delete record says of it.
    ...recent
      .filter((event) => eventDetails(event).managedBy === "api")
      .map((event) => event.resource.id),
  ]);
  const changes = new Map<string, HandChange>();
  const madeSince = new Set<string>();
  // Oldest first, so the newest event on a resource is the one reported.
  for (const event of recent.sort((a, b) => a.seq - b.seq)) {
    const change = HAND_CHANGE_BY_ACTION[event.action];
    const { id, name } = event.resource;
    const kind = HAND_CHANGE_KINDS.find(
      (known) => known === event.resource.kind,
    );
    const inStage = event.stageId
      ? event.stageId === scope.stageId
      : kind === "agent" && id !== undefined && stageAgents.has(id);
    if (
      SYNC_ACTORS.has(event.actor.kind) ||
      !change ||
      !name ||
      !kind ||
      !inStage ||
      (id !== undefined && apiMade.has(id)) ||
      onlySecretsChanged(event)
    ) {
      continue;
    }
    const key = `${kind}:${name}`;
    // Made after the sync: edits keep it new to the code, removing it means it never mattered.
    const made = change === "added" ? !changes.has(key) : madeSince.has(key);
    if (made && change === "removed") {
      madeSince.delete(key);
      changes.delete(key);
      continue;
    }
    if (made) madeSince.add(key);
    changes.set(key, {
      change: made ? "added" : change === "added" ? "changed" : change,
      kind: kind,
      name: name,
      by: event.actor.name ?? event.actor.email ?? HAND_ACTOR[event.actor.kind],
      at: event.at,
    });
  }

  // The canvas writes no audit event for a sandbox or workspace it makes.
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

  const account = await ctx.db.get(scope.accountId);
  const kept = (account?.auditRetentionDays ?? DEFAULT_RETENTION_DAYS) * DAY_MS;

  return {
    syncedAt: syncedAt,
    changes: [...changes.values()].sort((a, b) => a.at - b.at),
    unchecked: Date.now() - syncedAt > kept ? "old" : busy ? "busy" : null,
  };
}

/** A kind's audit events after `since`; `null` when there are more than `limit`. */
async function auditEventsSince(
  ctx: QueryCtx,
  accountId: Id<"accounts">,
  kind: (typeof HAND_CHANGE_KINDS)[number],
  since: number,
  limit: number,
): Promise<Doc<"auditEvents">[] | null> {
  const events: Doc<"auditEvents">[] = [];
  let before = Number.MAX_SAFE_INTEGER;
  for (;;) {
    const page = await ctx.db
      .query("auditEvents")
      .withIndex("by_accountId_and_resourceKind_and_seq", (q) =>
        q
          .eq("accountId", accountId)
          .eq("resource.kind", kind)
          .lt("seq", before),
      )
      .order("desc")
      .take(HAND_CHANGE_PAGE);
    const fresh = page.filter((event) => event.at > since);
    events.push(...fresh);
    if (events.length > limit) return null;
    if (fresh.length < HAND_CHANGE_PAGE) return events;
    before = page[page.length - 1]?.seq ?? 0;
  }
}

function eventDetails(event: Doc<"auditEvents">): {
  changedFields?: string[];
  managedBy?: string;
} {
  return event.detailsJson ? JSON.parse(event.detailsJson) : {};
}

// The dashboard's agent editor also stores the agent's secrets, and a secret is not config.
function onlySecretsChanged(event: Doc<"auditEvents">): boolean {
  const { changedFields } = eventDetails(event);

  return (
    changedFields !== undefined &&
    changedFields.length > 0 &&
    changedFields.every((field) => field === "runtimeVariables")
  );
}
