import {
  httpPolicyClient,
  opaPolicy,
  shadow,
  type PolicyClient,
} from "@ai-sdk/policy-opa";
import { AGENT_POLICY_ACTIONS } from "@broods/convex/model/policyRules";
import { isSecretName } from "@broods/convex/model/secretNames";
import type {
  ToolApprovalConfiguration,
  ToolApprovalStatus,
  ToolSet,
} from "ai";
import type { ChannelIdentity } from "../shared/channels.ts";
import type { AgentConfig } from "../shared/domain/agent-config.ts";
import type { PrincipalLink } from "../shared/domain/principal.ts";
import type {
  PolicyDecision,
  PolicyDecisionInput,
  PolicyDocument,
  PolicyMode,
} from "../shared/domain/policy.ts";
import { optionalEnv } from "../shared/env.ts";
import { waitUntil } from "../shared/in-flight.ts";
import { logDebug, logInfo, logWarn } from "../shared/log.ts";
import { isComputerReadOnly } from "../shared/machine-socket.ts";
import { getObservabilityContext } from "../shared/otel.ts";
import { getStorage } from "../shared/storage.ts";
import type {
  ResolvedAgentSandbox,
  ResolvedWorkspace,
} from "../shared/workspaces.ts";
import { toLifecycleValue } from "./lifecycle.ts";
import {
  bashNeedsApproval,
  bashSandboxTarget,
  computerSandboxTarget,
  editNeedsApproval,
  machineSandboxes,
  resolveWorkspace,
  targetsAgentSandbox,
  toWorkspaceRelative,
} from "./tools/filesystem-utils.ts";
import { COMPUTER_TOOL_NAME } from "./tools/computer.tool.ts";
import { MEMORY_DIR, memorySlug } from "./tools/memory.tool.ts";
import type { SandboxStandIn } from "./tools/sandbox-stand-in.ts";

const CALLER_ATTRIBUTES: ReadonlySet<string> = new Set([
  "channelId",
  "cronManagedBy",
  "cronName",
  "principal",
  "threadId",
  "trigger",
  "userId",
  "userName",
  "userRoles",
]);

// A read rule can hide a workspace, which moves the chat's saves to the next one.
const WORKSPACE_ACTIONS: ReadonlySet<string> = new Set([
  "*",
  "workspace.read",
  "workspace.write",
]);

// httpPolicyClient has no timeout, and a hung OPA would stall every gated tool call.
const OPA_EVALUATE_TIMEOUT_MS = 3000;

const POLICY_DECISION_PATH = "broods/authz/decision";
const POLICY_EVALUATION_FAILED = "Policy evaluation failed";

const POLICY_INPUT_MAX_DEPTH = 4;
const POLICY_INPUT_MAX_ARRAY = 20;
const POLICY_INPUT_MAX_STRING = 500;
const POLICY_INPUT_PREVIEW_MAX = 160;
const POLICY_REDACTED_VALUE = "[redacted]";

const UNRESOLVED_POLICY: PolicyDocument = {
  version: 1,
  mode: "enforce",
  rules: [
    {
      id: "unresolved-policy",
      effect: "deny",
      actions: [...AGENT_POLICY_ACTIONS],
    },
  ],
};

type RuntimeToolApproval = Extract<
  ToolApprovalConfiguration<ToolSet, unknown>,
  (...args: never[]) => unknown
>;

export function channelPolicyIdentity(
  identity: ChannelIdentity | undefined,
): Pick<
  PolicyDecisionInput,
  "channelId" | "threadId" | "userId" | "userName" | "userRoles"
> {
  return {
    ...(identity?.channelId ? { channelId: identity.channelId } : {}),
    ...(identity?.threadId ? { threadId: identity.threadId } : {}),
    ...(identity?.userId ? { userId: identity.userId } : {}),
    ...(identity?.userName ? { userName: identity.userName } : {}),
    // `[]` lets a `userRoles notIn` rule match; with no identity the roles are unknown,
    // and `[]` there would let a negated operator on an allow rule authorize it.
    ...(identity ? { userRoles: identity.userRoles ?? [] } : {}),
  };
}

