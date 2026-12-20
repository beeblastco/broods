import type { VerifyCase } from "../harness.ts";
import { agentRun } from "./agent-run.ts";
import { cronRun } from "./cron-run.ts";
import { asyncToolHandback } from "./async-tool-handback.ts";
import { auditLedger } from "./audit-ledger.ts";
import { authFailures } from "./auth-failures.ts";
import { autoCompaction } from "./auto-compaction.ts";
import { bashTimeout } from "./bash-timeout.ts";
import { bodyBudget } from "./body-budget.ts";
import { browserSandbox } from "./browser-sandbox.ts";
import { cloudflareSandbox } from "./cloudflare-sandbox.ts";
import { connections } from "./connections.ts";
import { countCaps } from "./count-caps.ts";
import { conversationFiles } from "./conversation-files.ts";
import { credentialPrefixes } from "./credential-prefixes.ts";
import { devWatch } from "./dev-watch.ts";
import { edgeHeaders } from "./edge-headers.ts";
import { githubRepo } from "./github-repo.ts";
import { deployHistory } from "./deploy-history.ts";
import { handChanges } from "./hand-changes.ts";
import { workerSandbox } from "./worker-sandbox.ts";
import { largeSkillSync } from "./large-skill-sync.ts";
import { manifestSync } from "./manifest-sync.ts";
import { stageSource } from "./stage-source.ts";
import { applyTicket } from "./apply-ticket.ts";
import { observabilityTicket } from "./observability-ticket.ts";
import { mcpCommand } from "./mcp-command.ts";
import { mcpHeaderEnv } from "./mcp-header-env.ts";
import { mcpTasks } from "./mcp-tasks.ts";
import { machineSandbox } from "./machine-sandbox.ts";
import { machineKey } from "./machine-key.ts";
import { modelPrices } from "./model-prices.ts";
import { modelTimeout } from "./model-timeout.ts";
import { orgSeatBilling } from "./org-seat-billing.ts";
import { ownBucketSandbox } from "./own-bucket-sandbox.ts";
import { ownBucketKeys } from "./own-bucket-keys.ts";
import { legacyImport } from "./legacy-import.ts";
import { productionRegion } from "./production-region.ts";
import { projectUsage } from "./project-usage.ts";
import { providerTools } from "./provider-tools.ts";
import { queuedCompact } from "./queued-compact.ts";
import { queuedFollowup } from "./queued-followup.ts";
import { refusedKeys } from "./refused-keys.ts";
import { runToken } from "./run-token.ts";
import { sandboxAdd } from "./sandbox-add.ts";
import { scopedAccountKey } from "./scoped-account-key.ts";
import { sensitiveMcp } from "./sensitive-mcp.ts";
import { snapshotStage } from "./snapshot-stage.ts";
import { stageBill } from "./stage-bill.ts";
import { stageDelete } from "./stage-delete.ts";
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
import { accountKeys } from "./account-keys.ts";
import { billing } from "./billing.ts";
import { ssoSignIn } from "./sso-sign-in.ts";
import { workspaceFilesApi } from "./workspace-files-api.ts";
import { workspaceStatus } from "./workspace-status.ts";
import { workspaceDurability } from "./workspace-durability.ts";
import { workspaceSharedLogs } from "./workspace-shared-logs.ts";
import { agentSignup } from "./agent-signup.ts";
import { eveProvider } from "./eve-provider.ts";
import { workspaceExec } from "./workspace-exec.ts";
import { workspaceExecStream } from "./workspace-exec-stream.ts";
import { gitCommitApi } from "./git-commit-api.ts";
import { gitFork } from "./git-fork.ts";
import { gitHosting } from "./git-hosting.ts";
import { workspaceMountToken } from "./workspace-mount-token.ts";
import { workspaceSqliteCase } from "./workspace-sqlite.ts";
import { workspaceToolsCase } from "./workspace-tools.ts";
import { sandboxEgress } from "./sandbox-egress.ts";
import { sandboxInstances } from "./sandbox-instances.ts";
import { sandboxProcess } from "./sandbox-process.ts";
import { sandboxPorts } from "./sandbox-ports.ts";
import { sandboxServices } from "./sandbox-services.ts";
import { cliWorkspaceSandbox } from "./cli-workspace-sandbox.ts";
import { workspaceCheckpoints } from "./workspace-checkpoints.ts";
import { workspaceAccess } from "./workspace-access.ts";
import { workspaceGrep } from "./workspace-grep.ts";
import { workspaceIsolation } from "./workspace-isolation.ts";
import { workspaceFull, workspaceRevoke } from "./workspace-revoke.ts";
import { workspaceSearch } from "./workspace-search.ts";
import { workspaceSourceHttp } from "./workspace-source-http.ts";
import { workspaceSharing } from "./workspace-sharing.ts";
import { workspaceTrash } from "./workspace-trash.ts";
import { workspaceTurnCheckpoints } from "./workspace-turn-checkpoints.ts";

export const verifyCases: readonly VerifyCase[] = [
  agentRun,
  cronRun,
  websocketAttachAbort,
  websocketRuntimeKey,
  traceFetch,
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
  mcpTasks,
  statusReadHandback,
  autoCompaction,
  machineSandbox,
  machineKey,
  bashTimeout,
  providerTools,
  ownBucketSandbox,
  ownBucketKeys,
  legacyImport,
  snapshotStage,
  browserSandbox,
  mcpCommand,
  cloudflareSandbox,
  workerSandbox,
  conversationFiles,
  vercelSandbox,
  trailingSlash,
  edgeHeaders,
  credentialPrefixes,
  scopedAccountKey,
  manifestSync,
  handChanges,
  deployHistory,
  largeSkillSync,
  stageSource,
  stageDelete,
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
  mcpHeaderEnv,
  sensitiveMcp,
  traceReveal,
  workToolWebhooks,
  webhookHandshake,
  bodyBudget,
  connections,
  auditLedger,
  runToken,
  workspaceIsolation,
  workspaceSharing,
  workspaceCheckpoints,
  workspaceTrash,
  workspaceSearch,
  workspaceSourceHttp,
  workspaceTurnCheckpoints,
  cliWorkspaceSandbox,
  accountKeys,
  sandboxInstances,
  sandboxProcess,
  sandboxPorts,
  sandboxServices,
  sandboxEgress,
  billing,
  ssoSignIn,
  agentSignup,
  workspaceFilesApi,
  workspaceGrep,
  workspaceAccess,
  workspaceStatus,
  workspaceDurability,
  countCaps,
  workspaceToolsCase,
  workspaceSqliteCase,
  workspaceExec,
  workspaceExecStream,
  eveProvider,
  workspaceMountToken,
  gitHosting,
  gitCommitApi,
  gitFork,
  workspaceSharedLogs,
  workspaceRevoke,
  workspaceFull,
  orgSeatBilling,
  // Last: it blocks a source address on the config plane for 15 minutes.
  authFailures,
];
