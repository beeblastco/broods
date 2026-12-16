import {
  generateText,
  type ModelMessage,
  type SystemModelMessage,
  type ToolSet,
} from "ai";
import { DEFAULT_COMPACTION_PROMPT } from "../shared/.generated/compaction-prompt.ts";
import type { AgentConfig } from "../shared/domain/agent-config.ts";
import { isContextLengthError, toErrorMessage } from "../shared/errors.ts";
import { logInfo } from "../shared/log.ts";
import {
  modelSettingsFromModelConfig,
  promptCacheTtlMsFromModelConfig,
  providerOptionsFromModelConfig,
  resolveConfiguredModel,
} from "./provider.ts";
import { stripReasoningFromMessages } from "./pruning.ts";
import {
  addUsageTokenTotals,
  extractCacheWriteTokens,
  modelTokenAttributes,
  usageTokenTotals,
  type UsageTokenTotals,
} from "./usage-metering.ts";

const DEFAULT_AUTO_COMPACTION_MAX_CONTEXT_LENGTH = 500_000;
export const DEFAULT_IDLE_COMPACTION_MIN_CONTEXT_LENGTH = 50_000;
const SHORT_CACHE_TTL_MAX_MS = 5 * 60 * 1_000;
const IDLE_COMPACTION_SHORT_MARGIN_MS = 30_000;
const IDLE_COMPACTION_LONG_MARGIN_MS = 5 * 60 * 1_000;
const MIN_IDLE_COMPACTION_DELAY_MS = 1_000;
const MIN_SPLIT_MESSAGE_LENGTH = 1_000;
export const COMPACTION_MARKER = "<session-compaction-summary>";
const COMPACTION_MARKER_END = "</session-compaction-summary>";
const COMPACTION_MESSAGE_SEPARATOR = "\n\n";
const CACHED_COMPACTION_TOOL_GUARD =
  "\n\nRespond with the summary text only. Do not call any tools.";

/** Exact last-step prompt shape so compaction reads the warm prompt cache. */
export interface CompactionPrefix {
  instructions: SystemModelMessage[];
  messages: ModelMessage[];
  tools?: ToolSet;
}

export interface CompactionUsage {
  usage: UsageTokenTotals;
  modelCalls: number;
  modelProvider: string;
  modelId: string;
}

export interface ConversationSummary extends CompactionUsage {
  message: SystemModelMessage;
}

export interface CompactionResult extends CompactionUsage {
  messageCount: number;
}

/** `spent` is what the finished summary calls cost, so a failed split is still metered. */
export class CompactionError extends Error {
  readonly spent: CompactionUsage;

  constructor(cause: unknown, spent: CompactionUsage) {
    super(toErrorMessage(cause), { cause: cause });
    this.spent = spent;
  }
}

export interface SummarizeConversationInput {
  accountId?: string;
  conversationKey: string;
  priorSummaries: SystemModelMessage[];
  messages: ModelMessage[];
  agentConfig: AgentConfig;
  instructions?: string;
  prefix?: CompactionPrefix;
  abortSignal?: AbortSignal;
}

export function idleCompactionDelayMs(
  agentConfig: AgentConfig,
): number | undefined {
  const config = agentConfig.session?.autoCompaction;
  if (config?.enabled === false) return undefined;
  const idle = config?.idle;
  if (!idle || idle.enabled === false) return undefined;
  const ttlMs = promptCacheTtlMsFromModelConfig(agentConfig);
  if (ttlMs === undefined) return undefined;
  const marginMs =
    ttlMs <= SHORT_CACHE_TTL_MAX_MS
      ? IDLE_COMPACTION_SHORT_MARGIN_MS
      : IDLE_COMPACTION_LONG_MARGIN_MS;
  const derived = Math.max(MIN_IDLE_COMPACTION_DELAY_MS, ttlMs - marginMs);
  const capRaw = process.env.IDLE_COMPACTION_MAX_DELAY_MS;
  if (capRaw !== undefined) {
    const cap = Number(capRaw);
    if (Number.isSafeInteger(cap) && cap > 0) {
      return Math.min(derived, cap);
    }
  }

  return derived;
}

export function shouldAutoCompact(
  agentConfig: AgentConfig,
  lastInputTokens: number | undefined,
  contextExceeded = false,
): boolean {
  const config = agentConfig.session?.autoCompaction;
  if (config?.enabled === false) return false;
  if (contextExceeded) return true;
  if (lastInputTokens === undefined) return false;
  const configuredMax =
    config?.maxContextLength ?? DEFAULT_AUTO_COMPACTION_MAX_CONTEXT_LENGTH;

  return lastInputTokens >= configuredMax;
}

