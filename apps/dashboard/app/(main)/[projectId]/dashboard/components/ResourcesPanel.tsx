"use client";

import { BarStrip } from "@/app/components/BarStrip";
import { HelpMark } from "@/app/components/HelpMark";
import { SegmentedControl } from "@/app/components/SegmentedControl";
import { Button } from "@/app/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/app/components/ui/select";
import {
  BUDGET_LEVEL_TEXT,
  billingReset,
  type BudgetUsage,
  formatAmount,
  formatDay,
  formatPercent,
  monthLabel,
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
import { useQuery } from "convex/react";
import { X } from "lucide-react";
import { useQueryStates } from "nuqs";
import { useMemo, useState } from "react";

const ALL_AGENTS = "all";

const PERIODS: ReadonlyArray<{ id: Period; label: string }> = [
  { id: "month", label: "Month" },
  { id: "7d", label: "7 days" },
  { id: "1d", label: "Today" },
];

// Each region's box on the grid, its width over height, and how many pixels one unit of height is.
const REGIONS: Record<Resource, RegionLayout> = {
  sandbox: { className: "col-span-7 h-72", aspect: 2.2, unitPx: 230 },
  mcp: { className: "col-span-5 h-72", aspect: 1.55, unitPx: 230 },
  storage: { className: "col-span-4 h-52", aspect: 1.95, unitPx: 150 },
  egress: { className: "col-span-4 h-52", aspect: 1.95, unitPx: 150 },
  ingress: { className: "col-span-4 h-52", aspect: 1.95, unitPx: 150 },
};

const KIND_LABEL: Record<NonNullable<SourceRow["service"]>["kind"], string> = {
  sandbox: "Sandbox",
  mcp: "Hosted MCP server",
  workspace: "Workspace",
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
  const [month] = useState((): string => new Date().toISOString().slice(0, 7));
  const usage = useQuery(api.account.resourceUsage.forMonth, {
    projectId: projectId,
    month: month,
  });
  const budget = useQuery(api.account.budget.getForActiveOrg, {});
  const [pins, setPins] = useQueryStates(RESOURCE_VIEW);

  if (usage === undefined) {
    return <p className="p-6 text-xs text-muted-foreground">Loading…</p>;
  }
  if (usage === null) {
    return (
      <p className="p-6 text-xs text-muted-foreground">
        No usage to show for this project.
      </p>
    );
  }

  return (
    <ResourcesView
      usage={usage}
      budget={budget ?? null}
      days={monthDays(month)}
      pins={pins}
      onPins={(next) => void setPins(next)}
    />
  );
}

export function ResourcesView({
  usage,
  budget,
  days,
  pins,
  onPins,
}: {
  usage: ResourceUsage;
  budget: BudgetUsage | null;
  days: MonthDays;
  pins: ResourcePins;
  onPins: (next: Partial<ResourcePins>) => void;
}): React.JSX.Element {
  const [hovered, setHovered] = useState<string | null>(null);
  // A rail row lights its tile and keeps the rail: swapping it would pull the row away.
  const [railHover, setRailHover] = useState<string | null>(null);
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
    focus: hovered ?? railHover ?? pinned,
    pinned: pinned,
    budget: budget,
    toneOf: agentTones(all),
  };

  const shownService = hovered ?? pinned;

  function pickDay(index: number): void {
    onPins({
      day:
        index === pickedDay
          ? null
          : `${days.month}-${String(index + 1).padStart(2, "0")}`,
    });
  }

  function pin(serviceKey: string, from: Resource): void {
    setRailHover(null);
    onPins({
      resource: from,
      service: pinned === serviceKey ? null : serviceKey,
    });
  }

  return (
    <div className="flex h-full min-h-0">
      <main className="grid min-w-0 flex-1 content-start gap-4 overflow-auto px-6 pt-5 pb-8">
        <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <div className="flex items-baseline gap-2">
            <h2 className="text-sm font-semibold">Resources</h2>
            <span className="text-xs text-muted-foreground">
              {monthLabel(days.month)} · resets {billingReset(days.month)}
              {usage.trackedFrom !== null &&
                usage.trackedFrom > usage.from &&
                ` · split by agent and service since ${formatDay(Date.parse(usage.trackedFrom))}`}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <AgentPicker
              agents={agents}
              agentId={agent?.id ?? null}
              toneOf={view.toneOf}
              onPick={(id) => onPins({ agent: id })}
            />
            <SegmentedControl
              ariaLabel="Period"
              options={PERIODS}
              value={pickedDay === null ? period : "day"}
              onChange={(next) => {
                if (next !== "day") setPeriod(next);
                onPins({ day: null });
              }}
            />
          </div>
        </header>
        <DayStrip view={view} picked={pickedDay} onPick={pickDay} />
        <div className="grid grid-cols-12 gap-3">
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
      </main>
      <aside className="w-72 shrink-0 overflow-auto border-l border-border">
        {shownService ? (
          <ServiceRail
            serviceKey={shownService}
            view={view}
            onUnpin={
              shownService === pinned
                ? (): void => onPins({ service: null })
                : null
            }
          />
        ) : (
          <ResourceRail
            view={view}
            onHover={setRailHover}
            onPin={(serviceKey) => pin(serviceKey, view.resource)}
          />
        )}
      </aside>
    </div>
  );
}

