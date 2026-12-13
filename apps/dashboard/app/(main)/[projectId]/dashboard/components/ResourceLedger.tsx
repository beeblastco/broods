"use client";

import { Button } from "@/app/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/app/components/ui/table";
import { useRouteIntent } from "@/app/hooks/useRouteIntent";
import { formatAmount, monthLabel } from "@/app/lib/allowance";
import { tabHref } from "@/app/lib/navigation";
import {
  type AgentTone,
  agentTones,
  callsIn,
  type MonthDays,
  monthDays,
  type Resource,
  type ResourceInfo,
  RESOURCES,
  type ResourceUsage,
  secondsPerCall,
  serviceLabel,
  type SourceRow,
  sourceRows,
  type Span,
  UNATTRIBUTED,
  usedIn,
} from "@/app/lib/resourceUsage";
import { cn } from "@/app/lib/utils";
import { api } from "@broods/convex/_generated/api";
import type { Id } from "@broods/convex/_generated/dataModel";
import { useQuery } from "convex/react";
import { ArrowRight, ChevronRight } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useState } from "react";

// Rows shown under a resource before the rest folds into the Resources tab.
const TOP = 3;

// The fast view under the Resources table: this month by agent and service.
export function ResourceLedger({
  projectId,
}: {
  projectId: Id<"projects">;
}): React.JSX.Element | null {
  const [month] = useState((): string => new Date().toISOString().slice(0, 7));
  const usage = useQuery(api.account.resourceUsage.forMonth, {
    projectId: projectId,
    month: month,
  });
  const search = useSearchParams().toString();
  if (!usage) return null;

  return (
    <ResourceLedgerView
      usage={usage}
      days={monthDays(month)}
      hrefFor={(resource) =>
        tabHref(
          `/${projectId}/dashboard`,
          "resources",
          search,
          resource ? { resource: resource } : {},
        )
      }
    />
  );
}

export function ResourceLedgerView({
  usage,
  days,
  hrefFor,
}: {
  usage: ResourceUsage;
  days: MonthDays;
  hrefFor: (resource?: Resource) => string;
}): React.JSX.Element | null {
  const { handlers } = useRouteIntent();
  const [open, setOpen] = useState<ReadonlySet<Resource>>(
    new Set<Resource>(["sandbox", "mcp"]),
  );
  const rows = sourceRows(usage, days.dayCount);
  if (rows.length === 0) return null;
  const toneOf = agentTones(rows);

  return (
    <section className="grid min-w-0 gap-4 *:min-w-0">
      <div className="flex items-center justify-between gap-4">
        <div className="flex items-baseline gap-2">
          <h2 className="text-sm font-semibold text-foreground">
            By agent and service
          </h2>
          <span className="text-xs text-muted-foreground">
            This project · {monthLabel(days.month)}
          </span>
        </div>
        <Button
          nativeButton={false}
          render={
            <Link href={hrefFor()} prefetch={false} {...handlers(hrefFor())} />
          }
          size="xs"
          variant="ghost"
          className="cursor-pointer"
        >
          See more
          <ArrowRight data-icon="inline-end" />
        </Button>
      </div>
      <div className="overflow-hidden rounded-lg border border-border bg-card">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Resource</TableHead>
              <TableHead className="w-40">Agent</TableHead>
              <TableHead className="w-28 text-right">Used</TableHead>
              <TableHead className="w-56">Share</TableHead>
              <TableHead className="w-52">Per day</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {RESOURCES.map((info) => (
              <ResourceRows
                key={info.id}
                info={info}
                rows={rows.filter((row) => row.resource === info.id)}
                days={days}
                toneOf={toneOf}
                open={open.has(info.id)}
                onToggle={() =>
                  setOpen((current) => {
                    const next = new Set(current);
                    if (!next.delete(info.id)) next.add(info.id);

                    return next;
                  })
                }
              />
            ))}
          </TableBody>
        </Table>
      </div>
    </section>
  );
}

