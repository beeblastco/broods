import {
  VERSION,
  createClaudeCode,
  type ClaudeCodeHarnessSettings,
} from "@ai-sdk/harness-claude-code";
import type { HarnessAgentAdapter } from "@ai-sdk/harness/agent";
import { isStepCount } from "ai";
import {
  configuredMaxTurn,
  type AgentConfig,
} from "../../../shared/domain/agent-config.ts";
import {
  anthropicHarnessReasoning,
  harnessAuth,
  requireHarnessProviderName,
  requireHarnessProviderSettings,
  resolveAnthropicOrVercelAuthEnv,
} from "../provider.ts";
import type { ConfiguredHarness } from "./index.ts";

export const CLAUDE_CODE_HARNESS_VERSION = VERSION;

export function createClaudeCodeAdapter(
  settings?: ClaudeCodeHarnessSettings,
): HarnessAgentAdapter {
  return createClaudeCode(settings);
}

export function createConfiguredClaudeCode(
  agentConfig: AgentConfig,
): ConfiguredHarness {
  const providerName = requireHarnessProviderName(agentConfig);
  if (providerName !== "anthropic" && providerName !== "vercel") {
    throw new Error(
      "config.harness.type claude-code requires the anthropic or vercel model provider",
    );
  }
  const provider = requireHarnessProviderSettings(agentConfig, providerName);
  const maxTurn = configuredMaxTurn(agentConfig);

  return {
    adapter: createClaudeCode(),
    agentSettings: {
      auth: harnessAuth(
        providerName,
        resolveAnthropicOrVercelAuthEnv(providerName, provider),
      ),
      reasoning: anthropicHarnessReasoning(agentConfig).effort,
      ...(maxTurn === undefined ? {} : { stopWhen: isStepCount(maxTurn) }),
    },
  };
}