function AgentPicker({
  agents,
  agentId,
  toneOf,
  onPick,
}: {
  agents: Array<NonNullable<SourceRow["agent"]>>;
  agentId: string | null;
  toneOf: (agentId: string | null) => AgentTone;
  onPick: (agentId: string | null) => void;
}): React.JSX.Element {
  const items = [
    { label: "All agents", value: ALL_AGENTS },
    ...agents.map((agent) => ({ label: agent.name, value: agent.id })),
  ];

  return (
    <Select
      items={items}
      value={agentId ?? ALL_AGENTS}
      onValueChange={(value) => onPick(value === ALL_AGENTS ? null : value)}
    >
      <SelectTrigger size="sm" aria-label="Agent" className="cursor-pointer">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.value !== ALL_AGENTS && (
              <span
                className={cn("size-2 rounded-sm", toneOf(item.value).tone)}
              />
            )}
            {item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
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
      <div className="flex items-baseline justify-between gap-4 text-2xs text-muted-foreground">
        <span className="flex items-center gap-2 text-xs font-medium text-foreground">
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
                "flex h-(--bar-height) min-h-px flex-1 cursor-pointer flex-col-reverse overflow-hidden rounded-t-xs transition-opacity duration-fast ease-snappy hover:opacity-100 focus-visible:outline-1 focus-visible:outline-foreground",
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
      <div className="flex justify-between font-mono text-2xs text-muted-foreground">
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
              className="flex min-w-0 cursor-pointer items-center gap-2 text-xs font-medium text-muted-foreground transition-colors duration-fast ease-snappy hover:text-foreground aria-pressed:text-foreground"
            >
              <span className={cn("size-2 shrink-0 rounded-sm", info.tone)} />
              <span className="truncate">{info.label}</span>
            </button>
            {info.scope && (
              <span className="hidden shrink-0 text-2xs text-muted-foreground @sm:inline">
                {info.scope}
              </span>
            )}
            <HelpMark text={info.help} />
          </span>
          <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
            <span className="text-xs font-medium text-foreground">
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
              style={{ "--bar-width": barWidth(project, limit.limit) }}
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
          "relative min-h-0 flex-1 overflow-hidden rounded-md border bg-card transition-colors duration-fast ease-snappy",
          selected ? "border-foreground/40" : "border-border",
        )}
        onPointerLeave={() => setReadout(null)}
      >
        {tiles.length === 0 ? (
          <p className="p-3 text-xs text-muted-foreground">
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
      <p className="h-4 truncate text-2xs text-muted-foreground tabular-nums">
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
                  <span className="absolute bottom-1 left-1.5 truncate text-2xs text-muted-foreground">
                    {leaf.agentName}
                  </span>
                )}
            </span>
          );
        })}
        {roomy && (
          <span className="pointer-events-none absolute top-0 left-0 grid max-w-full p-1.5">
            <span className="truncate text-xs font-medium">{tile.name}</span>
            <span className="truncate text-2xs text-muted-foreground tabular-nums">
              {formatAmount(tile.amount, info.unit)}
              {shared && " · shared"}
            </span>
          </span>
        )}
      </span>
    </button>
  );
}

