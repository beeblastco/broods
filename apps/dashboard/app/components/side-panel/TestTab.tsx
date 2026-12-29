"use client";

import { CopilotTrace } from "@/app/components/copilot/CopilotTrace";
import { IconTooltip } from "@/app/components/IconTooltip";
import { MARKDOWN_IMAGE_COMPONENTS } from "@/app/components/MarkdownImage";
import type { StageDeployment } from "@/app/components/side-panel/DetailsTab";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from "@/app/components/ui/input-group";
import { QuestionCard } from "@/app/components/side-panel/QuestionCard";
import { useShortcut } from "@/app/components/ShortcutProvider";
import {
  useAgentChat,
  warmAgentChat,
  type ChatMessage,
} from "@/app/hooks/useAgentChat";
import { useStickToBottom } from "@/app/hooks/useStickToBottom";
import { tabHref } from "@/app/lib/navigation";
import { ArrowUp, RotateCcw } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { memo, useRef, useState } from "react";
import { Streamdown } from "streamdown";

export function TestTab({
  activeDeployment,
  deploymentApiKey,
  agentId,
  nodeColor,
  stageId,
}: {
  activeDeployment: StageDeployment | null | undefined;
  deploymentApiKey?: string;
  agentId: string;
  nodeColor?: string;
  stageId: string | null;
}): React.JSX.Element {
  if (activeDeployment === null) {
    return (
      <div className="flex flex-1 items-center justify-center p-4">
        <p className="text-center text-sm text-muted-foreground">
          No runtime key for this stage yet. Generate one in Details to test
          this agent.
        </p>
      </div>
    );
  }
  if (activeDeployment && !agentId) {
    return (
      <div className="flex flex-1 items-center justify-center p-4">
        <p className="text-center text-sm text-muted-foreground">
          Save this agent before testing it.
        </p>
      </div>
    );
  }
  if (!activeDeployment || !deploymentApiKey) {
    return (
      <div className="flex flex-1 items-center justify-center p-4">
        <p className="text-center text-sm text-muted-foreground">
          Loading the encrypted runtime key…
        </p>
      </div>
    );
  }

  return (
    <ChatWindow
      endpointId={activeDeployment.endpointId}
      agentId={agentId}
      apiKey={deploymentApiKey}
      projectSlug={activeDeployment.projectSlug}
      nodeColor={nodeColor}
      stageId={stageId}
      stageSlug={activeDeployment.stageSlug}
    />
  );
}

function parseSubagentSpeaker(text: string): { agentName: string } | null {
  const match = text.match(/^Subagent\s+([^:\n]+):/i);
  if (!match || !match[1]) {
    return null;
  }

  return { agentName: match[1].trim() };
}

function initialsFromName(name: string): string {
  const parts = name
    .split(/[^a-zA-Z0-9]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) return "S";

  return parts
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("");
}

function colorFromName(name: string): string {
  const palette = [
    "var(--color-avatar-1)",
    "var(--color-avatar-2)",
    "var(--color-avatar-3)",
    "var(--color-avatar-4)",
    "var(--color-avatar-5)",
    "var(--color-avatar-6)",
    "var(--color-avatar-7)",
    "var(--color-avatar-8)",
  ];
  let hash = 0;
  for (let i = 0; i < name.length; i += 1) {
    hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  }

  return palette[hash % palette.length];
}