/**
 * The person a direct run's trusted `startedBy` names, for `userId` and `channel` rules. Only a
 * signed-in link has a channel; a deployment key's user link is the caller's claim, so it is
 * left out.
 */
export function directPolicyIdentity(
  startedBy: readonly PrincipalLink[] | undefined,
): Pick<PolicyDecisionInput, "channel" | "userId"> {
  const first = startedBy?.[0];
  if (first?.kind !== "user" || !first.channel) return {};

  return { channel: first.channel, userId: first.id };
}

export function compatibilityApprovalStatus(
  toolName: string,
  input: unknown,
  options: {
    configuredApprovals: ReadonlyMap<string, true>;
    workspaces: ResolvedWorkspace[];
    sandboxes?: ResolvedAgentSandbox[];
  },
): ToolApprovalStatus {
  if (options.configuredApprovals.has(toolName)) return "user-approval";
  const record =
    input && typeof input === "object"
      ? (input as Record<string, unknown>)
      : {};
  const workspace =
    typeof record.workspace === "string" ? record.workspace : undefined;
  const onSandbox = bashSandboxTarget(record.sandbox);

  if (toolName === "bash") {
    if (record.sandbox !== undefined && onSandbox === undefined) {
      return "user-approval";
    }

    return bashNeedsApproval(
      { workspaces: options.workspaces, sandboxes: options.sandboxes },
      { workspace: workspace, sandbox: onSandbox },
    )
      ? "user-approval"
      : undefined;
  }

  if (toolName === COMPUTER_TOOL_NAME) {
    if (Array.isArray(record.safetyChecks) && record.safetyChecks.length > 0) {
      return "user-approval";
    }
    if (isComputerReadOnly(record)) {
      return undefined;
    }
    const machine = computerSandboxTarget(
      machineSandboxes(options.sandboxes),
      record.sandbox,
    );

    return machine?.sandbox.permissionMode !== "bypass"
      ? "user-approval"
      : undefined;
  }

  // `eval` runs the model's JavaScript in the page, which can send requests.
  if (toolName === "browse") {
    return record.mode === "eval" &&
      options.sandboxes?.[0]?.sandbox.permissionMode !== "bypass"
      ? "user-approval"
      : undefined;
  }

  if (
    toolName === "write" ||
    toolName === "edit" ||
    toolName === "memory_save" ||
    toolName === "memory_delete"
  ) {
    return editNeedsApproval(options.workspaces, workspace)
      ? "user-approval"
      : undefined;
  }

  return undefined;
}

