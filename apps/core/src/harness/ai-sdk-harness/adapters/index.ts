import type { ClaudeCodeHarnessSettings } from "@ai-sdk/harness-claude-code";
import type { CodexHarnessSettings } from "@ai-sdk/harness-codex";
import type { DeepAgentsHarnessSettings } from "@ai-sdk/harness-deepagents";
import type { OpenCodeHarnessSettings } from "@ai-sdk/harness-opencode";
import type { PiHarnessSettings } from "@ai-sdk/harness-pi";
import type {
  HarnessAgentAdapter,
  HarnessAgentSettings,
} from "@ai-sdk/harness/agent";
import type {
  AgentConfig,
  AgentHarnessConfig,
} from "../../../shared/domain/agent-config.ts";
import {
  CLAUDE_CODE_HARNESS_VERSION,
  createClaudeCodeAdapter,
  createConfiguredClaudeCode,
} from "./claude-code.ts";
import {
  CODEX_HARNESS_VERSION,
  createCodexAdapter,
  createConfiguredCodex,
} from "./codex.ts";
import {
  DEEPAGENTS_HARNESS_VERSION,
  createConfiguredDeepAgents,
  createDeepAgentsAdapter,
} from "./deepagents.ts";
import {
  OPENCODE_HARNESS_VERSION,
  createConfiguredOpenCode,
  createOpenCodeAdapter,
} from "./opencode.ts";
import {
  PI_HARNESS_VERSION,
  createConfiguredPi,
  createPiAdapter,
} from "./pi.ts";

export type AiSdkHarnessType = AgentHarnessConfig["type"];
export type AiSdkHarnessSettings =
  | ClaudeCodeHarnessSettings
  | CodexHarnessSettings
  | DeepAgentsHarnessSettings
  | OpenCodeHarnessSettings
  | PiHarnessSettings;
// "checkpoint" is how a harness-v2 adapter parks; the other two are harness-v1 calls.
export type AiSdkHarnessSessionParking = "checkpoint" | "detach" | "stop";

/** An adapter with the agent settings only a harness-v2 one takes. */
export interface ConfiguredHarness {
  adapter: HarnessAgentAdapter;
  agentSettings?: Pick<
    HarnessAgentSettings,
    "auth" | "model" | "reasoning" | "sandboxConfig" | "stopWhen"
  >;
}

const HARNESS_VERSIONS: Record<AiSdkHarnessType, string> = {
  "claude-code": CLAUDE_CODE_HARNESS_VERSION,
  codex: CODEX_HARNESS_VERSION,
  deepagents: DEEPAGENTS_HARNESS_VERSION,
  opencode: OPENCODE_HARNESS_VERSION,
  pi: PI_HARNESS_VERSION,
};
const HARNESS_SESSION_PARKING: Record<
  AiSdkHarnessType,
  AiSdkHarnessSessionParking
> = {
  "claude-code": "checkpoint",
  codex: "checkpoint",
  deepagents: "detach",
  opencode: "stop",
  pi: "checkpoint",
};

// Every bridge but Pi's binds one fixed port per machine, so two conversations cannot share one.
const HARNESS_SHARES_SANDBOX: Record<AiSdkHarnessType, boolean> = {
  "claude-code": false,
  codex: false,
  deepagents: false,
  opencode: false,
  pi: true,
};

const HARNESS_MID_TURN_STEERING: Record<AiSdkHarnessType, boolean> = {
  "claude-code": true,
  codex: true,
  deepagents: false,
  opencode: true,
  pi: true,
};

// Pi hands text and images over apart, so its prompt must carry every text part first.
const HARNESS_TEXT_BEFORE_IMAGES: Record<AiSdkHarnessType, boolean> = {
  "claude-code": false,
  codex: false,
  deepagents: false,
  opencode: false,
  pi: true,
};

export function createAiSdkHarnessAdapter(
  type: AiSdkHarnessType,
  settings?: AiSdkHarnessSettings,
): HarnessAgentAdapter {
  if (type === "claude-code") {
    return createClaudeCodeAdapter(
      settings as ClaudeCodeHarnessSettings | undefined,
    );
  }
  if (type === "codex") {
    return createCodexAdapter(settings as CodexHarnessSettings | undefined);
  }
  if (type === "deepagents") {
    return createDeepAgentsAdapter(
      settings as DeepAgentsHarnessSettings | undefined,
    );
  }
  if (type === "opencode") {
    return createOpenCodeAdapter(
      settings as OpenCodeHarnessSettings | undefined,
    );
  }

  return createPiAdapter(settings as PiHarnessSettings | undefined);
}

export function createConfiguredAiSdkHarness(
  agentConfig: AgentConfig,
): ConfiguredHarness {
  const type = agentConfig.harness?.type;
  if (!type) {
    throw new Error("config.harness is required");
  }
  if (type === "claude-code") {
    return createConfiguredClaudeCode(agentConfig);
  }
  if (type === "codex") {
    return createConfiguredCodex(agentConfig);
  }
  if (type === "deepagents") {
    return createConfiguredDeepAgents(agentConfig);
  }
  if (type === "opencode") {
    return createConfiguredOpenCode(agentConfig);
  }

  return createConfiguredPi(agentConfig);
}

export function harnessAdapterVersion(type: AiSdkHarnessType): string {
  return HARNESS_VERSIONS[type];
}

export function harnessSteersMidTurn(type: AiSdkHarnessType): boolean {
  return HARNESS_MID_TURN_STEERING[type];
}

export function harnessSessionParking(
  type: AiSdkHarnessType,
): AiSdkHarnessSessionParking {
  return HARNESS_SESSION_PARKING[type];
}

export function harnessSharesSandbox(type: AiSdkHarnessType): boolean {
  return HARNESS_SHARES_SANDBOX[type];
}

export function harnessTextBeforeImages(type: AiSdkHarnessType): boolean {
  return HARNESS_TEXT_BEFORE_IMAGES[type];
}
