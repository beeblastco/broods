"use client";

import { Button } from "@/app/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/app/components/ui/select";
import { tabHref } from "@/app/lib/navigation";
import { useNow } from "@/app/hooks/useNow";
import { useRouteIntent } from "@/app/hooks/useRouteIntent";
import { ArrowLeft } from "lucide-react";
import { usePathname } from "next/navigation";
import { AgentPicker } from "@/app/components/AgentPicker";
import { HelpMark } from "@/app/components/HelpMark";
import { SegmentedControl } from "@/app/components/SegmentedControl";
import {
  BUDGET_LEVEL_TEXT,
  type BudgetUsage,
  formatAmount,
  monthLabel,
  formatPercent,
} from "@/app/lib/allowance";
import {
  type AgentTone,
  agentTones,
  type Box,
  callsIn,
  dayLabel,
  limitUse,
  type MonthDays,
  monthDays,
  NO_SERVICE,
  percentBox,
  ranked,
  type Resource,
  RESOURCE_VIEW,
  type ResourceInfo,
  resourceInfo,
  RESOURCES,
  type ResourceUsage,
  secondsPerCall,
  serviceLabel,
  type SourceRow,
  sourceRows,
  type Span,
  squarify,
  UNATTRIBUTED,
  usedIn,
} from "@/app/lib/resourceUsage";
import { cn } from "@/app/lib/utils";
import { api } from "@broods/convex/_generated/api";
import type { Id } from "@broods/convex/_generated/dataModel";
import { budgetLevel } from "@broods/convex/model/planLimits";
import { useQuery, usePaginatedQuery } from "convex/react";
import { useQueryStates, useQueryState } from "nuqs";
import { useMemo, useState } from "react";

const PERIODS: ReadonlyArray<{ id: Period; label: string }> = [
  { id: "month", label: "Month" },
  { id: "7d", label: "7 days" },
  { id: "1d", label: "Today" },
];

// Each region's box on the grid, its width over height, and how many pixels one unit of height is.
const REGIONS: Record<Resource, RegionLayout> = {
  sandbox: { className: "h-72 md:col-span-7", aspect: 2.2, unitPx: 230 },
  mcp: { className: "h-72 md:col-span-5", aspect: 1.55, unitPx: 230 },
  storage: { className: "h-52 md:col-span-4", aspect: 1.95, unitPx: 150 },
  egress: { className: "h-52 md:col-span-4", aspect: 1.95, unitPx: 150 },
  ingress: { className: "h-52 md:col-span-4", aspect: 1.95, unitPx: 150 },
};

type Period = "month" | "7d" | "1d" | "day";

/** What a link to the tab can pin; null clears it. */
export interface ResourcePins {
  resource: Resource;
  service: string | null;
  agent: string | null;
  day: string | null;
}

interface Leaf {
  agentId: string | null;
  agentName: string;
  amount: number;
  box: Box;
}

interface RegionLayout {
  className: string;
  aspect: number;
  unitPx: number;
}

interface Tile {
  serviceKey: string;
  name: string;
  amount: number;
  box: Box;
  leaves: Leaf[];
}

interface View {
  resource: Resource;
  /** The whole project, whatever agent is picked. */
  all: SourceRow[];
  rows: SourceRow[];
  days: MonthDays;
  span: Span;
  focus: string | null;
  pinned: string | null;
  budget: BudgetUsage | null;
  toneOf: (agentId: string | null) => AgentTone;
}

// The Resources tab: each metered resource is a region, its services tiled inside by size.
export function ResourcesPanel({
  projectId,
}: {
  projectId: Id<"projects">;
}): React.JSX.Element {
  const [current] = useState((): string =>
    new Date().toISOString().slice(0, 7),
  );
  const [selected, setMonth] = useQueryState("month");
  const month =
    selected && /^\d{4}-(0[1-9]|1[0-2])$/.test(selected) && selected <= current
      ? selected
      : current;
  const usage = useQuery(api.account.resourceUsage.forMonth, {
    projectId: projectId,
    month: month,
  });
  const budget = useQuery(api.account.budget.getForActiveOrg, {});
  const [pins, setPins] = useQueryStates(RESOURCE_VIEW);

  if (usage === undefined) {
    return <p className="p-6 text-sm text-muted-foreground">Loading…</p>;
  }
  if (usage === null) {
    return (
      <p className="p-6 text-sm text-muted-foreground">
        No usage to show for this project.
      </p>
    );
  }

  return (
    <ResourcesView
      key={month}
      projectId={projectId}
      months={budget?.months}
      onMonthChange={(value): void => {
        void setMonth(value === current ? null : value);
        void setPins({ day: null, service: null });
      }}
      usage={usage}
      budget={month === current ? (budget ?? null) : null}
      days={monthDays(month)}
      pins={pins}
      onPins={(next) =>
        void setPins(next, { history: next.service ? "push" : "replace" })
      }
    />
  );
}