// Memo, so a canvas URL change that re-renders the side panel skips the transcript.
const ChatWindow = memo(function ChatWindow({
  endpointId,
  agentId,
  apiKey,
  projectSlug,
  nodeColor,
  stageId,
  stageSlug,
}: {
  endpointId: string;
  agentId: string;
  apiKey: string;
  projectSlug?: string;
  nodeColor?: string;
  stageId: string | null;
  stageSlug?: string;
}): React.JSX.Element {
  const {
    messages,
    status,
    error,
    pendingQuestions,
    sendMessage,
    answerQuestions,
    resetChat,
  } = useAgentChat({
    endpointId: endpointId,
    agentId: agentId,
    apiKey: apiKey,
    projectSlug: projectSlug,
    stageSlug: stageSlug,
  });
  const [input, setInput] = useState("");
  const followRef = useRef(true);
  const { projectId } = useParams<{ projectId: string }>();
  const answerStarted = messages.at(-1)?.role === "assistant";
  const awaitingAnswer = status === "ready" && pendingQuestions.length > 0;
  // A message typed while a question waits would steer the run and leave it open.
  const composerLocked = status === "streaming" || awaitingAnswer;
  const listRef = useStickToBottom<HTMLDivElement>(
    [messages, awaitingAnswer],
    () => followRef.current,
  );

  useShortcut("panel.send", send);

  function send(): void {
    if (!input.trim() || composerLocked) return;
    void sendMessage(input);
    setInput("");
  }

  function handleSubmit(e: React.FormEvent): void {
    e.preventDefault();
    send();
  }

  return (
    <div
      className="flex flex-1 flex-col overflow-hidden"
      data-chat-state={awaitingAnswer ? "awaiting-answer" : status}
    >
      <div
        ref={listRef}
        onScroll={(e) => {
          const list = e.currentTarget;
          followRef.current =
            list.scrollHeight - list.scrollTop - list.clientHeight < 48;
        }}
        className="flex-1 overflow-y-auto p-4 space-y-4"
      >
        {messages.length === 0 && (
          <p className="text-center text-sm text-muted-foreground pt-8">
            Send a message to test the agent.
          </p>
        )}
        {messages.map((msg, i) => (
          <MessageBubble
            key={msg.id}
            message={msg}
            nodeColor={nodeColor}
            streaming={status === "streaming" && i === messages.length - 1}
            traceHref={
              msg.taskId
                ? tabHref(
                    `/${projectId}/dashboard`,
                    "tracing",
                    stageId ? `stage=${stageId}` : "",
                    { q: `task:${msg.taskId}` },
                  )
                : undefined
            }
          />
        ))}
        {status === "streaming" && !answerStarted && (
          <ThinkingIndicator nodeColor={nodeColor} />
        )}
        {awaitingAnswer && (
          <QuestionCard prompts={pendingQuestions} onAnswer={answerQuestions} />
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error.message}
          </p>
        )}
      </div>

      <form onSubmit={handleSubmit} className="shrink-0 p-3">
        <InputGroup className="rounded-lg">
          <InputGroupTextarea
            aria-label="Message"
            value={input}
            onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) =>
              setInput(e.target.value)
            }
            onKeyDown={(e: React.KeyboardEvent<HTMLTextAreaElement>) => {
              if (
                e.key === "Enter" &&
                !e.shiftKey &&
                !e.nativeEvent.isComposing
              ) {
                e.preventDefault();
                send();
              }
            }}
            placeholder={
              awaitingAnswer
                ? "Answer the question above to continue"
                : "Message…"
            }
            disabled={composerLocked}
            onFocus={warmAgentChat}
            rows={1}
            className="max-h-40 min-h-0 py-2.5 text-base md:text-sm"
          />
          <InputGroupAddon align="block-end" className="pt-0">
            <div className="flex w-full items-center justify-between">
              <IconTooltip label="New chat">
                <InputGroupButton
                  size="icon-xs"
                  variant="ghost"
                  className="cursor-pointer"
                  onClick={() => {
                    // An emptied list fires no scroll event, so follow must be re-armed here.
                    followRef.current = true;
                    resetChat();
                  }}
                >
                  <RotateCcw className="size-3.5" />
                </InputGroupButton>
              </IconTooltip>
              <IconTooltip label="Send">
                <InputGroupButton
                  type="submit"
                  size="icon-xs"
                  variant="default"
                  disabled={!input.trim() || composerLocked}
                  className="cursor-pointer rounded-sm"
                >
                  <ArrowUp className="size-3.5" />
                </InputGroupButton>
              </IconTooltip>
            </div>
          </InputGroupAddon>
        </InputGroup>
      </form>
    </div>
  );
});

function AgentAvatar({
  color,
  label,
}: {
  color?: string;
  label?: string;
}): React.JSX.Element {
  return (
    <span
      className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-(--avatar-color)"
      style={{ "--avatar-color": color ?? "var(--color-canvas-agent)" }}
    >
      {label && (
        <span className="text-xs font-semibold leading-none text-white">
          {label}
        </span>
      )}
    </span>
  );
}

const MessageBubble = memo(function MessageBubble({
  message,
  nodeColor,
  streaming,
  traceHref,
}: {
  message: ChatMessage;
  nodeColor?: string;
  /** The reply still arriving: its trace stays open and its steps can still run. */
  streaming: boolean;
  /** This turn's run in Tracing, once the gateway named it. */
  traceHref?: string;
}): React.JSX.Element | null {
  if (message.role === "user") {
    return (
      <div className="flex justify-end">
        <div className="max-w-[85%] rounded-lg bg-primary px-3 py-1.5 text-sm text-primary-foreground whitespace-pre-wrap">
          {message.text}
        </div>
      </div>
    );
  }

  const subagentSpeaker = parseSubagentSpeaker(message.text);
  const avatarColor = subagentSpeaker
    ? colorFromName(subagentSpeaker.agentName)
    : nodeColor;
  const avatarLabel = subagentSpeaker
    ? initialsFromName(subagentSpeaker.agentName)
    : "";
  const text = subagentSpeaker
    ? message.text.replace(/^Subagent\s+[^:\n]+:\s*/i, "")
    : message.text;
  if (!text.trim() && message.trace.length === 0) return null;

  return (
    <div className="flex items-start gap-2">
      <AgentAvatar color={avatarColor} label={avatarLabel} />
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        {subagentSpeaker && (
          <p className="text-sm font-medium text-muted-foreground">
            Subagent {subagentSpeaker.agentName}
          </p>
        )}
        <CopilotTrace
          answeredAt={message.answeredAt}
          openFailed
          pending={streaming}
          startedAt={message.startedAt}
          trace={message.trace}
        />
        {text.trim() && (
          <Streamdown
            components={MARKDOWN_IMAGE_COMPONENTS}
            className="markdown-lists min-w-0 text-sm [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 [&_code]:whitespace-pre-wrap [&_code]:wrap-break-word [&_pre]:max-w-full [&_pre]:overflow-x-auto"
          >
            {text}
          </Streamdown>
        )}
        {traceHref && !streaming && (
          <Link
            href={traceHref}
            prefetch={false}
            className="w-fit cursor-pointer text-sm text-muted-foreground hover:text-foreground hover:underline"
          >
            Open trace
          </Link>
        )}
      </div>
    </div>
  );
});

function ThinkingIndicator({
  nodeColor,
}: {
  nodeColor?: string;
}): React.JSX.Element {
  return (
    <div className="flex items-start gap-2">
      <AgentAvatar color={nodeColor} />
      <div className="text-sm text-muted-foreground">Thinking…</div>
    </div>
  );
}
