import { describe, expect, spyOn, test } from "bun:test";
import {
  generateText,
  type ModelMessage,
  type SystemModelMessage,
  type TextPart,
} from "ai";
import {
  cacheBreakpointFromProviderOptions,
  modelSettingsFromModelConfig,
  providerOptionsFromModelConfig,
  resolveConfiguredModel,
  withCacheBreakpoint,
} from "../src/harness/provider.ts";
import type {
  AgentConfig,
  AgentModelProviderOptions,
} from "../src/shared/domain/agent-config.ts";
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

// The harness marks the stored system prompt and the history end; the environment rides last.
async function markedRequestBody(
  provider: "bedrock" | "openrouter",
  modelId: string,
  breakpoint = true,
): Promise<string> {
  const config: AgentConfig = {
    provider: { [provider]: { apiKey: "key", region: "us-east-1" } },
    model: { provider: provider, modelId: modelId },
  };
  const providerOptions = providerOptionsFromModelConfig(
    config,
    CONVERSATION_KEY,
  );
  const mark = breakpoint
    ? cacheBreakpointFromProviderOptions(config, providerOptions)
    : undefined;
  const instructions = withCacheBreakpoint<SystemModelMessage>(
    [{ role: "system", content: "stored" }],
    mark,
  );
  const messages: ModelMessage[] = [
    { role: "user", content: "first" },
    { role: "assistant", content: "answer" },
    {
      role: "user",
      content: [
        ...withCacheBreakpoint<TextPart>(
          [{ type: "text", text: "next" }],
          mark,
        ),
        { type: "text", text: "<environment/>" },
      ],
    },
  ];
  const refused = Object.assign(
    async (): Promise<Response> => Response.json({}, { status: 400 }),
    { preconnect: fetch.preconnect },
  );
  const sent = spyOn(globalThis, "fetch").mockImplementation(refused);
  try {
    await generateText({
      model: resolveConfiguredModel(config).model,
      maxRetries: 0,
      instructions: instructions,
      messages: messages,
      ...(breakpoint && providerOptions
        ? { providerOptions: providerOptions as never }
        : {}),
    }).catch((): void => {});
    const body = sent.mock.calls[0]?.[1]?.body;

    return typeof body === "string" ? body : "";
  } finally {
    sent.mockRestore();
  }
}

