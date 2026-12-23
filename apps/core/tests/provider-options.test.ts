import { describe, expect, spyOn, test } from "bun:test";
import { generateText } from "ai";
import {
  cacheBreakpointFromProviderOptions,
  modelSettingsFromModelConfig,
  providerOptionsFromModelConfig,
  resolveConfiguredModel,
} from "../src/harness/provider.ts";
import type { AgentConfig } from "../src/shared/domain/agent-config.ts";
import {
  compatibleEndpoint,
  type ChatRequest,
} from "./helpers/compatible-endpoint.ts";

const CONVERSATION_KEY = "channel:acct:chat";

async function requestBody(modelId: string): Promise<ChatRequest | undefined> {
  const config: AgentConfig = {
    model: { provider: "custom", modelId: modelId },
  };
  const { bodies, chat } = compatibleEndpoint(modelId);
  const providerOptions = providerOptionsFromModelConfig(
    config,
    CONVERSATION_KEY,
  );
  await chat.doGenerate({
    prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    ...(providerOptions ? { providerOptions: providerOptions } : {}),
  });

  return bodies[0];
}

async function claudeRequestBody(
  provider: "anthropic" | "bedrock",
  modelId: string,
): Promise<unknown> {
  const config: AgentConfig = {
    provider: { [provider]: { apiKey: "key", region: "us-east-1" } },
    model: { provider: provider, modelId: modelId, reasoning: "none" },
  };
  const refused = Object.assign(
    async (): Promise<Response> => Response.json({}, { status: 400 }),
    { preconnect: fetch.preconnect },
  );
  const sent = spyOn(globalThis, "fetch").mockImplementation(refused);
  try {
    await generateText({
      model: resolveConfiguredModel(config).model,
      ...modelSettingsFromModelConfig(config),
      prompt: "hi",
    }).catch((): void => {});

    const body = sent.mock.calls[0]?.[1]?.body;

    return typeof body === "string" ? JSON.parse(body) : undefined;
  } finally {
    sent.mockRestore();
  }
}

// Both refuse thinking off, and thinking replayed after core refreshes the system prompt.
describe("Claude 5.6 requests", () => {
  const thinking = {
    thinking: {
      type: "adaptive",
      block_binding: { prefix_mismatch_behavior: "drop_block" },
    },
    output_config: { effort: "low" },
  };

  test.each(["claude-opus-5-6", "claude-sonnet-5-6"])(
    "%s runs reasoning none at low effort and drops stale thinking",
    async (modelId) => {
      expect(await claudeRequestBody("anthropic", modelId)).toMatchObject(
        thinking,
      );
      expect(
        await claudeRequestBody("bedrock", `global.anthropic.${modelId}`),
      ).toMatchObject({ additionalModelRequestFields: thinking });
    },
  );
});

describe("providerOptionsFromModelConfig", () => {
  test("defaults anthropic cacheControl to ephemeral", () => {
    const config: AgentConfig = {
      model: { provider: "anthropic", modelId: "claude-sonnet-5" },
    };

    expect(providerOptionsFromModelConfig(config, CONVERSATION_KEY)).toEqual({
      anthropic: { cacheControl: { type: "ephemeral" } },
    });
  });

  test("keeps an explicit anthropic cacheControl and sibling options", () => {
    const config: AgentConfig = {
      model: {
        provider: "anthropic",
        modelId: "claude-sonnet-5",
        providerOptions: {
          anthropic: {
            cacheControl: { type: "ephemeral", ttl: "1h" },
            sendReasoning: false,
          },
        },
      },
    };

    expect(providerOptionsFromModelConfig(config, CONVERSATION_KEY)).toEqual({
      anthropic: {
        cacheControl: { type: "ephemeral", ttl: "1h" },
        sendReasoning: false,
      },
    });
  });

  test("a call without a conversation gets no defaults", () => {
    const config: AgentConfig = {
      model: { provider: "anthropic", modelId: "claude-sonnet-5" },
    };

    expect(providerOptionsFromModelConfig(config)).toBeUndefined();
  });

  test("openai gets a promptCacheKey, never the anthropic default", () => {
    const config: AgentConfig = {
      model: { provider: "openai", modelId: "gpt-5.6-luna" },
    };

    const options = providerOptionsFromModelConfig(config, CONVERSATION_KEY);
    expect(options?.anthropic).toBeUndefined();
    expect(options?.openai?.promptCacheKey).toMatch(/^[0-9a-f]{32}$/);
  });

  test("a custom endpoint serving GPT gets prompt_cache_key under its name", () => {
    const config: AgentConfig = {
      model: { provider: "custom", modelId: "openai/gpt-6-luna" },
      provider: {
        custom: {
          apiKey: "k",
          base_url: "https://proxy.test/v1",
          name: "proxy",
        },
      },
    };

    const options = providerOptionsFromModelConfig(config, CONVERSATION_KEY);
    expect(options?.["proxy"]?.["prompt_cache_key"]).toMatch(/^[0-9a-f]{32}$/);
  });

  test("a custom endpoint serving Claude gets cache_control, no key", () => {
    const config: AgentConfig = {
      model: { provider: "custom", modelId: "anthropic/claude-sonnet-5" },
    };

    expect(providerOptionsFromModelConfig(config, CONVERSATION_KEY)).toEqual({
      openaiCompatible: { cache_control: { type: "ephemeral" } },
    });
  });

  test("a Bedrock-style Claude id behind a proxy is Claude too", () => {
    const config: AgentConfig = {
      model: {
        provider: "custom",
        modelId: "bedrock/us.anthropic.claude-sonnet-5-v1:0",
      },
    };

    expect(providerOptionsFromModelConfig(config, CONVERSATION_KEY)).toEqual({
      openaiCompatible: { cache_control: { type: "ephemeral" } },
    });
  });

  test("a custom endpoint serving anything else gets nothing", () => {
    const config: AgentConfig = {
      model: { provider: "custom", modelId: "qwen3-coder" },
    };

    expect(
      providerOptionsFromModelConfig(config, CONVERSATION_KEY),
    ).toBeUndefined();
  });

  test("the custom cache key reaches the request body", async () => {
    const body = await requestBody("gpt-6-luna");

    expect(body?.["prompt_cache_key"]).toMatch(/^[0-9a-f]{32}$/);
  });

  test("the Claude cache mark adds no field to the request body", async () => {
    const body = await requestBody("anthropic/claude-sonnet-5");

    expect(JSON.stringify(body)).not.toContain("cache_control");
  });

  test("leaves other providers untouched", () => {
    const config: AgentConfig = {
      model: { provider: "google", modelId: "gemini-3-pro" },
    };

    expect(
      providerOptionsFromModelConfig(config, CONVERSATION_KEY),
    ).toBeUndefined();
  });
});

