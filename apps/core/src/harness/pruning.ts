import {
  pruneMessages,
  type AssistantModelMessage,
  type ImagePart,
  type ModelMessage,
  type TextPart,
  type ToolCallPart,
  type ToolModelMessage,
} from "ai";
import type { AgentConfig } from "../shared/domain/agent-config.ts";
import { STORED_ITEM_PROVIDERS } from "./provider.ts";
import { toolContentItems, type ToolContentPart } from "./tools/utils.ts";

const NO_IMAGES: readonly ImagePart[] = [];
const MARKED_INPUT_CHARS = 120;

type AssistantPart = Exclude<AssistantModelMessage["content"], string>[number];

export function pruneSessionMessages(
  messages: ModelMessage[],
  agentConfig: AgentConfig,
  markPrunedCalls = true,
): ModelMessage[] {
  const approvalResume = hasPendingToolApprovalResponse(messages);
  const retainsReasoning = retainsReasoningParts(agentConfig);
  const modelMessages =
    approvalResume || retainsReasoning
      ? messages
      : stripReasoningFromMessages(messages);
  // An approval resume keeps the assistant tool call its approvalId points at.
  const keptMessages = approvalResume ? 2 : 1;

  if (agentConfig.session?.pruning?.enabled === false) {
    return modelMessages;
  }

  const prunedBefore = modelMessages.length - keptMessages;
  // A marker after old reasoning would keep it, and an approval resume does not strip reasoning.
  const marked =
    markPrunedCalls && !approvalResume && !retainsReasoning
      ? withPrunedCallsMarked(modelMessages, prunedBefore)
      : modelMessages;

  return pruneMessages({
    messages: retainsReasoning
      ? modelMessages
      : withToolImagesKept(marked, prunedBefore),
    // Not `before-last-message`: older stored-item references would lose their reasoning.
    reasoning: "none",
    // A pruned tool call orphans its reasoning item on a stored-item provider.
    toolCalls: retainsReasoning
      ? "none"
      : `before-last-${keptMessages}-messages`,
    emptyMessages: "remove",
  });
}

export function retainsReasoningParts(agentConfig: AgentConfig): boolean {
  const provider = agentConfig.model?.provider;

  return provider !== undefined && STORED_ITEM_PROVIDERS.has(provider);
}

export function stripReasoningFromMessages(
  messages: ModelMessage[],
): ModelMessage[] {
  return pruneMessages({
    messages: messages,
    reasoning: "all",
    emptyMessages: "remove",
  });
}

export function hasPendingToolApprovalResponse(
  messages: ModelMessage[],
): boolean {
  return isToolApprovalResponseMessage(messages.at(-1));
}

export function isToolApprovalResponseMessage(
  message: ModelMessage | undefined,
): message is ToolModelMessage {
  return (
    message?.role === "tool" &&
    message.content.length > 0 &&
    message.content.every((part) => part.type === "tool-approval-response")
  );
}

function cutToCodePoints(text: string, limit: number): string {
  const points = Array.from(text);

  return points.length <= limit
    ? text
    : `${points.slice(0, limit).join("")}...`;
}

// A reply whose calls vanish reads as made up to the model, so each pruned call leaves a line.
function prunedCallMarker(part: ToolCallPart): TextPart {
  const input = JSON.stringify(part.input) ?? "";
  // Code points, so the cut never leaves a lone surrogate a provider rejects.
  const shown =
    input.length <= MARKED_INPUT_CHARS
      ? input
      : cutToCodePoints(input, MARKED_INPUT_CHARS);

  return {
    type: "text",
    text: `[called ${part.toolName} ${shown}; call and result pruned from history]`,
  };
}

// A URL is left to be pruned, so a link that expires never fails every later turn.
function toolImage(item: ToolContentPart): readonly ImagePart[] {
  switch (item.type) {
    case "image-data":
      return [{ type: "image", image: item.data, mediaType: item.mediaType }];
    case "file-data":
      return item.mediaType.startsWith("image")
        ? [{ type: "image", image: item.data, mediaType: item.mediaType }]
        : NO_IMAGES;
    case "file":
      return item.mediaType.startsWith("image") && item.data.type === "data"
        ? [{ type: "image", image: item.data.data, mediaType: item.mediaType }]
        : NO_IMAGES;
    default:
      return NO_IMAGES;
  }
}

// Marks the calls `pruneMessages` drops: before `prunedBefore`, with no part in the kept tail.
function withPrunedCallsMarked(
  messages: ModelMessage[],
  prunedBefore: number,
): ModelMessage[] {
  const keptCallIds = new Set(
    messages
      .slice(Math.max(prunedBefore, 0))
      .flatMap((message): string[] =>
        typeof message.content === "string"
          ? []
          : message.content.flatMap((part): string[] =>
              "toolCallId" in part ? [part.toolCallId] : [],
            ),
      ),
  );

  return messages.map((message, index): ModelMessage => {
    if (
      index >= prunedBefore ||
      message.role !== "assistant" ||
      typeof message.content === "string" ||
      !message.content.some(
        (part): boolean =>
          part.type === "tool-call" && !keptCallIds.has(part.toolCallId),
      )
    ) {
      return message;
    }

    return {
      ...message,
      content: message.content.flatMap((part): AssistantPart[] =>
        part.type === "tool-call" && !keptCallIds.has(part.toolCallId)
          ? [prunedCallMarker(part), part]
          : [part],
      ),
    };
  });
}

function withToolImagesKept(
  messages: ModelMessage[],
  prunedBefore: number,
): ModelMessage[] {
  const carriesImages = messages.some(
    (message, index): boolean =>
      index < prunedBefore &&
      message.role === "tool" &&
      message.content.some(
        (part): boolean =>
          part.type === "tool-result" &&
          part.output.type === "content" &&
          part.output.value.some((item): boolean => toolImage(item).length > 0),
      ),
  );
  if (!carriesImages) {
    return messages;
  }

  return messages.flatMap((message, index): ModelMessage[] => {
    if (message.role !== "tool" || index >= prunedBefore) {
      return [message];
    }
    const images = toolContentItems(message).flatMap(toolImage);
    if (images.length === 0) {
      return [message];
    }

    return [
      message,
      {
        role: "user",
        content: [
          { type: "text", text: "Images a tool returned earlier:" },
          ...images,
        ],
      },
    ];
  });
}
