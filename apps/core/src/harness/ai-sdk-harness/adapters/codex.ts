import {
  VERSION,
  createCodex,
  type CodexHarnessSettings,
} from "@ai-sdk/harness-codex";
import type { HarnessAgentAdapter } from "@ai-sdk/harness/agent";
import type { AgentConfig } from "../../../shared/domain/agent-config.ts";
import {
  harnessAuth,
  harnessEffort,
  requireHarnessProviderName,
  requireHarnessProviderSettings,
  resolveGatewayAuthEnv,
  resolveOpenAiAuthEnv,
  warnReasoningChanged,
} from "../provider.ts";
import type { ConfiguredHarness } from "./index.ts";

export const CODEX_HARNESS_VERSION = VERSION;

export function createCodexAdapter(
  settings?: CodexHarnessSettings,
): HarnessAgentAdapter {
  return createCodex(settings);
}

export function createConfiguredCodex(
  agentConfig: AgentConfig,
): ConfiguredHarness {
  const providerName = requireHarnessProviderName(agentConfig);
  if (
    providerName !== "custom" &&
    providerName !== "openai" &&
    providerName !== "vercel"
  ) {
    throw new Error(
      "config.harness.type codex requires the custom, openai, or vercel model provider",
    );
  }
  const provider = requireHarnessProviderSettings(agentConfig, providerName);
  // Codex takes no organization header, so a run would bill the key's default one.
  if (provider.organization || provider.project) {
    throw new Error(
      `config.provider.${providerName}.organization and project are not supported by the codex harness; use a key that belongs to the project`,
    );
  }
  const reasoning = harnessEffort(agentConfig.model?.reasoning);
  warnReasoningChanged(agentConfig, reasoning);

  return {
    adapter: createCodex({ webSearch: agentConfig.harness!.webSearch }),
    agentSettings: {
      // To codex, `custom` is `openai`: a key and an optional base URL.
      auth:
        providerName === "vercel"
          ? harnessAuth("vercel", resolveGatewayAuthEnv(provider))
          : harnessAuth("openai", resolveOpenAiAuthEnv(provider)),
      reasoning: reasoning,
      sandboxConfig: {
        trustPolicy: {
          workDirAgentInstructions: true,
          workDirAgentSkills: true,
        },
      },
    },
  };
}