// Nothing pinned: the selected resource, ranked by service and by agent.
function ResourceRail({
  view,
  onHover,
  onPin,
}: {
  view: View;
  onHover: (serviceKey: string | null) => void;
  onPin: (serviceKey: string) => void;
}): React.JSX.Element {
  const info = resourceInfo(view.resource);
  const rows = view.rows.filter((row) => row.resource === info.id);
  const total = usedIn(rows, info.id, view.span);
  const limit = view.budget ? limitUse(info, view.budget, view.days) : null;
  const calls = callsIn(rows, view.span);
  const services = ranked(rows, info.id, view.span, (row) => row.serviceKey);
  const agents = ranked(rows, info.id, view.span, (row) => row.agent?.id);

  return (
    <div className="grid gap-5 p-4">
      <div className="grid gap-1">
        <span className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
          <span className={cn("size-2 rounded-sm", info.tone)} />
          {info.label} · {spanLabel(view.span, view.days)}
        </span>
        <span className="text-2xl font-semibold tabular-nums">
          {formatAmount(total, info.unit)}
        </span>
        {limit && (
          <span className="text-2xs text-muted-foreground tabular-nums">
            {view.budget?.pool?.shared ? "All organizations" : "Organization"}:{" "}
            {formatAmount(limit.used, info.unit)} of{" "}
            {formatAmount(limit.limit, info.unit)} this month.
          </span>
        )}
        {info.share === null && (
          <span className="text-2xs text-muted-foreground">
            Free, not counted against a limit.
          </span>
        )}
        {limit?.reachedOn && (
          <span className="text-2xs text-warning">
            At this rate the limit is reached {limit.reachedOn}.
          </span>
        )}
      </div>
      {info.id === "mcp" && (
        <div className="grid grid-cols-2 gap-3">
          <Stat label="Calls" value={calls.toLocaleString()} />
          <Stat label="Per call" value={secondsPerCall(total, calls)} />
        </div>
      )}
      <div className="grid gap-1">
        <span className="text-xs font-medium text-muted-foreground">
          By service
        </span>
        {services.map((row) => (
          <button
            key={row.key}
            type="button"
            aria-label={serviceLabel(row.rows[0])}
            onPointerEnter={() => onHover(row.key)}
            onPointerLeave={() => onHover(null)}
            onFocus={() => onHover(row.key)}
            onBlur={() => onHover(null)}
            onClick={() => onPin(row.key)}
            className="-mx-2 grid cursor-pointer gap-1 rounded px-2 py-1.5 text-left transition-colors duration-fast ease-snappy hover:bg-accent"
          >
            <span className="flex items-baseline gap-2 text-xs">
              <span className="flex-1 truncate font-medium">
                {serviceLabel(row.rows[0])}
              </span>
              <span className="text-2xs text-muted-foreground tabular-nums">
                {Math.round((row.amount / total) * 100)}%
              </span>
              <span className="w-16 text-right tabular-nums">
                {formatAmount(row.amount, info.unit)}
              </span>
            </span>
            <span className="flex h-1 overflow-hidden rounded-full bg-foreground/10">
              <span
                style={{ "--bar-width": `${(row.amount / total) * 100}%` }}
                className={cn("h-full w-(--bar-width) rounded-full", info.tone)}
              />
            </span>
          </button>
        ))}
        {services.length === 0 && (
          <span className="text-xs text-muted-foreground">
            Nothing metered in this period.
          </span>
        )}
      </div>
      {agents.length > 0 && (
        <div className="grid gap-1.5">
          <span className="text-xs font-medium text-muted-foreground">
            By agent
          </span>
          {agents.map((row) => (
            <AgentLine
              key={row.key ?? UNATTRIBUTED}
              name={row.rows[0].agent?.name ?? "No agent"}
              tone={view.toneOf(row.key ?? null)}
              amount={formatAmount(row.amount, info.unit)}
              share={row.amount / total}
            />
          ))}
        </div>
      )}
    </div>
  );
}

