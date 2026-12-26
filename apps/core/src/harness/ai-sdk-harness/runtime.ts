import {
  HarnessAgent,
  type BuiltinToolApprovalPolicy,
  type HarnessAgentAdapter,
  type HarnessAgentPermissionMode,
  type HarnessAgentSettings,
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
import type { SandboxUsage } from "../sandbox/live-status.ts";
import type { SandboxExecutorConfig } from "../sandbox/types.ts";
import type { SandboxRunMetadata } from "../../shared/sandbox-sizes.ts";
import {
  createAiSdkHarnessAdapter,
  createConfiguredAiSdkHarness,
  type AiSdkHarnessSettings,
  type AiSdkHarnessType,
  type ConfiguredHarness,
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

const WORKDIR_FILES = "$WORKDIR/**" as const;

/** The callbacks a run hangs on its agent: a harness-v2 `stream()` call takes none. */
export type HarnessStepCallbacks = Pick<
  HarnessAgentSettings,
  "onStepEnd" | "onStepStart" | "onToolExecutionEnd" | "onToolExecutionStart"
>;

interface HarnessAgentCommonOptions extends ConfiguredHarness {
  activeTools?: string[];
  bridgePort?: number;
  callbacks?: HarnessStepCallbacks;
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

type HarnessV2Settings = NonNullable<ConfiguredHarness["agentSettings"]> &
  Pick<HarnessAgentSettings, "builtinToolApprovalPolicy" | "getSandboxSession">;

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
  callbacks?: HarnessStepCallbacks;
  compute: SandboxExecutorConfig;
  id?: string;
  instructions: string;
  metadata?: SandboxRunMetadata;
  onUsage?: (usage: SandboxUsage) => void;
  reservationKey: string;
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
  const { adapter, agentSettings } = createConfiguredAiSdkHarness(
    options.agentConfig,
  );
  const common = {
    ...resolveHarnessToolFiltering(options.agentConfig),
    adapter: adapter,
    agentSettings: agentSettings,
    callbacks: options.callbacks,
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

  const isV2 = options.adapter.specificationVersion === "harness-v2";
  const settings = {
    harness: options.adapter,
    ...options.callbacks,
    ...(options.debug !== undefined ? { debug: options.debug } : {}),
    ...(options.id !== undefined ? { id: options.id } : {}),
    ...(options.instructions !== undefined
      ? { instructions: options.instructions }
      : {}),
    ...(options.model !== undefined ? { model: options.model } : {}),
    // Harness-v2 warns on every use of it, so there only an agent with `debug` pays for that.
    ...(isV2 && options.debug === undefined
      ? {}
      : { onLog: logHarnessDiagnostic }),
    ...(isV2
      ? harnessV2Settings(options)
      : options.permissionMode !== undefined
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
    harnessV2: options.adapter.specificationVersion === "harness-v2",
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

// Harness-v2 names what each permission mode lets a builtin do without asking.
function builtinToolApprovalPolicy(
  permissionMode: HarnessAgentPermissionMode | undefined,
): BuiltinToolApprovalPolicy {
  if (permissionMode === undefined || permissionMode === "allow-all") {
    return { status: "approved" };
  }
  const reads = {
    status: "user-approval" as const,
    rules: [{ path: WORKDIR_FILES, status: "approved" as const }],
  };
  if (permissionMode === "allow-reads") {
    return { status: "user-approval", overrides: { fileReads: reads } };
  }

  return {
    status: "user-approval",
    overrides: {
      fileReads: reads,
      // The last match decides, so an agent never edits its own instructions unasked.
      fileEdits: {
        status: "user-approval",
        rules: [
          ...reads.rules,
          { path: "/**/AGENTS.md", status: "user-approval" },
          { path: "/**/.agents/**", status: "user-approval" },
        ],
      },
    },
  };
}

function harnessV2Settings(
  options: HarnessAgentCommonOptions,
): HarnessV2Settings {
  return {
    ...options.agentSettings,
    builtinToolApprovalPolicy: builtinToolApprovalPolicy(
      options.permissionMode,
    ),
    // Core opens every session on a sandbox it already holds, so nothing is left to resolve.
    getSandboxSession: async ({ sandboxId }): Promise<never> => {
      throw new Error(`Harness sandbox ${sandboxId} is not open`);
    },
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
    ...(agentConfig.harness?.inactiveTools ?? []),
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

  return denied.size > 0 ? { inactiveTools: [...denied] } : {};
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
