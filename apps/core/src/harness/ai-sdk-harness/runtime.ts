import {
  HarnessAgent,
  type HarnessAgentAdapter,
  type HarnessAgentPermissionMode,
  type HarnessAgentSkill,
  type HarnessAgentToolApprovalConfiguration,
  type HarnessDiagnostic,
} from "@ai-sdk/harness/agent";
import type { ToolSet } from "ai";
import type {
  AgentConfig,
  AgentHarnessDebugConfig,
} from "../../shared/domain/agent-config.ts";
import { logDebug, logError, logInfo, logWarn } from "../../shared/log.ts";
import type { HarnessEntryLog } from "../session.ts";
import type { SandboxUsage } from "../sandbox/live-status.ts";
import type { SandboxExecutorConfig } from "../sandbox/types.ts";
import type { SandboxRunMetadata } from "../../shared/sandbox-sizes.ts";
import {
  createAiSdkHarnessAdapter,
  createConfiguredAiSdkHarnessAdapter,
  type AiSdkHarnessSettings,
  type AiSdkHarnessType,
} from "./adapters/index.ts";
import { requireHarnessModelId } from "./provider.ts";
import {
  createAiSdkHarnessSandbox,
  requireAiSdkHarnessCompute,
  type AiSdkHarnessCompute,
  type AiSdkHarnessSandbox,
} from "./sandbox.ts";

// The harness pauses on this builtin for a `pendingToolResults` answer core never sends;
// core asks through its own `ask_questions` tool instead.
const HARNESS_QUESTION_TOOL_NAME = "askUserQuestions";

interface HarnessAgentCommonOptions {
  activeTools?: string[];
  adapter: HarnessAgentAdapter;
  bridgePort?: number;
  debug?: AgentHarnessDebugConfig;
  id?: string;
  inactiveTools?: string[];
  instructions?: string;
  metadata?: SandboxRunMetadata;
  model?: string;
  onUsage?: (usage: SandboxUsage) => void;
  permissionMode?: HarnessAgentPermissionMode;
  reservationKey: string;
  shared?: boolean;
  skills?: ReadonlyArray<HarnessAgentSkill>;
  toolApproval?: HarnessAgentToolApprovalConfiguration;
  tools?: ToolSet;
  type: AiSdkHarnessType;
}

type HarnessToolFiltering =
  | { activeTools: string[]; inactiveTools?: never }
  | { activeTools?: never; inactiveTools: string[] }
  | { activeTools?: never; inactiveTools?: never };

export interface WorkdirHarnessAgentOptions extends Omit<
  HarnessAgentCommonOptions,
  "adapter"
> {
  compute: SandboxExecutorConfig & {
    provider: "sandbox";
    persistent: true;
  };
  harnessSettings?: AiSdkHarnessSettings;
}

export interface MicrovmHarnessAgentOptions extends Omit<
  HarnessAgentCommonOptions,
  "adapter"
> {
  compute: SandboxExecutorConfig & {
    provider: "lambda";
    persistent: true;
  };
  harnessSettings?: AiSdkHarnessSettings;
}

export interface AiSdkHarnessRuntime {
  agent: HarnessAgent;
  bridgePort: number;
  reservationKey: string;
  sandbox: AiSdkHarnessSandbox["sandbox"];
}

export interface ConfiguredHarnessAgentOptions {
  agentConfig: AgentConfig;
  compute: SandboxExecutorConfig;
  id?: string;
  instructions: string;
  metadata?: SandboxRunMetadata;
  onUsage?: (usage: SandboxUsage) => void;
  reservationKey: string;
  session?: HarnessEntryLog;
  /** Other conversations reserve the same machine, so a session ending leaves it running. */
  shared?: boolean;
  skills?: ReadonlyArray<HarnessAgentSkill>;
  toolApproval?: HarnessAgentToolApprovalConfiguration;
  tools: ToolSet;
}

export function createConfiguredHarnessAgent(
  options: ConfiguredHarnessAgentOptions,
): AiSdkHarnessRuntime {
  const harness = options.agentConfig.harness;
  if (!harness) {
    throw new Error("config.harness is required");
  }
  const compute = requireAiSdkHarnessCompute(options.compute);
  const model = requireHarnessModelId(options.agentConfig);
  const common = {
    ...resolveHarnessToolFiltering(options.agentConfig),
    adapter: createConfiguredAiSdkHarnessAdapter(
      options.agentConfig,
      options.session,
    ),
    debug: harness.debug,
    id: options.id,
    instructions: options.instructions,
    metadata: options.metadata,
    model: model,
    onUsage: options.onUsage,
    permissionMode: harness.permissionMode,
    reservationKey: options.reservationKey,
    shared: options.shared,
    skills: options.skills,
    toolApproval: options.toolApproval,
    tools: options.tools,
    type: harness.type,
  };

  return createHarnessRuntime({
    ...common,
    compute: compute,
  });
}

export function createMicrovmHarnessAgent(
  options: MicrovmHarnessAgentOptions,
): AiSdkHarnessRuntime {
  return createHarnessRuntime({
    ...options,
    adapter: createAiSdkHarnessAdapter(options.type, options.harnessSettings),
  });
}

export function createWorkdirHarnessAgent(
  options: WorkdirHarnessAgentOptions,
): AiSdkHarnessRuntime {
  return createHarnessRuntime({
    ...options,
    adapter: createAiSdkHarnessAdapter(options.type, options.harnessSettings),
  });
}