function ResourceRows({
  info,
  rows,
  days,
  toneOf,
  open,
  onToggle,
}: {
  info: ResourceInfo;
  rows: SourceRow[];
  days: MonthDays;
  toneOf: (agentId: string | null) => AgentTone;
  open: boolean;
  onToggle: () => void;
}): React.JSX.Element {
  const span = { from: 0, to: days.today };
  const total = usedIn(rows, info.id, span);
  const sources = rows
    .map((row) => ({ row: row, amount: usedIn([row], info.id, span) }))
    .filter((source) => source.amount > 0)
    .sort((a, b) => b.amount - a.amount);
  const calls = callsIn(rows, span);

  return (
    <>
      <TableRow
        tabIndex={0}
        aria-expanded={open}
        className="cursor-pointer"
        onClick={onToggle}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          onToggle();
        }}
      >
        <TableCell>
          <span className="flex items-center gap-2">
            <ChevronRight
              className={cn(
                "size-3 shrink-0 text-muted-foreground transition",
                open && "rotate-90",
              )}
            />
            <span className={cn("size-2 shrink-0 rounded-sm", info.tone)} />
            <span className="font-medium">{info.label}</span>
            {info.scope && (
              <span className="text-2xs text-muted-foreground">
                {info.scope}
              </span>
            )}
          </span>
        </TableCell>
        <TableCell>
          <span className="text-2xs text-muted-foreground tabular-nums">
            {info.id === "mcp" && calls > 0
              ? `${calls.toLocaleString()} calls · ${secondsPerCall(total, calls)} each`
              : ""}
          </span>
        </TableCell>
        <TableCell className="text-right">
          <span className="font-medium tabular-nums">
            {formatAmount(total, info.unit)}
          </span>
        </TableCell>
        <TableCell>
          <ShareBar
            rows={rows}
            resource={info.id}
            span={span}
            of={total}
            toneOf={toneOf}
            whole
          />
        </TableCell>
        <TableCell>
          <DayBars rows={rows} today={days.today} tone={info.tone} strong />
        </TableCell>
      </TableRow>
      {open &&
        sources.slice(0, TOP).map(({ row, amount }) => (
          <TableRow key={`${row.serviceKey}:${row.agent?.id ?? UNATTRIBUTED}`}>
            <TableCell>
              <span
                className={cn(
                  "block truncate pl-7",
                  row.service === null && "text-muted-foreground",
                )}
              >
                {serviceLabel(row)}
              </span>
            </TableCell>
            <TableCell>
              <span className="flex items-center gap-2">
                <span
                  className={cn(
                    "size-2 shrink-0 rounded-sm",
                    toneOf(row.agent?.id ?? null).tone,
                  )}
                />
                {row.agent ? (
                  <span className="truncate">{row.agent.name}</span>
                ) : (
                  <span className="text-muted-foreground">–</span>
                )}
              </span>
            </TableCell>
            <TableCell className="text-right">
              <span className="tabular-nums">
                {formatAmount(amount, info.unit)}
              </span>
            </TableCell>
            <TableCell>
              <ShareBar
                rows={[row]}
                resource={info.id}
                span={span}
                of={total}
                toneOf={toneOf}
              />
            </TableCell>
            <TableCell>
              <DayBars
                rows={[row]}
                today={days.today}
                tone={info.tone}
                strong={false}
              />
            </TableCell>
          </TableRow>
        ))}
      {open && sources.length > TOP && (
        <TableRow>
          <TableCell colSpan={5}>
            <span className="pl-7 text-2xs text-muted-foreground">
              {sources.length - TOP} more in Resources
            </span>
          </TableCell>
        </TableRow>
      )}
      {open && sources.length === 0 && (
        <TableRow>
          <TableCell colSpan={5}>
            <span className="pl-7 text-2xs text-muted-foreground">
              Nothing metered this month.
            </span>
          </TableCell>
        </TableRow>
      )}
    </>
  );
}

// Width is the share of the resource; the segments say which agents made it.
function ShareBar({
  rows,
  resource,
  span,
  of,
  toneOf,
  whole = false,
}: {
  rows: SourceRow[];
  resource: Resource;
  span: Span;
  of: number;
  toneOf: (agentId: string | null) => AgentTone;
  whole?: boolean;
}): React.JSX.Element {
  const parts = [...Map.groupBy(rows, (row) => row.agent?.id ?? null)].map(
    ([agentId, own]) => ({
      agentId: agentId,
      amount: usedIn(own, resource, span),
    }),
  );
  const amount = parts.reduce((sum, part) => sum + part.amount, 0);

  return (
    <span className="flex items-center gap-2">
      <span className="flex h-1.5 flex-1 overflow-hidden rounded-full bg-foreground/10">
        {of > 0 &&
          parts.map((part) => (
            <span
              key={part.agentId ?? UNATTRIBUTED}
              style={{ "--bar-width": `${(part.amount / of) * 100}%` }}
              className={cn(
                "h-full w-(--bar-width) shrink-0",
                toneOf(part.agentId).tone,
              )}
            />
          ))}
      </span>
      <span className="w-9 shrink-0 text-right text-muted-foreground tabular-nums">
        {whole || of <= 0 ? "" : `${Math.round((amount / of) * 100)}%`}
      </span>
    </span>
  );
}

function DayBars({
  rows,
  today,
  tone,
  strong,
}: {
  rows: SourceRow[];
  today: number;
  tone: string;
  strong: boolean;
}): React.JSX.Element {
  const daily = Array.from({ length: today + 1 }, (_, day) => ({
    day: day,
    amount: rows.reduce((sum, row) => sum + row.days[day], 0),
  }));
  const peak = Math.max(...daily.map((entry) => entry.amount), 0);

  return (
    <span className="flex h-5 items-end gap-px">
      {daily.map((entry) => (
        <span
          key={entry.day}
          style={{
            "--bar-height": `${peak > 0 ? (entry.amount / peak) * 100 : 0}%`,
          }}
          className={cn(
            "h-(--bar-height) min-h-px flex-1",
            tone,
            !strong && "opacity-50",
          )}
        />
      ))}
    </span>
  );
}