export function ResourcesView({
  projectId,
  months,
  onMonthChange,
  usage,
  budget,
  days,
  pins,
  onPins,
}: {
  projectId?: Id<"projects">;
  months?: string[];
  onMonthChange?: (value: string) => void;
  usage: ResourceUsage;
  budget: BudgetUsage | null;
  days: MonthDays;
  pins: ResourcePins;
  onPins: (next: Partial<ResourcePins>) => void;
}): React.JSX.Element {
  const [hovered, setHovered] = useState<string | null>(null);
  const [period, setPeriod] = useState<Exclude<Period, "day">>("month");
  const all = useMemo(
    () => sourceRows(usage, days.dayCount),
    [usage, days.dayCount],
  );
  const agents = useMemo(
    () => [
      ...new Map(
        all.flatMap((row) => (row.agent ? [[row.agent.id, row.agent]] : [])),
      ).values(),
    ],
    [all],
  );
  // A link may name an agent or a service instead of giving its id.
  const agent =
    agents.find((item) => item.id === pins.agent || item.name === pins.agent) ??
    null;
  const pinned =
    all.find(
      (row) =>
        row.serviceKey === pins.service || row.service?.name === pins.service,
    )?.serviceKey ?? null;
  const dayIndex =
    pins.day?.startsWith(days.month) === true
      ? Number(pins.day.slice(8)) - 1
      : -1;
  const pickedDay = dayIndex < 0 ? null : Math.min(dayIndex, days.today);
  const view: View = {
    resource: pins.resource,
    all: all,
    rows: agent ? all.filter((row) => row.agent?.id === agent.id) : all,
    days: days,
    span: periodSpan(pickedDay === null ? period : "day", pickedDay, days),
    focus: hovered ?? pinned,
    pinned: pinned,
    budget: budget,
    toneOf: agentTones(all),
  };

  function pickDay(index: number): void {
    onPins({
      day:
        index === pickedDay
          ? null
          : `${days.month}-${String(index + 1).padStart(2, "0")}`,
    });
  }

  function pin(serviceKey: string, from: Resource): void {
    setHovered(null);
    onPins({
      resource: from,
      service: pinned === serviceKey ? null : serviceKey,
    });
  }

  return (
    <div className="h-full min-h-0 overflow-auto">
      <main className="grid min-w-0 content-start gap-4 px-6 pt-5 pb-8">
        <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <h2 className="text-base font-semibold">Resources</h2>
          <div className="flex flex-wrap items-center gap-3">
            <AgentPicker
              agents={agents}
              agentId={agent?.id ?? null}
              toneOf={(id) => view.toneOf(id).tone}
              onPick={(id) => onPins({ agent: id })}
            />
            {months && months.length > 1 && (
              <Select
                items={months.map((m) => ({ label: monthLabel(m), value: m }))}
                value={days.month}
                onValueChange={(value): void => {
                  if (value) onMonthChange?.(value);
                }}
              >
                <SelectTrigger
                  aria-label="Month"
                  size="sm"
                  className="cursor-pointer"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {months.map((m) => (
                    <SelectItem key={m} value={m}>
                      {monthLabel(m)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            {(!months || months[0] === days.month) && (
              <SegmentedControl
                ariaLabel="Period"
                options={PERIODS}
                value={pickedDay === null ? period : "day"}
                onChange={(next) => {
                  if (next !== "day") setPeriod(next);
                  onPins({ day: null });
                }}
              />
            )}
          </div>
        </header>
        <ul aria-label="Agents" className="flex flex-wrap gap-x-4 gap-y-1">
          {agents.map((item) => (
            <li
              key={item.id}
              className="flex items-center gap-1.5 text-xs text-muted-foreground"
            >
              <span
                className={cn("size-2 rounded-sm", view.toneOf(item.id).tone)}
              />
              {item.name}
            </li>
          ))}
        </ul>
        <DayStrip view={view} picked={pickedDay} onPick={pickDay} />
        {pinned ? (
          <ResourceDetail
            projectId={projectId}
            view={view}
            agentId={agent?.id}
            onBack={(): void => onPins({ service: null })}
          />
        ) : (
          <div className="grid gap-3 md:grid-cols-12">
            {RESOURCES.map((info) => (
              <Region
                key={info.id}
                info={info}
                view={view}
                filtered={agent !== null}
                onSelect={() => onPins({ resource: info.id })}
                onHover={setHovered}
                onPin={(serviceKey) => pin(serviceKey, info.id)}
              />
            ))}
          </div>
        )}
      </main>
    </div>
  );
}

function ResourceDetail({
  projectId,
  view,
  agentId,
  onBack,
}: {
  projectId?: Id<"projects">;
  view: View;
  agentId?: string;
  onBack: () => void;
}): React.JSX.Element {
  const info = resourceInfo(view.resource);
  const now = useNow();
  const rows = view.rows.filter(
    (row) => row.serviceKey === view.pinned && row.resource === view.resource,
  );
  const amount = usedIn(rows, view.resource, view.span);
  const start = Date.parse(view.days.month + "-01T00:00:00Z");
  const day = 86400000;
  const from = start + day * view.span.from;
  const to = start + day * (view.span.to + 1);
  const cutoff = now - 90 * day;

  return (
    <section
      aria-label="Resource details"
      className="grid min-w-0 gap-4 rounded-lg border p-4 text-sm motion-safe:animate-in motion-safe:fade-in motion-safe:zoom-in-95 motion-safe:duration-200"
    >
      <div className="flex items-center justify-between gap-2">
        <Button variant="ghost" size="sm" onClick={onBack}>
          <ArrowLeft />
          Map
        </Button>
        <span className="text-muted-foreground">{info.label}</span>
      </div>
      {rows.length ? (
        <>
          <h3 className="flex flex-wrap justify-between gap-2 text-base font-semibold">
            <span className="truncate">{serviceLabel(rows[0])}</span>
            {formatAmount(amount, info.unit)}
          </h3>
          {rows.map((row) => (
            <div
              key={row.agent?.id ?? UNATTRIBUTED}
              className="flex justify-between gap-2"
            >
              <span className="truncate">
                {row.agent?.name ?? "Unassigned"}
              </span>
              <span className="tabular-nums">
                {formatAmount(
                  usedIn([row], view.resource, view.span),
                  info.unit,
                )}
              </span>
            </div>
          ))}
          {view.resource === "storage" ? (
            <p className="text-muted-foreground">
              Storage is measured by snapshot.
            </p>
          ) : projectId &&
            view.pinned &&
            view.pinned !== UNATTRIBUTED &&
            amount > 0 ? (
            to <= cutoff ? (
              <p className="text-muted-foreground">
                Trace links are kept for 90 days.
              </p>
            ) : (
              <ContributingTraces
                projectId={projectId}
                rows={rows}
                resource={view.resource}
                serviceId={view.pinned === NO_SERVICE ? undefined : view.pinned}
                agentId={agentId}
                from={from}
                to={to}
                straddlesCutoff={from < cutoff}
                amount={amount}
              />
            )
          ) : (
            <p className="text-muted-foreground">
              No linked traces for this selection.
            </p>
          )}
        </>
      ) : (
        <p>No usage for this selection.</p>
      )}
    </section>
  );
}

function ContributingTraces({
  projectId,
  rows,
  resource,
  serviceId,
  agentId,
  from,
  to,
  straddlesCutoff,
  amount,
}: {
  projectId: Id<"projects">;
  rows: SourceRow[];
  resource: Exclude<Resource, "storage">;
  serviceId?: string;
  agentId?: string;
  from: number;
  to: number;
  straddlesCutoff: boolean;
  amount: number;
}): React.JSX.Element {
  const pathname = usePathname();
  const { handlers } = useRouteIntent();
  const { results, status, loadMore } = usePaginatedQuery(
    api.account.resourceUsage.contributions,
    {
      projectId: projectId,
      resource: resource,
      serviceId: serviceId,
      agentId: agentId,
      from: from,
      to: to,
    },
    { initialNumItems: 40 },
  );
  const unit = resourceInfo(resource).unit;
  const remainder = amount - results.reduce((sum, row) => sum + row.amount, 0);

  return (
    <div className="grid min-w-0 gap-2 border-t pt-4">
      <h4 className="font-medium">Contributing traces</h4>
      {results.map((row) => (
        <div className="grid gap-1 border-b py-2" key={row.id}>
          <div className="flex flex-wrap justify-between gap-1">
            <span className="text-muted-foreground">
              {new Date(row.at).toLocaleString()} ·{" "}
              {rows.find((item) => item.agent?.id === row.agentId)?.agent
                ?.name ?? "Unassigned"}
            </span>
            <span>
              {row.traces.length > 1 ? "Shared · " : ""}
              {formatAmount(row.amount, unit)}
            </span>
          </div>
          {row.traces.map((trace) => {
            const href = tabHref(
              pathname,
              "tracing",
              "stage=" + trace.stageId,
              {
                trace: trace.traceId,
              },
            );

            return (
              <a
                className="w-fit cursor-pointer font-mono text-xs break-all text-info hover:underline"
                key={trace.stageId + trace.traceId}
                href={href}
                {...handlers(href)}
              >
                {trace.traceId}
              </a>
            );
          })}
        </div>
      ))}
      {status === "Exhausted" ? (
        remainder > 1e-10 && (
          <div className="flex justify-between gap-2 text-muted-foreground">
            <span>
              {straddlesCutoff
                ? "Older than 90 days or without a linked trace"
                : "Usage without a linked trace"}
            </span>
            {formatAmount(remainder, unit)}
          </div>
        )
      ) : status === "CanLoadMore" ? (
        <Button variant="outline" size="sm" onClick={(): void => loadMore(40)}>
          Load more
        </Button>
      ) : (
        <output>Loading traces…</output>
      )}
    </div>
  );
}

function DayStrip({
  view,
  picked,
  onPick,
}: {
  view: View;
  picked: number | null;
  onPick: (index: number) => void;
}): React.JSX.Element {
  const [hoverDay, setHoverDay] = useState<number | null>(null);
  const info = resourceInfo(view.resource);
  const rows = view.rows.filter((row) => row.resource === view.resource);
  const focus = view.focus;
  const groups = [...Map.groupBy(rows, (row) => row.agent?.id ?? null)];
  const daily = Array.from({ length: view.days.today + 1 }, (_, day) => ({
    total: rows.reduce((sum, row) => sum + row.days[day], 0),
    focused: rows
      .filter((row) => row.serviceKey === focus)
      .reduce((sum, row) => sum + row.days[day], 0),
    agents: groups.map(([agentId, own]) => ({
      agentId: agentId,
      amount: own.reduce((sum, row) => sum + row.days[day], 0),
    })),
  }));
  const max = Math.max(...daily.map((day) => day.total), 0);
  const peak = daily.findIndex((day) => day.total === max);
  const shown = hoverDay ?? picked;
  const focusName = rows.find((row) => row.serviceKey === focus);
  const label = (index: number): string => dayLabel(view.days.month, index);

  return (
    <div className="grid gap-1.5">
      <div className="flex items-baseline justify-between gap-4 text-xs text-muted-foreground">
        <span className="flex items-center gap-2 text-sm font-medium text-foreground">
          <span className={cn("size-2 rounded-sm", info.tone)} />
          {info.label} per day
        </span>
        <span className="tabular-nums">
          {shown === null
            ? `Peak ${label(peak)} · ${formatAmount(max, info.unit)}`
            : `${label(shown)} · ${formatAmount(daily[shown].total, info.unit)}${
                focusName
                  ? ` · ${formatAmount(daily[shown].focused, info.unit)} ${serviceLabel(focusName)}`
                  : ""
              }`}
        </span>
      </div>
      <fieldset
        aria-label="Days"
        className="flex h-14 items-end gap-px border-b border-border"
      >
        {Array.from({ length: view.days.dayCount }, (_, index) => {
          const day = daily[index];
          if (!day) return <span key={label(index)} className="flex-1" />;

          return (
            <button
              key={label(index)}
              type="button"
              aria-label={`${label(index)}, ${formatAmount(day.total, info.unit)}`}
              aria-pressed={picked === index}
              onPointerEnter={() => setHoverDay(index)}
              onPointerLeave={() => setHoverDay(null)}
              onClick={() => onPick(index)}
              style={{
                "--bar-height": `${max > 0 ? (day.total / max) * 100 : 0}%`,
              }}
              className={cn(
                "flex h-(--bar-height) min-h-px flex-1 cursor-pointer flex-col-reverse overflow-hidden rounded-t-xs transition-opacity duration-fast ease-snappy hover:opacity-100",
                (index < view.span.from || index > view.span.to) &&
                  "opacity-30",
              )}
            >
              {focusName ? (
                <>
                  <span
                    style={{
                      "--seg-height": `${day.total > 0 ? (day.focused / day.total) * 100 : 0}%`,
                    }}
                    className={cn(
                      "h-(--seg-height) w-full shrink-0",
                      info.tone,
                    )}
                  />
                  <span className="w-full flex-1 bg-muted-foreground/25" />
                </>
              ) : (
                day.agents.map((part) =>
                  part.amount > 0 ? (
                    <span
                      key={part.agentId ?? UNATTRIBUTED}
                      style={{
                        "--seg-height": `${(part.amount / day.total) * 100}%`,
                      }}
                      className={cn(
                        "h-(--seg-height) w-full shrink-0",
                        view.toneOf(part.agentId).tone,
                      )}
                    />
                  ) : null,
                )
              )}
            </button>
          );
        })}
      </fieldset>
      <div className="flex justify-between font-mono text-xs text-muted-foreground">
        <span>{label(0)}</span>
        <span>{label(Math.floor(view.days.dayCount / 2))}</span>
        <span>{label(view.days.dayCount - 1)}</span>
      </div>
    </div>
  );
}

function Region({
  info,
  view,
  filtered,
  onSelect,
  onHover,
  onPin,
}: {
  info: ResourceInfo;
  view: View;
  filtered: boolean;
  onSelect: () => void;
  onHover: (serviceKey: string | null) => void;
  onPin: (serviceKey: string) => void;
}): React.JSX.Element {
  const [readout, setReadout] = useState<string | null>(null);
  const layout = REGIONS[info.id];
  const rows = view.rows.filter((row) => row.resource === info.id);
  const total = usedIn(rows, info.id, view.span);
  const tiles = buildTiles(rows, info.id, view.span, layout.aspect);
  const limit = view.budget ? limitUse(info, view.budget, view.days) : null;
  const project = usedIn(view.all, info.id, { from: 0, to: view.days.today });
  const selected = view.resource === info.id;

  return (
    <section
      aria-label={info.label}
      className={cn("@container flex min-w-0 flex-col gap-2", layout.className)}
    >
      <header className="grid gap-1.5">
        <div className="flex items-baseline justify-between gap-2">
          <span className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              aria-pressed={selected}
              onClick={onSelect}
              className="flex min-w-0 cursor-pointer items-center gap-2 rounded-sm text-sm font-medium text-muted-foreground transition-colors duration-fast ease-snappy hover:text-foreground aria-pressed:text-foreground"
            >
              <span className={cn("size-2 shrink-0 rounded-sm", info.tone)} />
              <span className="truncate">{info.label}</span>
            </button>
            {info.scope && (
              <span className="hidden shrink-0 text-xs text-muted-foreground @sm:inline">
                {info.scope}
              </span>
            )}
            <HelpMark text={info.help} />
          </span>
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
            <span className="text-sm font-medium text-foreground">
              {formatAmount(total, info.unit)}
            </span>
            {limit && (
              <>
                {" · "}
                <span className={BUDGET_LEVEL_TEXT[budgetLevel(limit.percent)]}>
                  {formatPercent(limit.percent)}
                </span>
              </>
            )}
          </span>
        </div>
        {limit && (
          <div className="flex h-1 overflow-hidden rounded-full bg-foreground/10">
            <span
              style={{
                "--bar-width": barWidth(
                  Math.min(project, limit.used),
                  limit.limit,
                ),
              }}
              className="h-full w-(--bar-width) shrink-0 bg-foreground"
            />
            <span
              style={{
                "--bar-width": barWidth(limit.used - project, limit.limit),
              }}
              className="h-full w-(--bar-width) shrink-0 bg-muted-foreground/60"
            />
          </div>
        )}
      </header>
      <div
        className={cn(
          "relative min-h-0 flex-1 overflow-hidden rounded-lg border bg-card transition-colors duration-fast ease-snappy",
          selected ? "border-foreground/40" : "border-border",
        )}
        onPointerLeave={() => setReadout(null)}
      >
        {tiles.length === 0 ? (
          <p className="p-3 text-sm text-muted-foreground">
            {filtered && info.id === "storage"
              ? "Measured per workspace, not per agent."
              : "Nothing metered in this period."}
          </p>
        ) : (
          tiles.map((tile) => (
            <ServiceTile
              key={tile.serviceKey}
              tile={tile}
              info={info}
              layout={layout}
              view={view}
              onHover={onHover}
              onPin={onPin}
              onReadout={setReadout}
            />
          ))
        )}
      </div>
      <p className="h-4 truncate text-xs text-muted-foreground tabular-nums">
        {readout ?? (
          <RegionFact
            info={info}
            rows={rows}
            view={view}
            reachedOn={limit?.reachedOn ?? null}
          />
        )}
      </p>
    </section>
  );
}

// The line under a region: what explains the number, and when the limit is reached.
function RegionFact({
  info,
  rows,
  view,
  reachedOn,
}: {
  info: ResourceInfo;
  rows: SourceRow[];
  view: View;
  reachedOn: string | null;
}): React.JSX.Element {
  const total = usedIn(rows, info.id, view.span);
  const calls = callsIn(rows, view.span);
  const services = ranked(rows, info.id, view.span, (row) => row.serviceKey);
  const focused = rows.filter((row) => row.serviceKey === view.focus);
  if (focused.length > 0) {
    return <ServiceFact info={info} rows={focused} view={view} />;
  }
  const fact =
    info.id === "mcp"
      ? `${calls.toLocaleString()} calls · ${secondsPerCall(total, calls)} per call`
      : info.id === "sandbox"
        ? `${services.length} ${services.length === 1 ? "sandbox" : "sandboxes"}`
        : info.id === "storage"
          ? "Measured once a day"
          : "Sandbox network and workspace transfers are not metered";

  return (
    <>
      {fact}
      {reachedOn && (
        <span className="text-warning">
          {" "}
          · at this rate the limit is reached {reachedOn}
        </span>
      )}
    </>
  );
}

// The same line for the pinned service: its share, and for a server how its calls changed.
function ServiceFact({
  info,
  rows,
  view,
}: {
  info: ResourceInfo;
  rows: SourceRow[];
  view: View;
}): React.JSX.Element {
  const { today } = view.days;
  const amount = usedIn(rows, info.id, view.span);
  const all = usedIn(view.all, info.id, view.span);
  const calls = callsIn(rows, view.span);
  const week = { from: Math.max(0, today - 6), to: today };
  const before = { from: 0, to: today - 7 };
  const callsBefore = today >= 7 ? callsIn(rows, before) : 0;
  const agents = [
    ...new Set(rows.flatMap((row) => (row.agent ? [row.agent.name] : []))),
  ];
  const parts = [
    serviceLabel(rows[0]),
    rows[0].service?.deleted ? "deleted" : null,
    formatAmount(amount, info.unit),
    `${all > 0 ? Math.round((amount / all) * 100) : 0}%`,
    calls > 0
      ? `${calls.toLocaleString()} calls · ${secondsPerCall(amount, calls)} per call`
      : null,
    callsBefore > 0
      ? `${secondsPerCall(usedIn(rows, info.id, week), callsIn(rows, week))} last 7 days, ${secondsPerCall(usedIn(rows, info.id, before), callsBefore)} before`
      : null,
    agents.length > 1 ? `shared by ${agents.join(", ")}` : null,
  ];

  return (
    <span className="text-foreground">
      {parts.filter((part) => part !== null).join(" · ")}
    </span>
  );
}

function ServiceTile({
  tile,
  info,
  layout,
  view,
  onHover,
  onPin,
  onReadout,
}: {
  tile: Tile;
  info: ResourceInfo;
  layout: RegionLayout;
  view: View;
  onHover: (serviceKey: string | null) => void;
  onPin: (serviceKey: string) => void;
  onReadout: (readout: string | null) => void;
}): React.JSX.Element {
  const lit = view.focus === tile.serviceKey;
  const pinned = view.pinned === tile.serviceKey;
  const dim = view.focus !== null && !lit;
  const roomy =
    tile.box.w * layout.unitPx > 64 && tile.box.h * layout.unitPx > 40;
  const at = percentBox(tile.box, { x: 0, y: 0, w: layout.aspect, h: 1 });
  const shared = tile.leaves.filter((leaf) => leaf.agentId !== null).length > 1;

  return (
    <button
      type="button"
      aria-label={`${tile.name}, ${formatAmount(tile.amount, info.unit)} ${info.label}`}
      aria-pressed={pinned}
      onPointerEnter={() => onHover(tile.serviceKey)}
      onPointerLeave={() => onHover(null)}
      onFocus={() => onHover(tile.serviceKey)}
      onBlur={() => onHover(null)}
      onClick={() => onPin(tile.serviceKey)}
      style={{
        "--box-x": at.x,
        "--box-y": at.y,
        "--box-w": at.w,
        "--box-h": at.h,
      }}
      className={cn(
        "group absolute top-(--box-y) left-(--box-x) h-(--box-h) w-(--box-w) cursor-pointer p-0.5 text-left transition-opacity duration-fast ease-snappy focus-visible:z-10 focus-visible:outline-none",
        dim && "opacity-40",
      )}
    >
      <span
        className={cn(
          "relative block size-full overflow-hidden rounded-sm border transition-colors duration-fast ease-snappy group-focus-visible:border-foreground",
          pinned
            ? "border-foreground"
            : lit
              ? "border-foreground/70"
              : "border-border",
          tile.serviceKey === UNATTRIBUTED && "border-dashed",
        )}
      >
        {tile.leaves.map((leaf) => {
          const leafAt = percentBox(leaf.box, tile.box);
          const tone = view.toneOf(leaf.agentId);

          return (
            <span
              key={leaf.agentId ?? UNATTRIBUTED}
              style={{
                "--box-x": leafAt.x,
                "--box-y": leafAt.y,
                "--box-w": leafAt.w,
                "--box-h": leafAt.h,
              }}
              onPointerEnter={() =>
                onReadout(
                  `${tile.name} · ${leaf.agentName} · ${formatAmount(leaf.amount, info.unit)} · ${Math.round((leaf.amount / tile.amount) * 100)}% of ${tile.name}`,
                )
              }
              className="absolute top-(--box-y) left-(--box-x) h-(--box-h) w-(--box-w)"
            >
              <span
                className={cn(
                  "absolute inset-px rounded-xs transition duration-fast ease-snappy",
                  lit ? tone.fillLit : tone.fill,
                )}
              />
              {shared &&
                leaf.box.w * layout.unitPx > 56 &&
                leaf.box.h * layout.unitPx > 64 && (
                  <span className="absolute bottom-1 left-1.5 truncate text-xs text-muted-foreground">
                    {leaf.agentName}
                  </span>
                )}
            </span>
          );
        })}
        {roomy && (
          <span className="pointer-events-none absolute top-0 left-0 grid max-w-full p-1.5">
            <span className="truncate text-sm font-medium">{tile.name}</span>
            <span className="truncate text-xs text-muted-foreground tabular-nums">
              {formatAmount(tile.amount, info.unit)}
              {shared && " · shared"}
            </span>
          </span>
        )}
      </span>
    </button>
  );
}

function barWidth(part: number, whole: number): string {
  return `${Math.min(100, Math.max(0, (part / whole) * 100))}%`;
}

function buildTiles(
  rows: SourceRow[],
  resource: Resource,
  span: Span,
  aspect: number,
): Tile[] {
  const groups = [...Map.groupBy(rows, (row) => row.serviceKey)].map(
    ([serviceKey, own]) => ({
      serviceKey: serviceKey,
      name: serviceLabel(own[0]),
      leaves: own.map((row) => ({
        agentId: row.agent?.id ?? null,
        agentName: row.agent?.name ?? "No agent",
        value: usedIn([row], resource, span),
      })),
      value: usedIn(own, resource, span),
    }),
  );

  return squarify(groups, { x: 0, y: 0, w: aspect, h: 1 }).map((group) => ({
    serviceKey: group.item.serviceKey,
    name: group.item.name,
    amount: group.item.value,
    box: group.box,
    leaves: squarify(group.item.leaves, group.box).map(({ item, box }) => ({
      agentId: item.agentId,
      agentName: item.agentName,
      amount: item.value,
      box: box,
    })),
  }));
}

function periodSpan(
  period: Period,
  pickedDay: number | null,
  days: MonthDays,
): Span {
  switch (period) {
    case "month":
      return { from: 0, to: days.today };
    case "7d":
      return { from: Math.max(0, days.today - 6), to: days.today };
    case "1d":
      return { from: days.today, to: days.today };
    case "day":
      return { from: pickedDay ?? days.today, to: pickedDay ?? days.today };
  }
}
