import { describe, expect, it, mock, spyOn } from "bun:test";
import openCodeBridge from "../node_modules/@ai-sdk/harness-opencode/src/bridge/package.json";
import type { AgentConfig } from "../src/shared/domain/agent-config.ts";
import * as log from "../src/shared/log.ts";

type Reasoning = NonNullable<AgentConfig["model"]>["reasoning"];

// Each factory hands back its settings, so `adapter` is what the harness got.
const echo = (settings: unknown): unknown => settings;
await mock.module("@ai-sdk/harness-pi", (): Record<string, unknown> => ({
  VERSION: "test",
  createPi: echo,
}));
await mock.module("@ai-sdk/harness-codex", (): Record<string, unknown> => ({
  VERSION: "test",
  createCodex: echo,
}));
await mock.module(
  "@ai-sdk/harness-claude-code",
  (): Record<string, unknown> => ({
    VERSION: "test",
    createClaudeCode: echo,
  }),
);
await mock.module(
  "@ai-sdk/harness-deepagents",
  (): Record<string, unknown> => ({
    VERSION: "test",
    createDeepAgents: echo,
  }),
);
await mock.module("@ai-sdk/harness-opencode", (): Record<string, unknown> => ({
  VERSION: "test",
  createOpenCode: echo,
}));

const { createConfiguredPi } =
  await import("../src/harness/ai-sdk-harness/adapters/pi.ts");
const { createConfiguredCodex } =
  await import("../src/harness/ai-sdk-harness/adapters/codex.ts");
const { createConfiguredClaudeCode } =
  await import("../src/harness/ai-sdk-harness/adapters/claude-code.ts");
const { createConfiguredDeepAgents } =
  await import("../src/harness/ai-sdk-harness/adapters/deepagents.ts");
const { createConfiguredOpenCode } =
  await import("../src/harness/ai-sdk-harness/adapters/opencode.ts");

describe("harness reasoning settings", (): void => {
  it("pins the OpenCode version whose variants are mirrored", (): void => {
    expect(openCodeBridge.dependencies["opencode-ai"]).toBe("1.19.6");
  });

  it("gives Pi the configured level", (): void => {
    const level = (reasoning: Reasoning): unknown =>
      createConfiguredPi(agent("pi", "anthropic", reasoning)).agentSettings
        ?.reasoning;

    expect(level("xhigh")).toBe("xhigh");
    expect(level("none")).toBe("none");
    expect(level(undefined)).toBeUndefined();
  });

  it("passes Codex every effort it accepts", (): void => {
    const effort = (reasoning: Reasoning): unknown =>
      createConfiguredCodex(agent("codex", "openai", reasoning)).agentSettings
        ?.reasoning;

    expect(effort("xhigh")).toBe("xhigh");
    expect(effort("minimal")).toBe("low");
    expect(effort("none")).toBeUndefined();
    expect(effort("provider-default")).toBeUndefined();
  });

  it("gives Claude Code and Deep Agents an effort every Claude model accepts", (): void => {
    for (const effort of [
      claudeCodeEffort,
      (config: AgentConfig): unknown =>
        (createConfiguredDeepAgents(config).adapter as { effort?: string })
          .effort,
    ]) {
      const sent = (reasoning: Reasoning): unknown =>
        effort(agent("claude-code", "anthropic", reasoning));

      expect(sent("high")).toBe("high");
      expect(sent("xhigh")).toBe("high");
      expect(sent("minimal")).toBe("low");
      expect(sent("none")).toBe("low");
      expect(sent("provider-default")).toBeUndefined();
    }
  });

  it("gives Claude models without effort nothing, as before", (): void => {
    const effortFor = (modelId: string): unknown => {
      const config = agent("claude-code", "anthropic", "high");
      config.model = { ...config.model, modelId: modelId };

      return claudeCodeEffort(config);
    };
    for (const modelId of [
      "claude-sonnet-4-5",
      "anthropic/claude-haiku-4.5",
      "claude-opus-4-1",
      "claude-sonnet-4-20250514",
      "claude-3-7-sonnet-latest",
    ]) {
      expect(effortFor(modelId)).toBeUndefined();
    }
    for (const modelId of ["claude-opus-4-5", "claude-sonnet-4-6"]) {
      expect(effortFor(modelId)).toBe("high");
    }
  });

  it("gives OpenCode the nearest variant the model has", (): void => {
    expect(variant("anthropic", "claude-opus-5-5", "xhigh")).toBe("xhigh");
    expect(variant("anthropic", "claude-opus-5-5", "minimal")).toBe("low");
    expect(variant("anthropic", "claude-opus-5-5", "none")).toBeUndefined();
    expect(variant("anthropic", "claude-sonnet-4-6", "xhigh")).toBe("high");
    expect(variant("anthropic", "claude-sonnet-4-5", "low")).toBe("high");
    expect(variant("openai", "gpt-5", "minimal")).toBe("minimal");
    expect(variant("openai", "gpt-5", "xhigh")).toBe("high");
    expect(variant("openai", "gpt-5.1", "minimal")).toBe("low");
    expect(variant("openai", "gpt-5.1", "none")).toBe("none");
    expect(variant("openai", "gpt-5.2", "xhigh")).toBe("xhigh");
    expect(variant("openai", "gpt-5-codex", "none")).toBeUndefined();
    expect(variant("openai", "gpt-5-mini", "minimal")).toBe("minimal");
    expect(variant("openai", "gpt-5-2025-08-07", "minimal")).toBe("low");
    expect(variant("openai", "gpt-5-pro", "low")).toBe("high");
    expect(variant("openai", "gpt-5.2-pro", "low")).toBe("medium");
    expect(variant("openai", "gpt-5-chat-latest", "high")).toBeUndefined();
    expect(variant("openai", "gpt-5.1-codex-max", "xhigh")).toBe("xhigh");
    expect(variant("vercel", "anthropic/claude-opus-4.6", "xhigh")).toBe(
      "high",
    );
    expect(variant("vercel", "google/gemini-3-pro", "medium")).toBe("high");
    expect(variant("vercel", "xai/grok-4", "minimal")).toBe("minimal");
    expect(
      variant("anthropic", "claude-opus-5-5", "provider-default"),
    ).toBeUndefined();
  });

  const upstreamCases: Array<
    ["anthropic" | "openai" | "vercel", string, Reasoning, string | undefined]
  > = [
    ["anthropic", "claude-4.6-opus", "xhigh", "high"],
    ["anthropic", "claude-4-6-sonnet", "low", "low"],
    ["anthropic", "claude-haiku-4-6", "low", "high"],
    ["anthropic", "claude-2.1", "low", "high"],
    ["anthropic", "claude-opus-4-7", "xhigh", "xhigh"],
    ["vercel", "anthropic/claude-opus-4.5", "low", "high"],
    ["vercel", "openai/gpt-5", "none", "none"],
    ["vercel", "openai/gpt-5", "xhigh", "xhigh"],
    ["vercel", "openai/gpt-5-mini", "xhigh", "xhigh"],
    ["vercel", "google/gemini-2-5-pro", "low", "high"],
    ["vercel", "xai/grok-3-mini", "medium", "high"],
    ["vercel", "deepseek/deepseek-r1", "high", undefined],
    ["vercel", "qwen/qwen3-235b-a22b", "high", undefined],
    ["openai", "o3-deep-research", "high", "medium"],
  ];
  it.each(upstreamCases)(
    "matches OpenCode 1.19.6 for %s/%s at %s",
    (provider, modelId, reasoning, expected): void => {
      expect(variant(provider, modelId, reasoning)).toBe(expected);
    },
  );

  it("warns in the logs only when a harness runs another level", (): void => {
    const warn = spyOn(log, "logWarn").mockImplementation((): void => {});
    const config = agent("opencode", "anthropic", "xhigh");
    config.model = { ...config.model, modelId: "claude-sonnet-4-6" };
    createConfiguredOpenCode(config);
    createConfiguredCodex(agent("codex", "openai", "high"));
    createConfiguredOpenCode(
      agent("opencode", "anthropic", "provider-default"),
    );
    createConfiguredOpenCode(agent("opencode", "anthropic", undefined));

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[1]).toMatchObject({
      eventType: "harness.reasoning_changed",
      configured: "xhigh",
      sent: "high",
    });
    for (const harness of ["claude-code", "deepagents", "codex"] as const) {
      const config = agent(
        harness,
        harness === "codex" ? "openai" : "anthropic",
        "minimal",
      );
      if (harness === "claude-code") createConfiguredClaudeCode(config);
      if (harness === "deepagents") createConfiguredDeepAgents(config);
      if (harness === "codex") createConfiguredCodex(config);
    }
    expect(warn).toHaveBeenCalledTimes(4);
    for (const call of warn.mock.calls.slice(1)) {
      expect(call[1]).toMatchObject({
        eventType: "harness.reasoning_changed",
        configured: "minimal",
        sent: "low",
      });
    }
    warn.mockRestore();
  });
});