function occurrences(body: string, field: string): number {
  return body.split(`"${field}"`).length - 1;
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

describe("Claude on Bedrock and OpenRouter", () => {
  test.each([
    [
      "bedrock",
      "anthropic.claude-sonnet-5",
      { bedrock: { cachePoint: { type: "default" } } },
    ],
    [
      "bedrock",
      "eu.anthropic.claude-haiku-5-5",
      { bedrock: { cachePoint: { type: "default" } } },
    ],
    [
      "bedrock",
      "us.anthropic.claude-3-7-sonnet-20250219-v1:0",
      { bedrock: { cachePoint: { type: "default" } } },
    ],
    [
      "bedrock",
      "anthropic.claude-3-5-haiku-20241022-v1:0",
      { bedrock: { cachePoint: { type: "default" } } },
    ],
    [
      "openrouter",
      "anthropic/claude-sonnet-5",
      { openrouter: { cacheControl: { type: "ephemeral" } } },
    ],
  ] as const)(
    "%s %s gets a cache breakpoint",
    (provider, modelId, expected) => {
      const config: AgentConfig = {
        model: { provider: provider, modelId: modelId },
      };
      const options = providerOptionsFromModelConfig(config, CONVERSATION_KEY);

      expect(options).toEqual(expected);
      expect(cacheBreakpointFromProviderOptions(config, options)).toEqual(
        expected,
      );
    },
  );

  test.each([
    ["bedrock", "amazon.nova-pro-v1:0"],
    ["bedrock", "meta.llama4-maverick-17b-instruct-v1:0"],
    ["bedrock", "anthropic.claude-3-sonnet-20240229-v1:0"],
    ["bedrock", "us.anthropic.claude-3-haiku-20240307-v1:0"],
    ["bedrock", "anthropic.claude-v2:1"],
    ["bedrock", "anthropic.claude-instant-v1"],
    ["openrouter", "openai/gpt-6-luna"],
    ["openrouter", "google/gemini-3-pro"],
  ] as const)("%s %s gets none", (provider, modelId) => {
    const config: AgentConfig = {
      model: { provider: provider, modelId: modelId },
    };
    const options = providerOptionsFromModelConfig(config, CONVERSATION_KEY);

    expect(options).toBeUndefined();
    expect(cacheBreakpointFromProviderOptions(config, options)).toBeUndefined();
  });

  test("an explicit cachePoint wins and a call without a conversation gets none", () => {
    const config: AgentConfig = {
      model: {
        provider: "bedrock",
        modelId: "anthropic.claude-sonnet-5",
        providerOptions: { bedrock: { cachePoint: false } },
      },
    };

    expect(providerOptionsFromModelConfig(config, CONVERSATION_KEY)).toEqual({
      bedrock: { cachePoint: false },
    });
    expect(providerOptionsFromModelConfig(config)).toEqual({
      bedrock: { cachePoint: false },
    });
    expect(
      cacheBreakpointFromProviderOptions(
        config,
        providerOptionsFromModelConfig({
          model: { provider: "bedrock", modelId: "anthropic.claude-sonnet-5" },
        }),
      ),
    ).toBeUndefined();
  });

  test.each<AgentModelProviderOptions>([
    { openrouter: { cache_control: { type: "ephemeral", ttl: "1h" } } },
    { anthropic: { cacheControl: { type: "ephemeral", ttl: "1h" } } },
  ])("an OpenRouter mark set under another name wins", (configured) => {
    const config: AgentConfig = {
      model: {
        provider: "openrouter",
        modelId: "anthropic/claude-sonnet-5",
        providerOptions: configured,
      },
    };
    const options = providerOptionsFromModelConfig(config, CONVERSATION_KEY);

    expect(options).toEqual(configured);
    expect(cacheBreakpointFromProviderOptions(config, options)).toEqual({
      openrouter: { cacheControl: { type: "ephemeral", ttl: "1h" } },
    });
  });

  test("the Bedrock request ends the system prompt, the history and the latest message", async () => {
    const before = await markedRequestBody(
      "bedrock",
      "us.anthropic.claude-sonnet-5",
      false,
    );
    const after = await markedRequestBody(
      "bedrock",
      "us.anthropic.claude-sonnet-5",
    );

    expect(occurrences(before, "cachePoint")).toBe(0);
    expect(occurrences(after, "cachePoint")).toBe(3);
    expect(JSON.parse(after)).toMatchObject({
      system: [{ text: "stored" }, { cachePoint: { type: "default" } }],
    });
    expect(JSON.parse(after)).not.toHaveProperty("cachePoint");
    expect(
      occurrences(
        await markedRequestBody("bedrock", "amazon.nova-pro-v1:0"),
        "cachePoint",
      ),
    ).toBe(0);
  });

  test("the OpenRouter request marks both blocks and turns on automatic caching", async () => {
    const before = await markedRequestBody(
      "openrouter",
      "anthropic/claude-sonnet-5",
      false,
    );
    const after = await markedRequestBody(
      "openrouter",
      "anthropic/claude-sonnet-5",
    );

    expect(occurrences(before, "cache_control")).toBe(0);
    expect(occurrences(after, "cache_control")).toBe(3);
    expect(JSON.parse(after)).toMatchObject({
      cache_control: { type: "ephemeral" },
    });
    expect(
      occurrences(
        await markedRequestBody("openrouter", "openai/gpt-6-luna"),
        "cache_control",
      ),
    ).toBe(0);
  });
});