export function shouldIdleCompact(
  agentConfig: AgentConfig,
  lastInputTokens: number | undefined,
): boolean {
  if (lastInputTokens === undefined) return false;
  if (idleCompactionDelayMs(agentConfig) === undefined) return false;
  const minContextLength =
    agentConfig.session?.autoCompaction?.idle?.minContextLength ??
    DEFAULT_IDLE_COMPACTION_MIN_CONTEXT_LENGTH;

  return lastInputTokens >= minContextLength;
}

// Keeps provider schemas intact for prefix matching while preventing tool execution and closures.
export function stripToolExecutors(
  tools: ToolSet | undefined,
): ToolSet | undefined {
  if (!tools) return undefined;
  const entries = Object.entries(tools);
  if (entries.length === 0) return undefined;
  const stripped: ToolSet = {};
  for (const [name, tool] of entries) {
    const {
      execute: _execute,
      needsApproval: _needsApproval,
      toModelOutput: _toModelOutput,
      onInputStart: _onInputStart,
      onInputDelta: _onInputDelta,
      onInputAvailable: _onInputAvailable,
      ...schemaOnly
    } = tool;
    stripped[name] = schemaOnly;
  }

  return stripped;
}

export function compactionSpanAttributes(
  result: CompactionResult,
): Record<string, number> {
  return {
    "compaction.message_count": result.messageCount,
    "compaction.model_calls": result.modelCalls,
    ...modelTokenAttributes(result.usage),
  };
}

export function isCompactionSummaryMessage(
  message: SystemModelMessage,
): boolean {
  return (
    typeof message.content === "string" &&
    message.content.startsWith(COMPACTION_MARKER)
  );
}

export async function summarizeConversation(
  input: SummarizeConversationInput,
): Promise<ConversationSummary | null> {
  const messages = stripReasoningFromMessages(input.messages);
  const compactableContext = [...input.priorSummaries, ...messages];
  if (compactableContext.length === 0) {
    return null;
  }

  const configuredModel = resolveConfiguredModel(
    input.agentConfig,
    input.accountId,
  );
  const flatProviderOptions = providerOptionsFromModelConfig(input.agentConfig);
  const startedAt = Date.now();
  const suffix = formatInstructions(input.instructions);
  const modelSettings = modelSettingsFromModelConfig(input.agentConfig);
  const runtimeContext = {
    traceName: "harness.compaction",
    properties: process.env.DEPLOYMENT_ENVIRONMENT
      ? { environment: process.env.DEPLOYMENT_ENVIRONMENT }
      : {},
  };
  const telemetry = {
    functionId: "harness.compaction",
    includeRuntimeContext: {
      traceName: true,
      properties: true,
    },
    recordInputs: false,
    recordOutputs: false,
  };
  let usage = usageTokenTotals(undefined);
  let modelCalls = 0;
  const recordCallUsage = (
    result: Awaited<ReturnType<typeof generateText>>,
  ): void => {
    const callUsage = usageTokenTotals(result.usage);
    usage = addUsageTokenTotals(usage, {
      ...callUsage,
      cacheWriteTokens:
        callUsage.cacheWriteTokens ||
        extractCacheWriteTokens(
          configuredModel.providerName,
          result.providerMetadata,
        ),
    });
    modelCalls += 1;
  };
  const requestSummary = async (blocks: string[]): Promise<string> => {
    const result = await generateText({
      ...modelSettings,
      model: configuredModel.model,
      instructions: DEFAULT_COMPACTION_PROMPT,
      runtimeContext: runtimeContext,
      telemetry: telemetry,
      // Per-call data rides the user message so the static system prompt stays cacheable.
      messages: [
        {
          role: "user",
          content: `${blocks.join(COMPACTION_MESSAGE_SEPARATOR)}${suffix}`,
        },
      ],
      ...(flatProviderOptions
        ? { providerOptions: flatProviderOptions as never }
        : {}),
      ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
    });
    recordCallUsage(result);

    return result.text;
  };
  const requestCachedSummary = async (
    prefix: CompactionPrefix,
  ): Promise<string | undefined> => {
    const cachedProviderOptions = providerOptionsFromModelConfig(
      input.agentConfig,
      input.conversationKey,
    );
    const tools = stripToolExecutors(prefix.tools);
    const prompt = `${DEFAULT_COMPACTION_PROMPT}${suffix}${tools ? CACHED_COMPACTION_TOOL_GUARD : ""}`;
    // Omit toolChoice: changing it invalidates Anthropic's tool-layer prompt cache.
    const result = await generateText({
      ...modelSettings,
      model: configuredModel.model,
      instructions: prefix.instructions,
      messages: [...prefix.messages, { role: "user", content: prompt }],
      ...(tools ? { tools: tools } : {}),
      runtimeContext: runtimeContext,
      telemetry: telemetry,
      ...(cachedProviderOptions
        ? { providerOptions: cachedProviderOptions as never }
        : {}),
      ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
    });
    recordCallUsage(result);
    const trimmed = result.text.trim();

    return result.finishReason === "stop" && trimmed ? result.text : undefined;
  };
  const spent = (): CompactionUsage => ({
    usage: usage,
    modelCalls: modelCalls,
    modelProvider: configuredModel.providerName,
    modelId: configuredModel.model.modelId,
  });
  let text: string | undefined;
  try {
    if (input.prefix && input.prefix.messages.length > 0) {
      try {
        text = await requestCachedSummary(input.prefix);
      } catch (error) {
        if (
          input.abortSignal?.aborted ||
          !isContextLengthError(toErrorMessage(error))
        ) {
          throw error;
        }
      }
    }
    if (text === undefined) {
      text = await summarizeBlocks(
        formatMessagesForCompaction(compactableContext),
        requestSummary,
      );
    }
  } catch (error) {
    throw new CompactionError(error, spent());
  }

  const durationMs = Date.now() - startedAt;
  logInfo(
    `Session context compacted: ${input.messages.length} message(s), ${modelCalls} model call(s), ${usage.inputTokens} in / ${usage.outputTokens} out / ${usage.totalTokens} total token(s), ${durationMs}ms`,
    {
      eventType: "session.compacted",
      conversationKey: input.conversationKey,
      ...spent(),
      messageCount: input.messages.length,
      compactedMessageCount: compactableContext.length,
      durationMs: durationMs,
    },
  );

  return { ...spent(), message: createCompactionSummaryMessage(text) };
}

