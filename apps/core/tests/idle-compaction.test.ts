import { afterEach, describe, expect, it } from "bun:test";
import { tool } from "ai";
import { z } from "zod";
import type { AgentConfig } from "../src/shared/domain/agent-config.ts";
import {
  idleCompactionDelayMs,
  shouldIdleCompact,
  stripToolExecutors,
} from "../src/harness/compaction.ts";
import {
  cancelIdleCompaction,
  notifyConversationIdle,
  scheduleIdleCompaction,
  stopAllIdleCompactions,
} from "../src/harness/idle-compaction.ts";
import { promptCacheTtlMsFromModelConfig } from "../src/harness/provider.ts";

import { inFlightForTests } from "../src/shared/in-flight.ts";

afterEach(stopAllIdleCompactions);

describe("idle compaction", () => {
  it("follows Claude cache lifetimes and skips other providers", () => {
    const model = {
      provider: "anthropic",
      modelId: "claude-sonnet-5-5",
    } as const;
    expect(promptCacheTtlMsFromModelConfig({ model: model })).toBe(300_000);
    expect(idleCompactionDelayMs(300_000)).toBe(270_000);
    const hour = { type: "ephemeral", ttl: "1h" };
    expect(
      promptCacheTtlMsFromModelConfig({
        model: {
          ...model,
          providerOptions: { anthropic: { cacheControl: hour } },
        },
      }),
    ).toBe(3_600_000);
    expect(
      promptCacheTtlMsFromModelConfig({
        model: {
          ...model,
          provider: "custom",
          providerOptions: { openaiCompatible: { cache_control: hour } },
        },
      }),
    ).toBe(3_600_000);
    expect(idleCompactionDelayMs(3_600_000)).toBe(3_300_000);
    expect(
      promptCacheTtlMsFromModelConfig({
        model: {
          ...model,
          providerOptions: { anthropic: { cacheControl: false } },
        },
      }),
    ).toBeUndefined();
    expect(
      promptCacheTtlMsFromModelConfig({
        model: { provider: "openai", modelId: "gpt-5.6" },
      }),
    ).toBeUndefined();
  });

  it("requires opt-in and respects both switches and the input floor", () => {
    const config: AgentConfig = { session: { autoCompaction: { idle: {} } } };
    expect(shouldIdleCompact({}, 100_000)).toBe(false);
    expect(shouldIdleCompact(config, 49_999)).toBe(false);
    expect(shouldIdleCompact(config, 50_000)).toBe(true);
    expect(
      shouldIdleCompact(
        { session: { autoCompaction: { enabled: false, idle: {} } } },
        100_000,
      ),
    ).toBe(false);
    expect(
      shouldIdleCompact(
        { session: { autoCompaction: { idle: { enabled: false } } } },
        100_000,
      ),
    ).toBe(false);
  });

  it("strips tool executors while preserving schema metadata", () => {
    const stripped = stripToolExecutors({
      ping: tool({
        description: "Ping",
        inputSchema: z.object({ host: z.string() }),
        execute: async () => "pong",
        needsApproval: true,
      }),
    });
    expect(stripped?.ping?.description).toBe("Ping");
    expect(stripped?.ping?.execute).toBeUndefined();
    expect(stripped?.ping?.needsApproval).toBeUndefined();
  });
});

describe("idle compaction scheduler", () => {
  it("waits for lease release before arming and fires once idle", async () => {
    let runs = 0;
    let resolveRun!: () => void;
    const ran = new Promise<void>((resolve) => {
      resolveRun = resolve;
    });
    scheduleIdleCompaction({
      conversationKey: "conv-1",
      fireAt: Date.now() + 15,
      waitForIdle: true,
      run: async () => {
        runs += 1;
        resolveRun();
      },
    });

    await Bun.sleep(40);
    expect(runs).toBe(0);

    notifyConversationIdle("conv-1");
    await ran;
    expect(runs).toBe(1);
    expect(inFlightForTests().size).toBeGreaterThan(0);
  });

  it("cancels a pending timer when the conversation becomes active again", async () => {
    let runs = 0;
    scheduleIdleCompaction({
      conversationKey: "conv-2",
      fireAt: Date.now() + 30,
      waitForIdle: false,
      run: async () => {
        runs += 1;
      },
    });
    cancelIdleCompaction("conv-2");
    await Bun.sleep(60);
    expect(runs).toBe(0);
  });
});
