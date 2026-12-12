"use client";

import { IconTooltip } from "@/app/components/IconTooltip";
import { MARKDOWN_IMAGE_COMPONENTS } from "@/app/components/MarkdownImage";
import type { StageDeployment } from "@/app/components/side-panel/DetailsTab";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/app/components/ui/collapsible";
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
import type { DockToolStep } from "@/app/lib/dockTrace";
import { formatDuration } from "@/app/lib/formatTime";
import {
  ArrowUp,
  ChevronRight,
  RotateCcw,
  Terminal,
  Wrench,
} from "lucide-react";
import { memo, useMemo, useRef, useState } from "react";
import { Streamdown } from "streamdown";
import * as z from "zod/mini";

// AI SDK ToolResultOutput: a "content" result and its image part.
const contentToolOutput = z.looseObject({
  type: z.literal("content"),
  value: z.array(z.unknown()),
});
const toolImagePart = z.object({
  type: z.literal("image-data"),
  data: z.string(),
  mediaType: z.string(),
});

export function TestTab({
  activeDeployment,
  deploymentApiKey,
  agentId,
  nodeColor,
}: {
  activeDeployment: StageDeployment | undefined;
  deploymentApiKey?: string;
  agentId: string;
  nodeColor?: string;
}): React.JSX.Element {
  if (!activeDeployment) {
    return (
      <div className="flex flex-1 items-center justify-center p-4">
        <p className="text-center text-xs text-muted-foreground">
          No runtime key for this stage yet. Generate one in Details to test
          this agent.
        </p>
      </div>
    );
  }
  if (!agentId) {
    return (
      <div className="flex flex-1 items-center justify-center p-4">
        <p className="text-center text-xs text-muted-foreground">
          Save this agent before testing it.
        </p>
      </div>
    );
  }
  if (!deploymentApiKey) {
    return (
      <div className="flex flex-1 items-center justify-center p-4">
        <p className="text-center text-xs text-muted-foreground">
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

function ChatWindow({
  endpointId,
  agentId,
  apiKey,
  projectSlug,
  nodeColor,
  stageSlug,
}: {
  endpointId: string;
  agentId: string;
  apiKey: string;
  projectSlug?: string;
  nodeColor?: string;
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
          <p className="text-center text-xs text-muted-foreground pt-8">
            Send a message to test the agent.
          </p>
        )}
        {messages.map((msg, i) => (
          <MessageBubble
            key={msg.id}
            message={msg}
            nodeColor={nodeColor}
            streaming={status === "streaming" && i === messages.length - 1}
          />
        ))}
        {status === "streaming" && !answerStarted && (
          <ThinkingIndicator nodeColor={nodeColor} />
        )}
        {awaitingAnswer && (
          <QuestionCard prompts={pendingQuestions} onAnswer={answerQuestions} />
        )}
        {error && (
          <p role="alert" className="text-xs text-destructive">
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
                : "Message..."
            }
            disabled={composerLocked}
            onFocus={warmAgentChat}
            rows={1}
            className="max-h-40 min-h-0 py-2.5 text-sm"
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
}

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
        <span className="text-3xs font-semibold leading-none text-white">
          {label}
        </span>
      )}
    </span>
  );
}

function splitToolImages(output: unknown): { images: string[]; rest: unknown } {
  const content = contentToolOutput.safeParse(output);
  if (!content.success) {
    return { images: [], rest: output };
  }
  const images: string[] = [];
  const rest: unknown[] = [];
  for (const part of content.data.value) {
    const image = toolImagePart.safeParse(part);
    if (image.success) {
      images.push(`data:${image.data.mediaType};base64,${image.data.data}`);
    } else {
      rest.push(part);
    }
  }

  return { images: images, rest: { ...content.data, value: rest } };
}

function formatToolValue(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }

  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function toolState(step: DockToolStep): string {
  if (step.error !== undefined) return "output-error";

  return step.endedAt === undefined ? "input-available" : "output-available";
}

const MessageBubble = memo(function MessageBubble({
  message,
  nodeColor,
  streaming,
}: {
  message: ChatMessage;
  nodeColor?: string;
  /** The reply still arriving: its last reasoning step is open. */
  streaming: boolean;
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
          <p className="text-xs font-medium text-muted-foreground">
            Subagent {subagentSpeaker.agentName}
          </p>
        )}
        {message.trace.map((step, index) =>
          step.kind === "reasoning" ? (
            <ReasoningBlock
              key={step.id}
              text={step.text}
              isStreaming={
                streaming && index === message.trace.length - 1 && !text
              }
              ms={step.ms}
            />
          ) : (
            <ToolInvocationBlock
              key={step.id}
              toolName={step.name}
              input={step.input ?? {}}
              output={
                step.endedAt === undefined
                  ? undefined
                  : (step.error ?? step.output ?? null)
              }
              state={toolState(step)}
              isError={step.error !== undefined}
              ms={step.ms}
            />
          ),
        )}
        {text.trim() && (
          <Streamdown
            components={MARKDOWN_IMAGE_COMPONENTS}
            className="min-w-0 text-sm [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 [&_code]:whitespace-pre-wrap [&_code]:wrap-break-word [&_pre]:max-w-full [&_pre]:overflow-x-auto"
          >
            {text}
          </Streamdown>
        )}
      </div>
    </div>
  );
});

