import { describe, expect, it } from "bun:test";
import { parseRunOverrides } from "../src/harness/integrations.ts";
import {
  applyRunOverrides,
  type AgentConfig,
} from "../src/shared/domain/agent-config.ts";

describe("parseRunOverrides", () => {
  it("keeps per-run limits separate from agent defaults", (): void => {
    const change = parseRunOverrides({
      model: { provider: "anthropic", modelId: "small", reasoning: "low" },
      tools: {
        activeTools: ["read"],
        requireHook: ["read"],
        needsApproval: ["read"],
      },
    });
    const config = { denyTools: ["write"] };
    const applied = applyRunOverrides(config, change);
    expect(applied.model?.modelId).toBe("small");
    expect(applied.runTools).toEqual({
      activeTools: ["read"],
      needsApproval: ["read"],
      requireHook: ["read"],
    });
    expect(applied.denyTools).toEqual(["write"]);
    expect(() => parseRunOverrides({ tools: { headers: {} } })).toThrow();
  });
  it("accepts system messages and whitelisted model overrides", () => {
    const overrides = parseRunOverrides({
      system: { role: "system", content: "one-turn instructions" },
      model: {
        providerOptions: { openai: { reasoningEffort: "high" } },
        temperature: 0.3,
        maxOutputTokens: 4096,
      },
    });
    expect(overrides).toEqual({
      system: [{ role: "system", content: "one-turn instructions" }],
      model: {
        providerOptions: { openai: { reasoningEffort: "high" } },
        temperature: 0.3,
        maxOutputTokens: 4096,
      },
    });
  });

  it("rejects reserved output and credential keys", () => {
    for (const key of ["output", "apiKey"]) {
      expect(() => parseRunOverrides({ model: { [key]: "x" } })).toThrow(
        /cannot be overridden per run/,
      );
    }
  });

  it("rejects unsupported model override keys", () => {
    for (const key of [
      "options",
      "thinking",
      "thinkingConfig",
      "unknownSetting",
    ]) {
      expect(() => parseRunOverrides({ model: { [key]: "x" } })).toThrow(
        `model.${key} is not supported; use model.providerOptions for provider-specific settings`,
      );
    }
  });

  it("checks override values like the stored model config", () => {
    expect(() =>
      parseRunOverrides({ model: { timeout: { firstChunkMs: 0 } } }),
    ).toThrow(/model\.timeout\.firstChunkMs/);
    expect(() => parseRunOverrides({ model: { reasoning: "max" } })).toThrow(
      /model\.reasoning/,
    );
    expect(
      parseRunOverrides({ model: { timeout: { totalMs: 60_000 } } }),
    ).toEqual({ model: { timeout: { totalMs: 60_000 } } });
  });

  it("rejects non-message system overrides", () => {
    expect(() =>
      parseRunOverrides({ system: "one-turn instructions" }),
    ).toThrow(/SystemModelMessage/);
    expect(() => parseRunOverrides({ system: 42 })).toThrow(
      /SystemModelMessage/,
    );
  });

  it("rejects the params wrapper", () => {
    expect(() =>
      parseRunOverrides({ params: { model: { temperature: 0 } } }),
    ).toThrow("Request body params is not supported");
  });
});

describe("applyRunOverrides", () => {
  const base: AgentConfig = {
    agent: { system: "base" },
    model: { provider: "minimax", modelId: "MiniMax-M3", temperature: 1 },
  };

  it("returns the original config untouched when there are no overrides", () => {
    expect(applyRunOverrides(base, undefined)).toBe(base);
    expect(
      applyRunOverrides(base, {
        system: [{ role: "system", content: "only-system" }],
      }),
    ).toBe(base);
  });

  it("folds model overrides without mutating the original", () => {
    const next = applyRunOverrides(base, {
      model: { temperature: 0.2, maxOutputTokens: 512 },
    });
    expect(next).not.toBe(base);
    expect(next.model).toMatchObject({
      provider: "minimax",
      modelId: "MiniMax-M3",
      temperature: 0.2,
      maxOutputTokens: 512,
    });
    expect(base.model?.temperature).toBe(1);
  });

  it("refuses providerOptions once the agent runs on a harness, as a queued run may find it", () => {
    const harnessAgent: AgentConfig = {
      ...base,
      harness: { type: "pi" },
      sandboxes: ["sandbox_1"],
    };

    expect(() =>
      applyRunOverrides(harnessAgent, {
        model: { providerOptions: { openai: { reasoningEffort: "high" } } },
      }),
    ).toThrow("model.providerOptions is not supported with config.harness");
    expect(
      applyRunOverrides(harnessAgent, { model: { reasoning: "high" } }).model,
    ).toMatchObject({ reasoning: "high" });
  });
});