/** Builds the tool approval; `readInput` runs per call, so a steer mid-run is seen. */
export async function createPolicyToolApproval(
  agentConfig: AgentConfig,
  readInput: () => Omit<PolicyDecisionInput, "action">,
  workspaces: ResolvedWorkspace[],
  options: {
    mcpIdsByName?: ReadonlyMap<string, string>;
    sandboxes?: ResolvedAgentSandbox[];
    // True keeps the call's input out of the decision log.
    hidesInput?: (toolName: string) => boolean;
  } = {},
): Promise<RuntimeToolApproval | undefined> {
  const baseInput = readInput();
  if (!isPolicyEnabled(agentConfig) || !baseInput.accountId) return undefined;
  const accountId = baseInput.accountId;
  const documents = await loadPolicyDocuments(
    accountId,
    agentConfig.policies ?? [],
  );
  const mode: PolicyMode = enforcingMode(documents);

  const client = policyClient();
  const approval = shadow(
    opaPolicy({
      client: client,
      path: POLICY_DECISION_PATH,
      toInput: ({ toolCall }) => ({
        ...readInput(),
        ...policyInputForTool(
          toolCall.toolName,
          toolCall.input,
          workspaces,
          options,
        ),
        policies: documents,
      }),
    }),
    {
      // The rego applies each policy's mode; this only decides the outcome when OPA is down.
      enforce: mode === "enforce",
      onDecision: (event) => {
        const reason =
          "reason" in event.decision ? event.decision.reason : undefined;
        const { userId } = readInput();
        const policyInput = policyInputForTool(
          event.toolCall.toolName,
          event.toolCall.input,
          workspaces,
          options,
        );
        const inputPreview = options.hidesInput?.(event.toolCall.toolName)
          ? undefined
          : policyInput.tool?.inputPreview;
        const message = policyDecisionLogMessage({
          action: policyInput.action,
          decision: event.decision.type,
          enforced: event.enforced,
          inputPreview: inputPreview,
          mode: mode,
          reason: reason,
          toolName: event.toolCall.toolName,
        });
        const data = {
          accountId: baseInput.accountId,
          agentId: baseInput.agentId,
          toolName: event.toolCall.toolName,
          toolCallId: event.toolCall.toolCallId,
          action: policyInput.action,
          decision: event.decision.type,
          mode: mode,
          enforced: event.enforced,
          reason: reason,
          toolInputKeys: policyInput.tool?.inputKeys,
          toolInputPreview: inputPreview,
          mcpId: policyInput.mcpId,
          workspaceId: policyInput.workspaceId,
          workspaceName: policyInput.workspaceName,
          filePath: policyInput.filePath,
          skillPath: policyInput.skillPath,
          subagentId: policyInput.subagentId,
          channelId: baseInput.channelId,
          userId: userId,
          userRoles: baseInput.userRoles,
        };
        if (event.decision.type === "approved") {
          logInfo(message, data);
        } else {
          logWarn(message, data);
        }
        // An audited would-deny stays a log line; only an enforced denial is an account event.
        if (event.decision.type === "denied" && event.enforced) {
          waitUntil(
            getStorage().auditLedger.append({
              accountId: accountId,
              agentId: baseInput.agentId,
              chain: baseInput.principal?.chain,
              traceId: getObservabilityContext()?.traceId,
              action: "tool.denied",
              resource: { kind: "tool", name: event.toolCall.toolName },
              summary: `Policy denied ${event.toolCall.toolName} (${policyInput.action})${reason ? `: ${reason}` : ""}`,
              details: {
                action: policyInput.action,
                toolCallId: event.toolCall.toolCallId,
                reason: reason,
                mcpId: policyInput.mcpId,
                workspaceId: policyInput.workspaceId,
                filePath: policyInput.filePath,
                skillPath: policyInput.skillPath,
                subagentId: policyInput.subagentId,
                channelId: baseInput.channelId,
                userId: userId,
              },
            }),
          );
        }
      },
    },
  );

  return typeof approval === "function"
    ? (approval as RuntimeToolApproval)
    : undefined;
}

// A computer call after one awaiting a person in the same step asks too, so it never runs first.
export function createRuntimeToolApproval(options: {
  configuredApprovals: ReadonlyMap<string, true>;
  workspaces: ResolvedWorkspace[];
  sandboxes?: ResolvedAgentSandbox[];
  policyApproval?: RuntimeToolApproval;
  sandboxStandIns?: ReadonlyMap<string, SandboxStandIn>;
}): { approval: RuntimeToolApproval | undefined; startStep: () => void } {
  const hasCompatibilityApprovals =
    options.configuredApprovals.size > 0 ||
    options.workspaces.some((workspace) => workspace.sandbox) ||
    (options.sandboxes?.length ?? 0) > 0;
  let computerWaits = false;
  const startStep = (): void => {
    computerWaits = false;
  };

  if (!hasCompatibilityApprovals && !options.policyApproval) {
    return { approval: undefined, startStep: startStep };
  }

  return {
    approval: async (call): Promise<ToolApprovalStatus> => {
      const event = asSandboxToolCall(call, options.sandboxStandIns);
      const policy = await options.policyApproval?.(event);
      const configured =
        event !== call &&
        options.configuredApprovals.has(call.toolCall.toolName)
          ? "user-approval"
          : undefined;
      const status =
        approvalDecision(policy) === "denied"
          ? policy
          : (compatibilityApprovalStatus(
              event.toolCall.toolName,
              event.toolCall.input,
              options,
            ) ??
            configured ??
            policy);
      if (event.toolCall.toolName !== COMPUTER_TOOL_NAME) return status;
      const decision = approvalDecision(status);
      if (decision === "user-approval") {
        computerWaits = true;
      } else if (computerWaits && decision !== "denied") {
        return {
          type: "user-approval",
          reason: `Waits for the ${COMPUTER_TOOL_NAME} call before it, which needs approval.`,
        };
      }

      return status;
    },
    startStep: startStep,
  };
}

