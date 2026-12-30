// Platform maintenance only; per-account agent crons live in `agent/crons.ts`.

import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

// Advisory: admission and drain check expiresAt inline, so cadence only delays pruning.
crons.interval(
  "maintain runtime ingress",
  { minutes: 5 },
  internal.runtimeIngress.maintain,
  {},
);
crons.interval(
  "prune config auth failures",
  { hours: 24 },
  internal.config.authFailures.pruneExpired,
  {},
);
// Oldest first, never a row its sink has not exported, so the chain stays verifiable.
crons.interval(
  "prune expired audit events",
  { hours: 24 },
  internal.audit.ledger.pruneExpired,
  {},
);
crons.interval(
  "export audit events",
  { minutes: 10 },
  internal.audit.sinks.exportDue,
  {},
);
crons.interval(
  "sweep dead cron runs",
  { minutes: 5 },
  internal.agent.crons.sweepDeadRuns,
  {},
);
crons.interval(
  "prune cron run history",
  { hours: 24 },
  internal.agent.crons.pruneExpiredRuns,
  {},
);
// 03:00 UTC, when most agents are quiet; one with no new chat costs nothing.
crons.cron("dream", "0 3 * * *", internal.agent.dreams.sweep, {});
crons.interval(
  "prune dream history",
  { hours: 24 },
  internal.agent.dreams.pruneExpired,
  {},
);
crons.interval(
  "prune runtime persistence",
  { hours: 1 },
  internal.runtime.pruneExpired,
  {},
);
// The dashboard promises deletion 7 days after the request; an hour late is within that.
crons.interval(
  "sweep due account deletions",
  { hours: 1 },
  internal.org.workosUserDeletion.sweep,
  {},
);
// Expiry is checked inline on every session resolve; this only bounds growth.
crons.interval(
  "prune role sessions",
  { hours: 24 },
  internal.account.roles.pruneExpiredSessions,
  {},
);
// The dashboard agent mints a CLI login per user each hour; expired ones are dead rows.
crons.interval(
  "prune cli tokens",
  { hours: 24 },
  internal.cli.auth.pruneExpiredTokens,
  {},
);
// Blobs older than a day that no workspace file or stage source points to.
crons.interval(
  "prune orphan uploads",
  { hours: 24 },
  internal.account.uploads.pruneOrphans,
  {},
);
crons.interval(
  "prune task usage samples",
  { hours: 24 },
  internal.usage.pruneExpiredTaskUsage,
  {},
);
crons.interval(
  "prune agent run hours",
  { hours: 24 },
  internal.usage.pruneExpiredAgentRunHours,
  {},
);
// Sandbox writes bill their own running time; this catches those idle for the hour.
crons.interval(
  "accrue sandbox usage",
  { hours: 1 },
  internal.sandbox.instances.accrueRecent,
  {},
);
crons.interval(
  "prune usage write ids",
  { hours: 24 },
  internal.account.budget.pruneUsageWrites,
  {},
);
crons.interval(
  "prune resource contributions",
  { hours: 1 },
  internal.account.budget.pruneContributions,
  {},
);
crons.interval(
  "prune usage source days",
  { hours: 24 },
  internal.account.budget.pruneSourceDays,
  {},
);
crons.interval(
  "snapshot storage usage",
  { hours: 24 },
  internal.aws.storageMeter.snapshotAll,
  {},
);
// A deleted workspace's disks normally go with it; this catches any a failed purge left.
crons.interval(
  "sweep orphan workspace disks",
  { hours: 24 },
  internal.aws.workspaceFiles.sweepOrphanDisks,
  {},
);
// Only while LEGACY_WORKSPACE_BUCKET is set: an unfinished import's keys last an hour.
crons.interval(
  "refresh workspace import keys",
  { minutes: 20 },
  internal.workspace.legacyImport.refreshKeys,
  {},
);
// The write seams keep this live; the sweep heals any seam a future writer forgets.
crons.interval(
  "reconcile channel endpoints",
  { hours: 1 },
  internal.channel.endpointReconcile.reconcile,
  {},
);
// models.dev changes rates a few times a week; hourly keeps dashboard costs current.
crons.interval(
  "crawl model prices",
  { hours: 1 },
  internal.modelPrices.crawl.run,
  {},
);
// Hourly, so unbilled extra usage is collected soon after it reaches the early charge amount.
crons.interval(
  "bill extra usage",
  { hours: 1 },
  internal.extraUsageBilling.sweep,
  {},
);

// A Gmail watch lapses after seven days; renewing daily leaves room for misses.
crons.interval(
  "renew gmail watches",
  { hours: 24 },
  internal.channel.gmail.renewAll,
  {},
);

export default crons;
