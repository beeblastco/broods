import { VERSION, createPi, type PiHarnessSettings } from "@ai-sdk/harness-pi";
import type { HarnessAgentAdapter } from "@ai-sdk/harness/agent";
import type { Provider } from "@earendil-works/pi-ai";
import { basetenProvider } from "@earendil-works/pi-ai/providers/baseten";
import { cerebrasProvider } from "@earendil-works/pi-ai/providers/cerebras";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import { fireworksProvider } from "@earendil-works/pi-ai/providers/fireworks";
import { huggingfaceProvider } from "@earendil-works/pi-ai/providers/huggingface";
import { minimaxProvider } from "@earendil-works/pi-ai/providers/minimax";
import { moonshotaiProvider } from "@earendil-works/pi-ai/providers/moonshotai";
import { zaiProvider } from "@earendil-works/pi-ai/providers/zai";
import type { AgentConfig } from "../../../shared/domain/agent-config.ts";
import {
  harnessAuth,
  requireHarnessModelId,
  requireHarnessProviderName,
  requireHarnessProviderSettings,
  resolveGatewayAuthEnv,
  resolveHarnessProviderBaseUrl,
} from "../provider.ts";
import type { ConfiguredHarness } from "./index.ts";

export const PI_HARNESS_VERSION = VERSION;

// The providers the adapter signs in to itself, by the env prefix it reads.
const DIRECT_PROVIDER_PREFIXES: Record<string, string> = {
  anthropic: "ANTHROPIC",
  google: "GEMINI",
  groq: "GROQ",
  mistral: "MISTRAL",
  openai: "OPENAI",
  openrouter: "OPENROUTER",
  xai: "XAI",
};
// The rest of Pi's catalog that Broods has a provider for, handed over with its models.
const CATALOG_PROVIDERS: Record<string, () => Provider> = {
  baseten: basetenProvider,
  cerebras: cerebrasProvider,
  deepseek: deepseekProvider,
  fireworks: fireworksProvider,
  huggingface: huggingfaceProvider,
  minimax: minimaxProvider,
  moonshotai: moonshotaiProvider,
  zai: zaiProvider,
};
// Pi ignores the repo's AGENTS.md and skills unless told to trust them.
const SANDBOX_CONFIG = {
  trustPolicy: { workDirAgentInstructions: true, workDirAgentSkills: true },
};

export function createConfiguredPi(
  agentConfig: AgentConfig,
): ConfiguredHarness {
  const providerName = requireHarnessProviderName(agentConfig);
  const provider = requireHarnessProviderSettings(agentConfig, providerName);
  const baseUrl = resolveHarnessProviderBaseUrl(provider);
  const reasoning = agentConfig.model?.reasoning;
  if (providerName === "vercel") {
    return {
      adapter: createPi(),
      agentSettings: {
        auth: harnessAuth("vercel", resolveGatewayAuthEnv(provider)),
        reasoning: reasoning,
        sandboxConfig: SANDBOX_CONFIG,
      },
    };
  }
  const prefix = DIRECT_PROVIDER_PREFIXES[providerName];
  if (prefix) {
    return {
      adapter: createPi(),
      agentSettings: {
        auth: harnessAuth(providerName, {
          [`${prefix}_API_KEY`]: provider.apiKey!,
          ...(baseUrl ? { [`${prefix}_BASE_URL`]: baseUrl } : {}),
        }),
        reasoning: reasoning,
        sandboxConfig: SANDBOX_CONFIG,
      },
    };
  }
  const catalog = CATALOG_PROVIDERS[providerName]?.();
  if (!catalog) {
    throw new Error(
      `config.harness.type pi does not support the ${providerName} model provider`,
    );
  }

  return {
    adapter: createPi({
      providers: {
        [providerName]: {
          apiKey: provider.apiKey,
          baseUrl: baseUrl ?? catalog.baseUrl,
          models: [...catalog.getModels()],
        },
      },
    }),
    agentSettings: {
      // The adapter wants a signed-in provider of its own; the scoped model id never reaches it.
      auth: harnessAuth("openai", { OPENAI_API_KEY: "unused" }),
      model: `${providerName}/${requireHarnessModelId(agentConfig)}`,
      reasoning: reasoning,
      sandboxConfig: SANDBOX_CONFIG,
    },
  };
}

export function createPiAdapter(
  settings?: PiHarnessSettings,
): HarnessAgentAdapter {
  return createPi(settings);
}