// The memory index enters the prompt before the first tool call.
export async function allowedWorkspaces(
  agentConfig: AgentConfig,
  input: Omit<PolicyDecisionInput, "action">,
  workspaces: ResolvedWorkspace[],
): Promise<ResolvedWorkspace[]> {
  if (!isPolicyEnabled(agentConfig) || !workspaces.length) return workspaces;
  if (!input.accountId) return [];
  const policies = await loadPolicyDocuments(
    input.accountId,
    agentConfig.policies ?? [],
  );
  if (policies.includes(UNRESOLVED_POLICY)) return [];
  if (
    !policies.some((policy) =>
      policy.rules.some((rule) =>
        rule.resources?.toolNames?.includes("workspace_attach"),
      ),
    )
  )
    return workspaces;
  const decisions = await Promise.all(
    workspaces.map((workspace) =>
      evaluateAction(
        agentConfig,
        {
          ...input,
          action: "workspace.read",
          toolName: "workspace_attach",
          workspaceId: workspace.workspaceId,
          workspaceName: workspace.name,
        },
        policies,
      ),
    ),
  );

  return workspaces.filter(
    (_, index) =>
      decisions[index]?.allowed || decisions[index]?.mode === "audit",
  );
}

// Direct and cron runs predate agent.invoke rules: a plain run is refused only by an explicit
// deny or a failed evaluation, an override by any enforced refusal. No policies: nothing refuses.
export function refusesInvocation(
  decision: PolicyDecision | undefined,
  overridesModelOrTools: boolean,
): boolean {
  if (decision?.mode !== "enforce" || decision.allowed) return false;

  return (
    overridesModelOrTools ||
    decision.matchedRuleIds.length > 0 ||
    decision.reason === POLICY_EVALUATION_FAILED
  );
}

export async function evaluateChannelInvoke(
  agentConfig: AgentConfig,
  input: Omit<PolicyDecisionInput, "action">,
): Promise<PolicyDecision | undefined> {
  return evaluateAction(agentConfig, { ...input, action: "agent.invoke" });
}

async function evaluateAction(
  agentConfig: AgentConfig,
  input: PolicyDecisionInput,
  loaded?: PolicyDocument[],
): Promise<PolicyDecision | undefined> {
  if (!isPolicyEnabled(agentConfig) || !input.accountId) return undefined;
  let mode: PolicyMode | undefined;
  try {
    const policies =
      loaded ??
      (await loadPolicyDocuments(input.accountId, agentConfig.policies ?? []));
    mode = enforcingMode(policies);
    const decision = await policyClient().evaluate<
      PolicyDecisionInput & { policies: PolicyDocument[] },
      {
        allowed?: boolean;
        reason?: string;
        matchedRuleIds?: string[];
        auditedRuleIds?: string[];
      }
    >(POLICY_DECISION_PATH, {
      ...input,
      policies: policies,
    });

    return {
      // No decision means OPA does not carry the package.
      allowed: decision ? decision.allowed === true : mode === "audit",
      mode: mode,
      reason: decision
        ? (decision.reason ?? "No allow policy rule matched")
        : POLICY_EVALUATION_FAILED,
      matchedRuleIds: decision?.matchedRuleIds ?? [],
      auditedRuleIds: decision?.auditedRuleIds ?? [],
    };
  } catch (error) {
    logWarn("Agent policy evaluation failed", {
      accountId: input.accountId,
      agentId: input.agentId,
      channelId: input.channelId,
      error: error instanceof Error ? error.message : String(error),
    });

    // `mode` is unset when the document load threw: audit cannot be told from enforce.
    return {
      allowed: mode === "audit",
      mode: mode ?? "enforce",
      reason: POLICY_EVALUATION_FAILED,
      matchedRuleIds: [],
      auditedRuleIds: [],
    };
  }
}