// A hovered or pinned service: every resource it used, its days, and who used it.
function ServiceRail({
  serviceKey,
  view,
  onUnpin,
}: {
  serviceKey: string;
  view: View;
  onUnpin: (() => void) | null;
}): React.JSX.Element {
  const mine = view.rows.filter((row) => row.serviceKey === serviceKey);
  const first = mine.at(0);
  const service = first?.service;
  const used = RESOURCES.filter((info) =>
    mine.some((row) => row.resource === info.id),
  );
  const sharing = [
    ...new Set(mine.flatMap((row) => (row.agent ? [row.agent.name] : []))),
  ];
  const { today } = view.days;
  const week = { from: Math.max(0, today - 6), to: today };
  const before = { from: 0, to: today - 7 };

  return (
    <div className="grid gap-5 p-4">
      <div className="flex items-start justify-between gap-2">
        <div className="grid gap-0.5">
          <span className="text-sm font-semibold">
            {first ? serviceLabel(first) : "Nothing here for this agent"}
          </span>
          <span className="text-2xs text-muted-foreground">
            {service
              ? `${KIND_LABEL[service.kind]}${service.deleted ? " · deleted" : ""}`
              : serviceKey === NO_SERVICE
                ? "Used by an agent with no sandbox, server or workspace named."
                : "What the meter could not tie to an agent or a service."}
            {sharing.length > 1 && ` · shared by ${sharing.join(", ")}`}
          </span>
        </div>
        {onUnpin && (
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Unpin"
            className="cursor-pointer"
            onClick={onUnpin}
          >
            <X />
          </Button>
        )}
      </div>
      {used.map((info) => {
        const rows = mine.filter((row) => row.resource === info.id);
        const amount = usedIn(rows, info.id, view.span);
        const all = usedIn(view.all, info.id, view.span);
        const daily = Array.from({ length: today + 1 }, (_, day) =>
          rows.reduce((sum, row) => sum + row.days[day], 0),
        );
        const peak = Math.max(...daily);
        const calls = callsIn(rows, view.span);
        const callsBefore = today >= 7 ? callsIn(rows, before) : 0;

        return (
          <div key={info.id} className="grid gap-2">
            <div className="grid gap-1">
              <span className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
                <span className={cn("size-2 rounded-sm", info.tone)} />
                {info.label} · {spanLabel(view.span, view.days)}
              </span>
              <span className="text-2xl font-semibold tabular-nums">
                {formatAmount(amount, info.unit)}
              </span>
              <span className="text-2xs text-muted-foreground tabular-nums">
                {all > 0 ? Math.round((amount / all) * 100) : 0}% of this
                project&apos;s {info.label}
              </span>
            </div>
            <BarStrip
              label={`peak ${formatAmount(peak, info.unit)}`}
              bars={daily.map((value, day) => ({
                key: day,
                height: peak > 0 ? value / peak : 0,
                tone: info.tone,
                dimmed: day < view.span.from || day > view.span.to,
              }))}
            />
            {info.id === "mcp" && (
              <>
                <div className="grid grid-cols-2 gap-3">
                  <Stat label="Calls" value={calls.toLocaleString()} />
                  <Stat
                    label="Per call"
                    value={secondsPerCall(amount, calls)}
                  />
                </div>
                {callsBefore > 0 && (
                  <span className="text-2xs text-muted-foreground tabular-nums">
                    {secondsPerCall(
                      usedIn(rows, info.id, week),
                      callsIn(rows, week),
                    )}{" "}
                    per call in the last 7 days,{" "}
                    {secondsPerCall(usedIn(rows, info.id, before), callsBefore)}{" "}
                    before.
                  </span>
                )}
              </>
            )}
            <div className="grid gap-1.5">
              {ranked(rows, info.id, view.span, (row) => row.agent?.id).map(
                (row) => (
                  <AgentLine
                    key={row.key ?? UNATTRIBUTED}
                    name={row.rows[0].agent?.name ?? "No agent"}
                    tone={view.toneOf(row.key ?? null)}
                    amount={formatAmount(row.amount, info.unit)}
                    share={row.amount / amount}
                  />
                ),
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function AgentLine({
  name,
  tone,
  amount,
  share,
}: {
  name: string;
  tone: AgentTone;
  amount: string;
  share: number;
}): React.JSX.Element {
  return (
    <span className="flex items-center gap-2 text-xs tabular-nums">
      <span className={cn("size-2 shrink-0 rounded-sm", tone.tone)} />
      <span className="flex-1 truncate">{name}</span>
      <span className="text-2xs text-muted-foreground">
        {Math.round(share * 100)}%
      </span>
      <span className="w-16 text-right">{amount}</span>
    </span>
  );
}

function Stat({
  label,
  value,
}: {
  label: string;
  value: string;
}): React.JSX.Element {
  return (
    <span className="grid gap-0.5">
      <span className="text-2xs text-muted-foreground">{label}</span>
      <span className="text-xs font-medium tabular-nums">{value}</span>
    </span>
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

function spanLabel(span: Span, days: MonthDays): string {
  if (span.from === 0 && span.to === days.today) return "this month";
  if (span.from === span.to) {
    return span.to === days.today ? "today" : dayLabel(days.month, span.to);
  }

  return `last ${span.to - span.from + 1} days`;
}
