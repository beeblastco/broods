import { BarStrip } from "@/app/components/BarStrip";
import { RUN_WINDOW_HOURS } from "@/app/hooks/useRunWindow";
import { cn } from "@/app/lib/utils";

const HOUR_MS = 60 * 60 * 1000;

export interface RunHour {
  start: number;
  completed: number;
  failed: number;
}

export function runTotals(hours: readonly RunHour[]): {
  runs: number;
  failed: number;
} {
  return {
    runs: hours.reduce((sum, hour) => sum + hour.completed + hour.failed, 0),
    failed: hours.reduce((sum, hour) => sum + hour.failed, 0),
  };
}

// The count beside a strip: the total, and the failed part in red when there is one.
export function RunCount({
  hours,
}: {
  hours: readonly RunHour[];
}): React.JSX.Element {
  const { runs, failed } = runTotals(hours);

  return (
    <span aria-hidden className="flex shrink-0 gap-1.5">
      {runs} {runs === 1 ? "run" : "runs"}
      {failed > 0 && <span className="text-destructive">{failed} failed</span>}
    </span>
  );
}

// Finished runs per hour over the last 24 hours; an hour with a failure is red.
export function RunStrip({
  hours,
  since,
  className,
}: {
  hours: readonly RunHour[];
  since: number;
  className?: string;
}): React.JSX.Element {
  const byStart = new Map(hours.map((hour) => [hour.start, hour]));
  const peak = Math.max(
    1,
    ...hours.map((hour) => hour.completed + hour.failed),
  );
  const { runs, failed } = runTotals(hours);
  const summary = `${runs} runs in 24 hours, ${failed} failed`;

  return (
    <BarStrip
      title={summary}
      label={null}
      className={cn("h-3.5 border-b-0 pt-0", className)}
      bars={Array.from({ length: RUN_WINDOW_HOURS }, (_, index) => {
        const hour = byStart.get(since + index * HOUR_MS);
        const count = hour ? hour.completed + hour.failed : 0;

        return {
          key: index,
          height: count / peak,
          tone:
            hour && hour.failed > 0
              ? "bg-destructive"
              : count > 0
                ? "bg-muted-foreground"
                : "bg-border",
        };
      })}
    >
      <span className="sr-only">{summary}</span>
    </BarStrip>
  );
}