function ReasoningBlock({
  text,
  isStreaming,
  ms,
}: {
  text: string;
  isStreaming: boolean;
  ms?: number;
}): React.JSX.Element {
  const preRef = useStickToBottom<HTMLPreElement>(
    [text, isStreaming],
    () => isStreaming,
  );

  const [userOverride, setUserOverride] = useState<boolean | null>(null);
  const open = userOverride ?? isStreaming;

  return (
    <Collapsible open={open} onOpenChange={setUserOverride}>
      <CollapsibleTrigger className="group flex w-full cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted/50 transition-colors">
        <ChevronRight className="size-3 shrink-0 transition-transform group-data-panel-open:rotate-90" />
        <span className="font-medium">
          {isStreaming ? "Thinking..." : "Thinking"}
        </span>
        {ms !== undefined && (
          <span className="ml-auto tabular-nums">{formatDuration(ms)}</span>
        )}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="ml-5 mt-1 rounded-md border border-run-reasoning/20 bg-run-reasoning/5 px-2.5 py-2">
          <pre
            ref={preRef}
            className="max-h-40 max-w-full overflow-y-auto overflow-x-auto whitespace-pre-wrap wrap-break-word font-mono text-xs text-muted-foreground"
          >
            {text || "..."}
          </pre>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function ToolInvocationBlock({
  toolName,
  input,
  output,
  state,
  isError,
  ms,
}: {
  toolName: string;
  input: unknown;
  output: unknown;
  state: string;
  isError: boolean;
  ms?: number;
}): React.JSX.Element {
  const hasOutput = output !== undefined;
  // Re-rendered per streamed chunk, and a screenshot's data URL is hundreds of KB.
  const result = useMemo(() => splitToolImages(output), [output]);
  const isRunning = state === "input-available";

  const [userOverride, setUserOverride] = useState<boolean | null>(null);
  const open = userOverride ?? !hasOutput;

  return (
    <Collapsible open={open} onOpenChange={setUserOverride}>
      <CollapsibleTrigger
        className={`group flex w-full cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1.5 text-xs transition-colors ${
          isError
            ? "border-destructive/30 bg-destructive/5 hover:bg-destructive/10"
            : hasOutput
              ? "border-success/30 bg-success/5 hover:bg-success/10"
              : "border-info/30 bg-info/5 hover:bg-info/10"
        }`}
      >
        <ChevronRight className="size-3 shrink-0 transition-transform group-data-panel-open:rotate-90" />
        <Wrench className="size-3 shrink-0" />
        <span className="font-medium text-foreground">{toolName}</span>
        <span className="ml-auto flex items-center gap-1.5 text-muted-foreground">
          {isRunning && "running..."}
          {state === "output-available" && "done"}
          {state === "output-error" && "error"}
          {ms !== undefined && (
            <span className="tabular-nums">{formatDuration(ms)}</span>
          )}
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="ml-5 mt-1 flex flex-col gap-1.5">
          <div className="rounded-md border border-info/20 bg-info/5 px-2.5 py-2">
            <p className="mb-1 flex items-center gap-1 text-3xs font-medium uppercase tracking-wider text-info">
              <Terminal className="size-2.5" />
              Request
            </p>
            <pre className="max-h-40 max-w-full overflow-y-auto overflow-x-auto whitespace-pre-wrap wrap-break-word font-mono text-xs text-foreground">
              {formatToolValue(input)}
            </pre>
          </div>

          {hasOutput && (
            <div
              className={`rounded-md border px-2.5 py-2 ${
                isError
                  ? "border-destructive/20 bg-destructive/5"
                  : "border-success/20 bg-success/5"
              }`}
            >
              <p
                className={`mb-1 flex items-center gap-1 text-3xs font-medium uppercase tracking-wider ${
                  isError ? "text-destructive" : "text-success"
                }`}
              >
                <Terminal className="size-2.5" />
                {isError ? "Error" : "Result"}
              </p>
              {result.images.map((src, index) => (
                // oxlint-disable-next-line nextjs/no-img-element -- a data URL: nothing to optimize
                <img
                  // oxlint-disable-next-line react/no-array-index-key -- fixed result images
                  key={index}
                  src={src}
                  alt={`${toolName} result ${index + 1}`}
                  className="mb-1.5 max-h-64 w-auto rounded-md border"
                />
              ))}
              <pre className="max-h-40 max-w-full overflow-y-auto overflow-x-auto whitespace-pre-wrap wrap-break-word font-mono text-xs text-foreground">
                {formatToolValue(result.rest)}
              </pre>
            </div>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function ThinkingIndicator({
  nodeColor,
}: {
  nodeColor?: string;
}): React.JSX.Element {
  return (
    <div className="flex items-start gap-2">
      <AgentAvatar color={nodeColor} />
      <div className="text-sm text-muted-foreground">Thinking...</div>
    </div>
  );
}