export function isPolicyEnabled(agentConfig: AgentConfig): boolean {
  return (agentConfig.policies?.length ?? 0) > 0;
}

export function policyDecisionLogMessage(input: {
  action?: string;
  decision: string;
  enforced: boolean;
  inputPreview?: string;
  mode: PolicyMode;
  reason?: string;
  toolName: string;
}): string {
  const action =
    input.decision === "denied" && !input.enforced
      ? "would deny"
      : input.decision;
  const details = [
    input.action ? `action ${input.action}` : undefined,
    input.inputPreview ? `input ${input.inputPreview}` : undefined,
  ]
    .filter(Boolean)
    .join(", ");
  const message = `Agent policy ${action} ${input.toolName} (${input.mode})${details ? `: ${details}` : ""}`;

  return input.reason ? `${message}: ${input.reason}` : message;
}

export function policyInputForTool(
  toolName: string,
  input: unknown,
  workspaces: ResolvedWorkspace[],
  options: {
    mcpIdsByName?: ReadonlyMap<string, string>;
    sandboxes?: ResolvedAgentSandbox[];
  } = {},
): Pick<
  PolicyDecisionInput,
  | "action"
  | "toolName"
  | "mcpId"
  | "workspaceId"
  | "workspaceName"
  | "filePath"
  | "skillPath"
  | "subagentId"
  | "sandboxPermissionMode"
  | "tool"
> {
  const record =
    input && typeof input === "object"
      ? (input as Record<string, unknown>)
      : {};
  const sandboxTarget = bashSandboxTarget(record.sandbox);
  // bash on an agent sandbox touches no workspace, so no workspace rule may authorize it.
  const workspaceTarget =
    typeof record.workspace === "string" ? record.workspace : undefined;
  const onAgentSandbox =
    toolName === "bash" &&
    targetsAgentSandbox(
      { workspaces: workspaces, sandboxes: options.sandboxes },
      { workspace: workspaceTarget, sandbox: sandboxTarget },
    );
  const workspace = onAgentSandbox
    ? undefined
    : resolveWorkspaceForPolicy(workspaces, workspaceTarget);
  const picked = onAgentSandbox
    ? sandboxTarget === undefined
      ? options.sandboxes?.[0]
      : options.sandboxes?.find(
          (entry): boolean => entry.name === sandboxTarget,
        )
    : undefined;
  const searches = toolName === "grep" || toolName === "glob";
  const rawPath = searches ? record.path : record.file_path;
  const filePath =
    typeof rawPath === "string"
      ? policyFilePath(rawPath, searches)
      : searches
        ? ""
        : undefined;
  const base = {
    toolName: toolName,
    ...(options.mcpIdsByName?.get(toolName)
      ? { mcpId: options.mcpIdsByName.get(toolName)! }
      : {}),
    tool: toolContextForPolicy(input),
    ...(workspace
      ? {
          workspaceId: workspace.workspaceId,
          workspaceName: workspace.name,
          sandboxPermissionMode: workspace.sandbox?.permissionMode,
        }
      : {}),
    ...(picked?.sandbox.permissionMode
      ? { sandboxPermissionMode: picked.sandbox.permissionMode }
      : {}),
    ...(filePath !== undefined ? { filePath: filePath } : {}),
    ...(searches ? { searchRoot: true } : {}),
  };

  if (toolName === "read" || toolName === "glob" || toolName === "grep")
    return { action: "workspace.read", ...base };
  if (toolName === "write" || toolName === "edit")
    return { action: "workspace.write", ...base };
  if (toolName === "memory_save" || toolName === "memory_delete") {
    const title = typeof record.title === "string" ? record.title : "";

    return {
      action: "workspace.write",
      ...base,
      filePath: `${MEMORY_DIR}/${memorySlug(title)}.md`,
    };
  }
  if (toolName === "bash") return { action: "workspace.exec", ...base };
  if (toolName === "load_skill") {
    const skillPath = typeof record.path === "string" ? record.path : undefined;

    return {
      action: "skill.load",
      ...base,
      ...(skillPath ? { skillPath: skillPath } : {}),
    };
  }
  if (toolName === "run_subagent") {
    const subagentId = Array.isArray(record.tasks)
      ? (
          record.tasks.find(
            (task) =>
              task &&
              typeof task === "object" &&
              typeof (task as { agentId?: unknown }).agentId === "string",
          ) as { agentId?: string } | undefined
        )?.agentId
      : undefined;

    return {
      action: "subagent.run",
      ...base,
      ...(subagentId ? { subagentId: subagentId } : {}),
    };
  }

  return { action: "tool.call", ...base };
}

