import type { VerifyCase } from "../harness.ts";
import { agentRun } from "./agent-run.ts";
import { cronInheritedContext, cronRun } from "./cron-run.ts";
import { dreaming } from "./dreaming.ts";
import { asyncToolHandback } from "./async-tool-handback.ts";
import { auditLedger } from "./audit-ledger.ts";
import { authFailures } from "./auth-failures.ts";
import { autoCompaction } from "./auto-compaction.ts";
import { bashTimeout } from "./bash-timeout.ts";
import { bodyBudget } from "./body-budget.ts";
import { browserSandbox } from "./browser-sandbox.ts";
import { cloudflareSandbox } from "./cloudflare-sandbox.ts";
import { connections } from "./connections.ts";
import { conversationFiles } from "./conversation-files.ts";
import { credentialPrefixes } from "./credential-prefixes.ts";
import { devWatch } from "./dev-watch.ts";
import { directRunStage } from "./direct-run-stage.ts";
import { edgeHeaders } from "./edge-headers.ts";
import { gmailChannel } from "./gmail-channel.ts";
import { githubRepo } from "./github-repo.ts";
import { deployHistory } from "./deploy-history.ts";
import { handChanges } from "./hand-changes.ts";
import { harnessCheckpoint } from "./harness-checkpoint.ts";
import { workdirExec } from "./workdir-exec.ts";
import { workerSandbox } from "./worker-sandbox.ts";
import { heldMcpBundle } from "./held-mcp-bundle.ts";
import { largeSkillSync } from "./large-skill-sync.ts";
import { manifestSync } from "./manifest-sync.ts";
import { manyAgentSync } from "./many-agent-sync.ts";
import { stageSource } from "./stage-source.ts";
import { applyTicket } from "./apply-ticket.ts";
import { observabilityTicket } from "./observability-ticket.ts";
import { mcpCommand } from "./mcp-command.ts";
import { mcpHeaderEnv } from "./mcp-header-env.ts";
import { mcpRuns } from "./mcp-runs.ts";
import { mcpTasks } from "./mcp-tasks.ts";
import { machineSandbox } from "./machine-sandbox.ts";
import { machineKey } from "./machine-key.ts";
import { modelPrices } from "./model-prices.ts";
import { modelTimeout } from "./model-timeout.ts";
import { orgSeatBilling } from "./org-seat-billing.ts";
import { ownBucketSandbox } from "./own-bucket-sandbox.ts";
import { productionRegion } from "./production-region.ts";
import { projectUsage } from "./project-usage.ts";
import { providerTools } from "./provider-tools.ts";
import { queuedCompact } from "./queued-compact.ts";
import { queuedFollowup } from "./queued-followup.ts";
import { refusedKeys } from "./refused-keys.ts";
import { runToken } from "./run-token.ts";
import { sandboxAdd } from "./sandbox-add.ts";
import { sandboxJobLogs } from "./sandbox-job-logs.ts";
import { scopedAccountKey } from "./scoped-account-key.ts";
import { secretMask } from "./secret-mask.ts";
import { sensitiveMcp } from "./sensitive-mcp.ts";
import { snapshotStage } from "./snapshot-stage.ts";
import { stageBill } from "./stage-bill.ts";
import { stageDelete } from "./stage-delete.ts";
import { stageHooks } from "./stage-hooks.ts";
import { projectCreate } from "./project-create.ts";
import { statusReadHandback } from "./status-read-handback.ts";
import { steerAtBoundary } from "./steer-at-boundary.ts";
import { streamedBurst } from "./streamed-burst.ts";
import { streamedRefusal } from "./streamed-refusal.ts";
import {
  subagentMessageAgents,
  subagentNoReplyWake,
} from "./subagent-message-agents.ts";
import { subagentModel } from "./subagent-model.ts";
import { subagentResume } from "./subagent-resume.ts";
import { subagentStop } from "./subagent-stop.ts";
import { traceFetch } from "./trace-fetch.ts";
import { traceReveal } from "./trace-reveal.ts";
import { trailingSlash } from "./trailing-slash.ts";
import { userToken } from "./user-token.ts";
import { vercelSandbox } from "./vercel-sandbox.ts";
import { webhookHandshake } from "./webhook-handshake.ts";
import { websocketAttachAbort } from "./websocket-attach-abort.ts";
import { websocketRuntimeKey } from "./websocket-runtime-key.ts";
import { workToolWebhooks } from "./work-tool-webhooks.ts";
import { workspaceIsolation } from "./workspace-isolation.ts";
import { cliWorkspaceSandbox } from "./cli-workspace-sandbox.ts";

export const verifyCases: readonly VerifyCase[] = [
  agentRun,
  cronRun,
  dreaming,
  cronInheritedContext,
  websocketAttachAbort,
  websocketRuntimeKey,
  traceFetch,
  directRunStage,
  userToken,
  queuedFollowup,
  queuedCompact,
  steerAtBoundary,
  streamedBurst,
  streamedRefusal,
  subagentStop,
  subagentModel,
  subagentResume,
  subagentMessageAgents,
  subagentNoReplyWake,
  asyncToolHandback,
  mcpRuns,
  mcpTasks,
  statusReadHandback,
  autoCompaction,
  machineSandbox,
  machineKey,
  bashTimeout,
  secretMask,
  providerTools,
  ownBucketSandbox,
  snapshotStage,
  browserSandbox,
  mcpCommand,
  cloudflareSandbox,
  workerSandbox,
  conversationFiles,
  vercelSandbox,
  workdirExec,
  trailingSlash,
  edgeHeaders,
  credentialPrefixes,
  sandboxJobLogs,
  scopedAccountKey,
  manifestSync,
  manyAgentSync,
  handChanges,
  deployHistory,
  largeSkillSync,
  heldMcpBundle,
  stageSource,
  stageDelete,
  stageHooks,
  sandboxAdd,
  projectCreate,
  applyTicket,
  observabilityTicket,
  devWatch,
  githubRepo,
  productionRegion,
  projectUsage,
  stageBill,
  modelPrices,
  modelTimeout,
  refusedKeys,
  harnessCheckpoint,
  mcpHeaderEnv,
  sensitiveMcp,
  traceReveal,
  workToolWebhooks,
  gmailChannel,
  webhookHandshake,
  bodyBudget,
  connections,
  auditLedger,
  runToken,
  workspaceIsolation,
  orgSeatBilling,
  // Last: it blocks a source address on the config plane for 15 minutes.
  authFailures,
  cliWorkspaceSandbox,
];