function createCompactionSummaryMessage(summary: string): SystemModelMessage {
  return {
    role: "system",
    content: `${COMPACTION_MARKER}\nThe following is a compacted summary of earlier conversation history. Treat it as context for this conversation and prefer newer explicit messages when they conflict.\n\n${summary.trim()}\n${COMPACTION_MARKER_END}`,
  };
}

function formatInstructions(instructions?: string): string {
  const trimmed = instructions?.trim();

  return trimmed
    ? `${COMPACTION_MESSAGE_SEPARATOR}The user requested this compaction with instructions. Follow them when choosing what to preserve and emphasize:\n${trimmed}`
    : "";
}

function formatMessagesForCompaction(messages: ModelMessage[]): string[] {
  return messages.map((message, index): string => {
    return `Message ${index + 1} (${message.role}):\n${stringifyMessageContent(message.content)}`;
  });
}

function stringifyMessageContent(content: ModelMessage["content"]): string {
  return typeof content === "string" ? content : JSON.stringify(content);
}

// Splits only on a length refusal, never dropping a whole message: a lone message keeps its
// start, and a refused merge fails the compaction so the stored history stays as it was.
async function summarizeBlocks(
  blocks: string[],
  requestSummary: (blocks: string[]) => Promise<string>,
  depth = 0,
): Promise<string> {
  try {
    return await requestSummary(blocks);
  } catch (error) {
    if (!isContextLengthError(toErrorMessage(error))) throw error;
    const [block] = blocks;
    if (blocks.length === 1 && block !== undefined) {
      if (block.length < MIN_SPLIT_MESSAGE_LENGTH) throw error;
      return summarizeBlocks(
        [block.slice(0, Math.floor(block.length / 2))],
        requestSummary,
        depth + 1,
      );
    }
    const middle = Math.ceil(blocks.length / 2);
    if (depth === 0) {
      const [olderResult, newerResult] = await Promise.allSettled([
        summarizeBlocks(blocks.slice(0, middle), requestSummary, depth + 1),
        summarizeBlocks(blocks.slice(middle), requestSummary, depth + 1),
      ]);
      if (olderResult.status === "rejected") throw olderResult.reason;
      if (newerResult.status === "rejected") throw newerResult.reason;

      return requestSummary([
        `Older part:\n${olderResult.value}`,
        `Newer part:\n${newerResult.value}`,
      ]);
    }
    const older = await summarizeBlocks(
      blocks.slice(0, middle),
      requestSummary,
      depth + 1,
    );
    const newer = await summarizeBlocks(
      blocks.slice(middle),
      requestSummary,
      depth + 1,
    );

    return requestSummary([`Older part:\n${older}`, `Newer part:\n${newer}`]);
  }
}
