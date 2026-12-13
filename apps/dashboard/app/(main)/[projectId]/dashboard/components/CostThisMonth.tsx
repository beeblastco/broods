"use client";

import { HelpMark } from "@/app/components/HelpMark";
import { Skeleton } from "@/app/components/ui/skeleton";
import { formatDay } from "@/app/lib/allowance";
import { formatUsd } from "@/app/lib/modelCost";
import { prefersReducedMotion } from "@/app/lib/motion";
import { COST_FOCUS } from "@/app/lib/navigation";
import { monthCostRows } from "@/app/lib/usageChart";
import { cn } from "@/app/lib/utils";
import { api } from "@broods/convex/_generated/api";
import type { Id } from "@broods/convex/_generated/dataModel";
import { useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { useQueryState } from "nuqs";
import { useEffect, useMemo, useRef } from "react";
import { UsageChart, type UsageChartSeries } from "./UsageChart";

const FOCUS_MS = 2000;

const DAY_SECONDS = 24 * 60 * 60;

const HELP =
  "This stage's model tokens at each model's public per-million USD rate. Your model provider bills them, not Broods. The forecast carries this month's daily pace to its last day.";

const SERIES: UsageChartSeries[] = [
  { key: "soFar", label: "So far", color: "var(--color-usage-output)" },
  {
    key: "forecast",
    label: "Forecast",
    color: "var(--color-usage-output)",
    dashed: true,
  },
];

type MonthCost = FunctionReturnType<typeof api.logs.fetchMonthCost>;

interface Props {
  projectId: Id<"projects">;
  stageId: Id<"stages"> | null;
}

// Month-to-date model cost and its forecast, at the top of the Usage tab.
export function CostThisMonth({
  projectId,
  stageId,
}: Props): React.JSX.Element {
  const cost = useQuery(api.logs.fetchMonthCost, {
    projectId: projectId,
    stageId: stageId ?? undefined,
  });

  return <MonthCostView cost={cost} />;
}

// Undefined while loading. The UI gallery renders it with no backend.
export function MonthCostView({
  cost,
}: {
  cost: MonthCost | undefined;
}): React.JSX.Element {
  const [focus, setFocus] = useQueryState("focus");
  const focused = focus === COST_FOCUS;
  const section = useRef<HTMLElement>(null);
  const chart = useMemo(
    () => (cost ? monthCostRows(cost, Date.now()) : null),
    [cost],
  );

  // oxlint-disable-next-line broods/no-unreasoned-state-sync -- scrolls the DOM, clears on a timer
  useEffect(() => {
    if (!focused) return;
    section.current?.scrollIntoView({
      block: "start",
      behavior: prefersReducedMotion() ? "auto" : "smooth",
    });
    const timer = setTimeout(() => void setFocus(null), FOCUS_MS);

    return () => clearTimeout(timer);
  }, [focused, setFocus]);

  const unpriced = cost && cost.unpricedModels.length > 0 ? "+" : "";
  const lastDay = chart?.bucketStarts.at(-1);

  return (
    <section
      ref={section}
      className={cn(
        "grid scroll-mt-4 gap-4 rounded-lg outline-2 outline-offset-4 outline-transparent transition-colors duration-slow",
        focused && "outline-ring",
      )}
    >
      <div className="flex items-center gap-2">
        <h2 className="text-sm font-semibold text-foreground">
          Cost this month
        </h2>
        <HelpMark text={HELP} />
      </div>
      {cost === undefined || chart === null ? (
        <Skeleton className="h-56 rounded-lg" />
      ) : (
        <div className="overflow-hidden rounded-lg border border-border bg-card">
          <div className="grid grid-cols-2 border-b border-border">
            <Figure
              label="So far"
              value={`${formatUsd(cost.soFarUsd, 2)}${unpriced}`}
            />
            <Figure
              label={lastDay ? `Forecast, ${formatDay(lastDay)}` : "Forecast"}
              value={`${formatUsd(cost.forecastUsd, 2)}${unpriced}`}
            />
          </div>
          <div className="p-3">
            <UsageChart
              kind="line"
              height={160}
              tickCount={3}
              series={SERIES}
              rows={chart.rows}
              bucketStarts={chart.bucketStarts}
              binSeconds={DAY_SECONDS}
              selected={null}
              formatAxis={(value) => formatUsd(value, 0)}
              formatValue={(value) => formatUsd(value, 2)}
            />
          </div>
          {unpriced && (
            <p className="border-t border-border px-4 py-2 text-2xs text-muted-foreground">
              Not counted, no public rate: {cost.unpricedModels.join(", ")}
            </p>
          )}
        </div>
      )}
    </section>
  );
}

function Figure({
  label,
  value,
}: {
  label: string;
  value: string;
}): React.JSX.Element {
  return (
    <div className="grid min-w-0 gap-1 border-l border-border px-4 py-3 first:border-l-0">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="text-2xl font-semibold whitespace-nowrap tabular-nums">
        {value}
      </span>
    </div>
  );
}