/** Whether who is asking decides about a workspace, which a dream over old chats cannot tell. */
export async function judgesWorkspacesByCaller(
  accountId: string,
  policyIds: string[],
): Promise<boolean> {
  const documents = await loadPolicyDocuments(accountId, policyIds);

  return documents.some(
    ({ mode, rules }) =>
      mode === "enforce" &&
      rules.some(
        ({ actions, conditions, effect }) =>
          actions.some((action) => WORKSPACE_ACTIONS.has(action)) &&
          conditions?.some(({ attribute }) =>
            // A dream carries no caller, so such an allow never matches; its trigger is a guess.
            effect === "deny"
              ? CALLER_ATTRIBUTES.has(attribute.split(".")[0]!)
              : attribute === "trigger",
          ),
      ),
  );
}

function enforcingMode(documents: PolicyDocument[]): PolicyMode {
  return documents.some((document) => document.mode === "enforce")
    ? "enforce"
    : "audit";
}

function formatPolicyInputPreview(input: Record<string, unknown>): string {
  return Object.entries(input)
    .slice(0, 6)
    .map(([key, value]) => `${key}=${formatPolicyPreviewValue(value)}`)
    .join(" ")
    .slice(0, POLICY_INPUT_PREVIEW_MAX);
}

function formatPolicyPreviewValue(value: unknown): string {
  if (typeof value === "string")
    return JSON.stringify(
      value.length > 80 ? `${value.slice(0, 80)}...` : value,
    );
  if (typeof value === "number" || typeof value === "boolean")
    return String(value);
  if (Array.isArray(value)) return `[array:${value.length}]`;
  if (value && typeof value === "object") return "{object}";

  return String(value);
}

async function loadPolicyDocuments(
  accountId: string,
  policyIds: string[],
): Promise<PolicyDocument[]> {
  const requested = [...new Set(policyIds)];
  const records = await Promise.all(
    requested.map((policyId) =>
      getStorage().agentPolicies.getById(accountId, policyId),
    ),
  );
  const missing = requested.filter((_, index) => !records[index]);
  if (missing.length > 0) {
    logWarn("Policy references did not resolve", {
      accountId: accountId,
      policyIds: missing,
    });
  }

  return records.map((record) => record?.document ?? UNRESOLVED_POLICY);
}

function policyClient(): PolicyClient {
  const opaToken = optionalEnv("OPA_API_TOKEN");

  return withEvaluationDeadline(
    httpPolicyClient({
      url: optionalEnv("OPA_BASE_URL") ?? "http://127.0.0.1:8181",
      ...(opaToken ? { headers: { authorization: `Bearer ${opaToken}` } } : {}),
    }),
    OPA_EVALUATE_TIMEOUT_MS,
  );
}

