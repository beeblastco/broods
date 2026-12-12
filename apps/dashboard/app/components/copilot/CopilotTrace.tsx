"use client";

import { MARKDOWN_IMAGE_COMPONENTS } from "@/app/components/MarkdownImage";
import { StatusDot, type StatusTone } from "@/app/components/StatusDot";
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceLine,
  TraceTitle,
} from "@/app/components/ui/trace";
import type { DockToolStep, DockTracePart } from "@/app/lib/dockTrace";
import { formatDuration } from "@/app/lib/formatTime";
import dynamic from "next/dynamic";
import { useMemo, useState } from "react";
import * as z from "zod/mini";

const MAX_PAYLOAD_CHARS = 4096;

// Heavy (Shiki), so it loads with the first reasoning, not with the page.
const Streamdown = dynamic(
  () => import("streamdown").then((m) => m.Streamdown),
  { ssr: false },
);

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

const STEP_LABEL: Record<"ended" | "error" | "ok" | "running", string> = {
  ended: "Stopped",
  error: "Failed",
  ok: "Done",
  running: "Running",
};

/** An answer's reasoning and tool steps in one row, open while it works and folded after. */
export function CopilotTrace({
  answeredAt,
  openFailed = false,
  pending,
  startedAt,
  trace,
}: {
  answeredAt?: number;
  /** A failed step starts open, so its error shows when the trace is unfolded. */
  openFailed?: boolean;
  pending: boolean;
  startedAt?: number;
  trace: readonly DockTracePart[];
}): React.JSX.Element | null {
  const [toggled, setToggled] = useState<boolean | null>(null);
  if (trace.length === 0) return null;

  const tools = trace.filter((part) => part.kind === "tool").length;
  const seconds =
    answeredAt !== undefined && startedAt !== undefined
      ? `${Math.max(1, Math.round((answeredAt - startedAt) / 1000))}s`
      : null;
  const status = seconds
    ? `${tools > 0 ? "Worked" : "Thought"} for ${seconds}`
    : tools > 0
      ? "Working..."
      : "Thinking...";
  const summary =
    tools > 0
      ? `${status} · ${tools} ${tools === 1 ? "tool" : "tools"}`
      : status;

  return (
    <div data-dock-trace className="mb-2">
      <TraceCollapsible
        open={toggled ?? answeredAt === undefined}
        onOpenChange={(open) => setToggled(open)}
      >
        <TraceCollapsibleTrigger>
          <TraceLine size="sm">
            <TraceTitle>{summary}</TraceTitle>
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent size="sm">
          <Trace>
            {trace.map((part) =>
              part.kind === "reasoning" ? (
                <div key={part.id} data-dock-reasoning className="min-w-0">
                  <Streamdown
                    components={MARKDOWN_IMAGE_COMPONENTS}
                    className="wrap-break-word text-sm text-muted-foreground [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 [&_code]:whitespace-pre-wrap [&_code]:wrap-break-word [&_pre]:max-w-full [&_pre]:overflow-x-auto"
                  >
                    {part.text}
                  </Streamdown>
                </div>
              ) : (
                <ToolStep
                  key={part.id}
                  openFailed={openFailed}
                  pending={pending}
                  step={part}
                />
              ),
            )}
          </Trace>
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </div>
  );
}

function Payload({
  label,
  value,
}: {
  label: string;
  value: unknown;
}): React.JSX.Element {
  // Re-rendered per streamed chunk, and a screenshot's data URL is hundreds of KB.
  const { images, rest } = useMemo(() => splitToolImages(value), [value]);
  const text = typeof rest === "string" ? rest : JSON.stringify(rest, null, 2);
  const cut = text.length > MAX_PAYLOAD_CHARS;

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-xs">{label}</span>
      {images.map((src, index) => (
        // oxlint-disable-next-line nextjs/no-img-element -- a data URL: nothing to optimize
        <img
          // oxlint-disable-next-line react/no-array-index-key -- fixed result images
          key={index}
          src={src}
          alt={`${label} image ${index + 1}`}
          className="max-h-64 w-auto rounded-md border"
        />
      ))}
      <pre className="max-h-60 overflow-auto rounded-md bg-muted p-2 font-mono text-xs whitespace-pre-wrap wrap-break-word text-foreground">
        {cut ? text.slice(0, MAX_PAYLOAD_CHARS) : text}
      </pre>
      {cut && (
        <span className="text-xs">
          First 4 KB of {Math.ceil(text.length / 1024)} KB shown.
        </span>
      )}
    </div>
  );
}

// A step the stream never closed (a question, an approval, a dropped stream) stops with its answer.
function ToolStep({
  openFailed,
  pending,
  step,
}: {
  openFailed: boolean;
  pending: boolean;
  step: DockToolStep;
}): React.JSX.Element {
  const [toggled, setToggled] = useState<boolean | null>(null);
  const tone: Extract<StatusTone, "ended" | "error" | "ok" | "running"> =
    step.error
      ? "error"
      : step.endedAt !== undefined
        ? "ok"
        : pending
          ? "running"
          : "ended";

  return (
    <TraceCollapsible
      data-dock-step={tone}
      open={toggled ?? (openFailed && tone === "error")}
      onOpenChange={(open) => setToggled(open)}
    >
      <TraceCollapsibleTrigger>
        <TraceLine size="sm" status={tone === "error" ? "error" : undefined}>
          <StatusDot tone={tone} label={STEP_LABEL[tone]} />
          <TraceTitle>{step.title}</TraceTitle>
          {step.endedAt !== undefined && (
            <TraceDescription>
              {formatDuration(step.ms ?? step.endedAt - step.startedAt)}
            </TraceDescription>
          )}
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent size="sm">
        <div className="flex flex-col gap-2">
          {step.input !== undefined && (
            <Payload label="Input" value={step.input} />
          )}
          {step.error ? (
            <Payload label="Error" value={step.error} />
          ) : (
            step.output !== undefined && (
              <Payload label="Output" value={step.output} />
            )
          )}
        </div>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

function splitToolImages(output: unknown): { images: string[]; rest: unknown } {
  const content = contentToolOutput.safeParse(output);
  if (!content.success) return { images: [], rest: output };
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
