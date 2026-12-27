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
type ToolPart = ToolModelMessage["content"][number];

interface KeptIds {
  keptCallIds: ReadonlySet<string>;
  keptApprovalIds: ReadonlySet<string>;
}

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

  if (retainsReasoning) {
    // A pruned tool call orphans its reasoning item on a stored-item provider.
    return pruneMessages({
      messages: modelMessages,
      reasoning: "none",
      toolCalls: "none",
      emptyMessages: "remove",
    });
  }
  const prunedBefore = modelMessages.length - keptMessages;
  const withImages = withToolImagesKept(modelMessages, prunedBefore);
  // No markers here: a marker after the reasoning an approval resume keeps would keep it too.
  if (approvalResume) {
    return pruneMessages({
      messages: withImages,
      // Not `before-last-message`: the approved call's reasoning stays with it.
      reasoning: "none",
      toolCalls: `before-last-${keptMessages}-messages`,
      emptyMessages: "remove",
    });
  }

  return withToolCallsPruned(withImages, markPrunedCalls);
}

export function retainsReasoningParts(agentConfig: AgentConfig): boolean {
  const provider = agentConfig.model?.provider;

  return provider !== undefined && STORED_ITEM_PROVIDERS.has(provider);
}

// `pruneMessages` with `reasoning: "all"`, minus a copy of every message that has none.
export function stripReasoningFromMessages(
  messages: ModelMessage[],
): ModelMessage[] {
  const stripped: ModelMessage[] = [];
  for (const message of messages) {
    if (message.role !== "assistant" || typeof message.content === "string") {
      if (message.content.length > 0) stripped.push(message);
      continue;
    }
    if (!message.content.some(isReasoningPart)) {
      if (message.content.length > 0) stripped.push(message);
      continue;
    }
    const content = message.content.filter(
      (part): boolean => !isReasoningPart(part),
    );
    if (content.length > 0) stripped.push({ ...message, content: content });
  }

  return stripped;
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

function keepsPart(
  part: AssistantPart | ToolPart,
  keptCallIds: ReadonlySet<string>,
  keptApprovalIds: ReadonlySet<string>,
): boolean {
  switch (part.type) {
    case "tool-call":
    case "tool-result":
      return keptCallIds.has(part.toolCallId);
    case "tool-approval-request":
    case "tool-approval-response":
      return keptApprovalIds.has(part.approvalId);
    default:
      return true;
  }
}

// The ids `pruneMessages` keeps for the last message, approved calls included.
function lastMessageKeptIds(messages: ModelMessage[]): KeptIds {
  const last = messages.at(-1);
  const keptCallIds = new Set<string>();
  const keptApprovalIds = new Set<string>();
  if (
    (last?.role !== "assistant" && last?.role !== "tool") ||
    typeof last.content === "string"
  ) {
    return { keptCallIds: keptCallIds, keptApprovalIds: keptApprovalIds };
  }
  for (const part of last.content) {
    if (part.type === "tool-call" || part.type === "tool-result") {
      keptCallIds.add(part.toolCallId);
    } else if (
      part.type === "tool-approval-request" ||
      part.type === "tool-approval-response"
    ) {
      keptApprovalIds.add(part.approvalId);
    }
  }
  for (const message of keptApprovalIds.size > 0 ? messages : []) {
    if (message.role !== "assistant" || typeof message.content === "string") {
      continue;
    }
    for (const part of message.content) {
      if (
        part.type === "tool-approval-request" &&
        keptApprovalIds.has(part.approvalId)
      ) {
        keptCallIds.add(part.toolCallId);
      }
    }
  }

  return { keptCallIds: keptCallIds, keptApprovalIds: keptApprovalIds };
}

function isReasoningPart(part: AssistantPart): boolean {
  return part.type === "reasoning" || part.type === "reasoning-file";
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

// `pruneMessages` keeping the last message's calls, on messages with no reasoning left.
// A dropped call leaves a marker when `markPrunedCalls`.
function withToolCallsPruned(
  messages: ModelMessage[],
  markPrunedCalls: boolean,
): ModelMessage[] {
  const { keptCallIds, keptApprovalIds } = lastMessageKeptIds(messages);
  const pruned: ModelMessage[] = [];
  for (const [index, message] of messages.entries()) {
    if (
      index === messages.length - 1 ||
      (message.role !== "assistant" && message.role !== "tool") ||
      typeof message.content === "string"
    ) {
      if (message.content.length > 0) pruned.push(message);
      continue;
    }
    if (message.role === "tool") {
      const content = message.content.filter((part): boolean =>
        keepsPart(part, keptCallIds, keptApprovalIds),
      );
      if (content.length > 0) pruned.push({ ...message, content: content });
      continue;
    }
    const content = message.content.flatMap((part): AssistantPart[] => {
      if (keepsPart(part, keptCallIds, keptApprovalIds)) return [part];

      return markPrunedCalls && part.type === "tool-call"
        ? [prunedCallMarker(part)]
        : [];
    });
    if (content.length > 0) pruned.push({ ...message, content: content });
  }

  return pruned;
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
