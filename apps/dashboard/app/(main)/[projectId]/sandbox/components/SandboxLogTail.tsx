"use client";

// One MicroVM's guest output via the CloudWatch-to-Loki bridge: lines land seconds late.

import { CONNECTION_TONE, StatusDot } from "@/app/components/StatusDot";
import {
  entryKey,
  useObservabilityStream,
  type ObservabilityLogEntry,
} from "@/app/hooks/useObservabilityStream";
import { formatTime } from "@/app/lib/formatTime";
import { cn } from "@/app/lib/utils";
import Link from "next/link";

const BACKFILL = 200;
// Every line is drawn, so fewer than the stream holds.
const MAX_LINES = 2_000;
// Core writes "-" for a run with no deployment scope (channel, cron).
const UNSCOPED = "-";

// Branded so it cannot swap with the panel's `Id<"sandboxConfigs">` (also called `sandboxId`):
// the gateway's UUID check would fail and the tail render empty. Only `sandboxLogId` mints one.
export type SandboxLogId = string & { readonly __brand: "sandboxLogId" };

export interface SandboxObservabilityScope {
  projectSlug: string;
  stageSlug: string;
  apiKey: string | undefined;
}

interface Props {
  logSandboxId: SandboxLogId;
  scope: SandboxObservabilityScope | null;
  monitoringHref: string;
}

// From `<accountId>/<project>/<stage>/<uuid>/<mac>`. None for an unscoped run: the gateway
// scopes every query on project and stage, so its lines can never match.
export function sandboxLogId(
  logStream: string | undefined,
): SandboxLogId | undefined {
  if (logStream === undefined) return undefined;
  const [, project, stage, id] = logStream.split("/");
  const scoped = project !== UNSCOPED && stage !== UNSCOPED;

  return scoped && id ? (id as SandboxLogId) : undefined;
}

export function SandboxLogTail({
  logSandboxId,
  scope,
  monitoringHref,
}: Props): React.JSX.Element {
  const { entries, status, error } = useObservabilityStream({
    stream: "logs",
    projectSlug: scope?.projectSlug,
    stageSlug: scope?.stageSlug,
    apiKey: scope?.apiKey,
    backfill: BACKFILL,
    minLevel: "DEBUG",
    sandboxId: logSandboxId,
  });

  if (!scope?.apiKey) {
    return (
      <p className="text-sm text-muted-foreground">
        Streaming sandbox output needs this stage&apos;s runtime key.{" "}
        <Link
          href={monitoringHref}
          className="cursor-pointer text-foreground underline underline-offset-2"
        >
          Generate one in Monitoring
        </Link>
        , then reopen this tab.
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <span className="font-mono">{logSandboxId}</span>
        <span className="inline-flex items-center gap-1.5">
          {status === "error" && (
            <span className="text-destructive">{error ?? "stream error"}</span>
          )}
          <StatusDot tone={CONNECTION_TONE[status]} label={status} />
        </span>
      </div>
      <TerminalLines
        entries={entries.slice(0, MAX_LINES).toReversed()}
        empty="No output yet. Guest stdout and stderr appear here a few seconds after the sandbox writes them."
      />
    </div>
  );
}

/** Sandbox output as a terminal, in the order given; `selected` stands out. */
export function TerminalLines({
  empty,
  entries,
  selected,
}: {
  empty?: string;
  entries: readonly ObservabilityLogEntry[];
  selected?: ObservabilityLogEntry;
}): React.JSX.Element {
  return (
    <div className="max-h-[70vh] overflow-auto rounded-lg border border-border bg-terminal-background p-3 font-mono text-mono text-terminal-foreground scheme-dark">
      {entries.length === 0 && <p className="text-terminal-muted">{empty}</p>}
      {entries.map((entry) => (
        <div
          key={entryKey(entry)}
          className={cn(
            "flex gap-3 whitespace-pre-wrap wrap-anywhere render-lazy",
            entry === selected && "font-semibold",
          )}
        >
          <span className="shrink-0 text-terminal-subtle tabular-nums">
            {formatTime(entry.ts)}
          </span>
          <span>{entry.message}</span>
        </div>
      ))}
    </div>
  );
}