describe("cacheBreakpointFromProviderOptions", () => {
  const breakpointFor = (
    provider: "anthropic" | "chatgpt" | "openai",
    modelId: string,
  ): unknown => {
    const config: AgentConfig = {
      model: { provider: provider, modelId: modelId },
    };

    return cacheBreakpointFromProviderOptions(
      config,
      providerOptionsFromModelConfig(config, CONVERSATION_KEY),
    );
  };

  test("anthropic reuses the run's cacheControl", () => {
    expect(breakpointFor("anthropic", "claude-sonnet-5")).toEqual({
      anthropic: { cacheControl: { type: "ephemeral" } },
    });
  });

  test("openai marks an explicit breakpoint from GPT-5.6 on", () => {
    const explicit = {
      openai: { promptCacheBreakpoint: { mode: "explicit" } },
    };

    expect(breakpointFor("openai", "gpt-6-luna")).toEqual(explicit);
    expect(breakpointFor("openai", "gpt-5.6-luna")).toEqual(explicit);
    expect(breakpointFor("openai", "gpt-7")).toEqual(explicit);
    expect(breakpointFor("openai", "ft:gpt-6-luna:org::abc")).toEqual(explicit);
  });

  test("models before GPT-5.6 and ChatGPT plan usage get none", () => {
    expect(breakpointFor("openai", "gpt-5.5")).toBeUndefined();
    expect(breakpointFor("openai", "gpt-5-mini")).toBeUndefined();
    expect(breakpointFor("openai", "o4-mini")).toBeUndefined();
    expect(breakpointFor("chatgpt", "gpt-6-sol")).toBeUndefined();
  });

  test("openai wins over an anthropic cacheControl left in the config", () => {
    const config: AgentConfig = {
      model: {
        provider: "openai",
        modelId: "gpt-6-luna",
        providerOptions: {
          anthropic: { cacheControl: { type: "ephemeral" } },
        },
      },
    };

    expect(
      cacheBreakpointFromProviderOptions(
        config,
        providerOptionsFromModelConfig(config, CONVERSATION_KEY),
      ),
    ).toEqual({ openai: { promptCacheBreakpoint: { mode: "explicit" } } });
  });

  test("Claude behind a custom endpoint gets cache_control", () => {
    const config: AgentConfig = {
      model: { provider: "custom", modelId: "anthropic/claude-sonnet-5" },
    };

    expect(
      cacheBreakpointFromProviderOptions(
        config,
        providerOptionsFromModelConfig(config, CONVERSATION_KEY),
      ),
    ).toEqual({
      openaiCompatible: { cache_control: { type: "ephemeral" } },
    });
  });

  test("GPT behind a custom endpoint gets no mark, only its key", () => {
    const config: AgentConfig = {
      model: { provider: "custom", modelId: "openai/gpt-6-luna" },
    };

    expect(
      cacheBreakpointFromProviderOptions(
        config,
        providerOptionsFromModelConfig(config, CONVERSATION_KEY),
      ),
    ).toBeUndefined();
  });

  test("a call without a conversation gets none", () => {
    const config: AgentConfig = {
      model: { provider: "openai", modelId: "gpt-6-luna" },
    };

    expect(
      cacheBreakpointFromProviderOptions(
        config,
        providerOptionsFromModelConfig(config),
      ),
    ).toBeUndefined();
  });
});