function createHarnessAgent(options: HarnessAgentCommonOptions): HarnessAgent {
  if (
    options.type === "codex" &&
    options.permissionMode !== undefined &&
    options.permissionMode !== "allow-all"
  ) {
    throw new Error("Codex Harness requires permissionMode allow-all");
  }
  const tools = withoutHarnessBuiltinTools(
    options.tools ?? {},
    options.adapter,
  );
  const filtering = withoutHarnessQuestionPrompt(options);

  const settings = {
    harness: options.adapter,
    ...(options.debug !== undefined ? { debug: options.debug } : {}),
    ...(options.id !== undefined ? { id: options.id } : {}),
    ...(options.instructions !== undefined
      ? { instructions: options.instructions }
      : {}),
    ...(options.model !== undefined ? { model: options.model } : {}),
    onLog: logHarnessDiagnostic,
    ...(options.permissionMode !== undefined
      ? { permissionMode: options.permissionMode }
      : {}),
    ...(options.skills !== undefined ? { skills: options.skills } : {}),
    ...(options.toolApproval !== undefined
      ? { toolApproval: options.toolApproval }
      : {}),
    telemetry: {
      functionId: `harness.${options.type}`,
      recordInputs: false,
      recordOutputs: false,
    },
    tools: tools,
  };
  if (filtering.activeTools !== undefined) {
    return new HarnessAgent<HarnessAgentAdapter, ToolSet>({
      ...settings,
      activeTools: filtering.activeTools,
    });
  }
  if (filtering.inactiveTools !== undefined) {
    return new HarnessAgent<HarnessAgentAdapter, ToolSet>({
      ...settings,
      inactiveTools: filtering.inactiveTools,
    });
  }

  return new HarnessAgent<HarnessAgentAdapter, ToolSet>(settings);
}

function createHarnessRuntime(
  options: HarnessAgentCommonOptions & {
    compute: AiSdkHarnessCompute;
  },
): AiSdkHarnessRuntime {
  const provisioned = createAiSdkHarnessSandbox({
    bridgePort: options.bridgePort,
    compute: options.compute,
    metadata: options.metadata,
    onUsage: options.onUsage,
    reservationKey: options.reservationKey,
    shared: options.shared,
    type: options.type,
  });
  const agent = createHarnessAgent(options);

  return {
    agent: agent,
    bridgePort: provisioned.bridgePort,
    reservationKey: provisioned.reservationKey,
    sandbox: provisioned.sandbox,
  };
}

function logHarnessDiagnostic(diagnostic: HarnessDiagnostic): void {
  const data = {
    eventType: "harness.diagnostic",
    attrs: diagnostic.attrs,
    error: diagnostic.error,
    harnessDiagnosticKind: diagnostic.kind,
    sessionId: diagnostic.sessionId,
    source: diagnostic.source,
    stream: diagnostic.stream,
    subsystem: diagnostic.subsystem,
  };
  if (diagnostic.level === "error") {
    logError(diagnostic.message, data);
  } else if (diagnostic.level === "warn") {
    logWarn(diagnostic.message, data);
  } else if (diagnostic.level === "info") {
    logInfo(diagnostic.message, data);
  } else {
    logDebug(diagnostic.message, data);
  }
}

// A run's tool limits reach the harness builtins too; hooks and approvals cannot gate them.
function resolveHarnessToolFiltering(
  agentConfig: AgentConfig,
): HarnessToolFiltering {
  const limits = agentConfig.runTools;
  if (limits?.requireHook?.length || limits?.needsApproval?.length)
    throw new Error(
      "A harness agent cannot take requireHook or needsApproval run limits",
    );
  const denied = new Set([
    ...(agentConfig.denyTools ?? []),
    ...(limits?.denyTools ?? []),
  ]);
  const configured = agentConfig.harness?.activeTools;
  const activeTools =
    configured && limits?.activeTools
      ? configured.filter((name) => limits.activeTools?.includes(name))
      : (configured ?? limits?.activeTools);
  if (activeTools) {
    return {
      activeTools: activeTools.filter((toolName) => !denied.has(toolName)),
    };
  }
  const inactiveTools = [
    ...(agentConfig.harness?.inactiveTools ?? []),
    ...denied,
  ];

  return inactiveTools.length > 0
    ? { inactiveTools: [...new Set(inactiveTools)] }
    : {};
}

function withoutHarnessBuiltinTools(
  tools: ToolSet,
  harness: HarnessAgentAdapter,
): ToolSet {
  const builtinNames = new Set(Object.keys(harness.builtinTools));

  return Object.fromEntries(
    Object.entries(tools).filter(([name]) => !builtinNames.has(name)),
  );
}

function withoutHarnessQuestionPrompt(
  options: HarnessAgentCommonOptions,
): HarnessToolFiltering {
  if (options.activeTools !== undefined) {
    return {
      activeTools: options.activeTools.filter(
        (name) => name !== HARNESS_QUESTION_TOOL_NAME,
      ),
    };
  }
  if (!(HARNESS_QUESTION_TOOL_NAME in options.adapter.builtinTools)) {
    return options.inactiveTools !== undefined
      ? { inactiveTools: options.inactiveTools }
      : {};
  }

  return {
    inactiveTools: [
      ...new Set([
        ...(options.inactiveTools ?? []),
        HARNESS_QUESTION_TOOL_NAME,
      ]),
    ],
  };
}