describe("harness provider auth", (): void => {
  it("lets Pi and Codex read the repo's instructions and skills", (): void => {
    const trusted = {
      trustPolicy: { workDirAgentInstructions: true, workDirAgentSkills: true },
    };
    for (const { agentSettings } of [
      createConfiguredPi(agent("pi", "anthropic", "high")),
      createConfiguredPi(agent("pi", "deepseek", "high")),
      createConfiguredCodex(agent("codex", "openai", "high")),
    ]) {
      expect(agentSettings?.sandboxConfig).toEqual(trusted);
    }
  });

  it("hands Codex a custom endpoint as OpenAI's key and base URL", (): void => {
    const settings = createConfiguredCodex({
      harness: { type: "codex" },
      model: { provider: "custom", modelId: "Qwen3.6-27B" },
      provider: {
        custom: {
          apiKey: "test-key",
          base_url: "https://llm.example.test/v1/",
        },
      },
    });

    expect(settings.agentSettings?.auth).toEqual({
      mode: "direct",
      provider: "openai",
      env: {
        OPENAI_API_KEY: "test-key",
        OPENAI_BASE_URL: "https://llm.example.test/v1/",
      },
    });
  });
});

function agent(
  harness: NonNullable<AgentConfig["harness"]>["type"],
  provider: "anthropic" | "deepseek" | "openai" | "vercel",
  reasoning: Reasoning,
): AgentConfig {
  return {
    harness: { type: harness },
    model: {
      provider: provider,
      modelId: "claude-opus-5-5",
      ...(reasoning === undefined ? {} : { reasoning: reasoning }),
    },
    provider: { [provider]: { apiKey: "test-key" } },
  };
}

function claudeCodeEffort(config: AgentConfig): unknown {
  return createConfiguredClaudeCode(config).agentSettings?.reasoning;
}

function variant(
  provider: "anthropic" | "deepseek" | "openai" | "vercel",
  modelId: string,
  reasoning: Reasoning,
): unknown {
  const config = agent("opencode", provider, reasoning);
  config.model = { ...config.model, modelId: modelId };

  return (
    createConfiguredOpenCode(config).adapter as {
      reasoningVariant?: string;
    }
  ).reasoningVariant;
}