// A search root ends in `/` so `secrets/` matches it; the root is "", every prefix's ancestor.
// A traversal stays raw: the SDK calls toInput outside its try, so this must not throw.
function policyFilePath(rawPath: string, searchRoot: boolean): string {
  try {
    const path = toWorkspaceRelative(rawPath);
    if (!searchRoot) return path;

    return path === "." ? "" : `${path}/`;
  } catch {
    return rawPath;
  }
}

function resolveWorkspaceForPolicy(
  workspaces: ResolvedWorkspace[],
  workspaceName: string | undefined,
): ResolvedWorkspace | undefined {
  try {
    return resolveWorkspace(workspaces, workspaceName);
  } catch (error) {
    logDebug("Policy workspace resolution failed", {
      workspaceName: workspaceName,
      error: error instanceof Error ? error.message : String(error),
    });

    return undefined;
  }
}

function sanitizePolicyToolInput(
  value: unknown,
  depth = 0,
): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const result = sanitizePolicyValue(value, depth);

  return result && typeof result === "object" && !Array.isArray(result)
    ? (result as Record<string, unknown>)
    : undefined;
}

function sanitizePolicyValue(value: unknown, depth: number): unknown {
  if (value == null || typeof value === "number" || typeof value === "boolean")
    return value;
  if (typeof value === "string") return truncatePolicyString(value);
  if (Array.isArray(value)) {
    if (depth >= POLICY_INPUT_MAX_DEPTH) return `[array:${value.length}]`;

    return value
      .slice(0, POLICY_INPUT_MAX_ARRAY)
      .map((entry) => sanitizePolicyValue(entry, depth + 1));
  }
  if (typeof value === "object") {
    if (depth >= POLICY_INPUT_MAX_DEPTH) return "[object]";
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(
      value as Record<string, unknown>,
    )) {
      output[key] = isSecretName(key)
        ? POLICY_REDACTED_VALUE
        : sanitizePolicyValue(entry, depth + 1);
    }

    return output;
  }

  return toLifecycleValue(value);
}

function toolContextForPolicy(
  input: unknown,
): NonNullable<PolicyDecisionInput["tool"]> {
  const sanitizedInput = sanitizePolicyToolInput(input);

  return {
    ...(sanitizedInput ? { input: sanitizedInput } : {}),
    ...(sanitizedInput
      ? { inputKeys: Object.keys(sanitizedInput).sort() }
      : {}),
    ...(sanitizedInput
      ? { inputPreview: formatPolicyInputPreview(sanitizedInput) }
      : {}),
  };
}

function truncatePolicyString(value: string): string {
  return value.length > POLICY_INPUT_MAX_STRING
    ? `${value.slice(0, POLICY_INPUT_MAX_STRING)}...`
    : value;
}

function withEvaluationDeadline(
  client: PolicyClient,
  timeoutMs: number,
): PolicyClient {
  return {
    evaluate: async <TInput, TResult>(
      path: string,
      input: TInput,
    ): Promise<TResult> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          client.evaluate<TInput, TResult>(path, input),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () =>
                reject(
                  new Error(`OPA evaluation timed out after ${timeoutMs}ms`),
                ),
              timeoutMs,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

function approvalDecision(
  status: ToolApprovalStatus,
): Exclude<ToolApprovalStatus, object> {
  return typeof status === "object" ? status.type : status;
}

// A provider tool standing in for a sandbox tool is judged as the call it makes.
function asSandboxToolCall(
  event: Parameters<RuntimeToolApproval>[0],
  standIns: ReadonlyMap<string, SandboxStandIn> | undefined,
): Parameters<RuntimeToolApproval>[0] {
  const standIn = standIns?.get(event.toolCall.toolName);
  if (!standIn) return event;
  const call = standIn.toSandboxCall(event.toolCall.input);

  return {
    ...event,
    toolCall: {
      ...event.toolCall,
      toolName: call.toolName,
      input: call.input,
    },
  };
}
