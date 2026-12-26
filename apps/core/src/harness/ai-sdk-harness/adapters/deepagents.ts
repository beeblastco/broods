import {
  VERSION,
  createDeepAgents,
  type DeepAgentsHarnessSettings,
} from "@ai-sdk/harness-deepagents";
import type { HarnessAgentAdapter } from "@ai-sdk/harness/agent";
import {
  configuredMaxTurn,
  type AgentConfig,
} from "../../../shared/domain/agent-config.ts";
import {
  anthropicHarnessReasoning,
  requireHarnessProviderName,
  requireHarnessProviderSettings,
  resolveAnthropicOrVercelAuthEnv,
} from "../provider.ts";
import type { ConfiguredHarness } from "./index.ts";

export const DEEPAGENTS_HARNESS_VERSION = VERSION;

export function createConfiguredDeepAgents(
  agentConfig: AgentConfig,
): ConfiguredHarness {
  const harness = agentConfig.harness!;
  const providerName = requireHarnessProviderName(agentConfig);
  if (providerName !== "anthropic" && providerName !== "vercel") {
    throw new Error(
      "config.harness.type deepagents requires the anthropic or vercel model provider",
    );
  }
  const provider = requireHarnessProviderSettings(agentConfig, providerName);

  return {
    adapter: createDeepAgents({
      ...anthropicHarnessReasoning(agentConfig),
      auth: resolveAnthropicOrVercelAuthEnv(providerName, provider),
      recursionLimit: configuredMaxTurn(agentConfig),
      startupTimeoutMs: harness.startupTimeoutMs,
    }),
  };
}

export function createDeepAgentsAdapter(
  settings?: DeepAgentsHarnessSettings,
): HarnessAgentAdapter {
  return createDeepAgents(settings);
}
