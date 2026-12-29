import { translateScheduleExpression } from "@broods/convex/model/cronRules";
import { CronExpressionParser } from "cron-parser";

export { describeSchedule } from "./describeSchedule";

interface Scheduled {
  scheduleExpression: string;
  timezone?: string;
  status: "active" | "paused";
  lastInvokedAt?: number;
  createdAt: number;
}

export function nextFireAt(cron: Scheduled, now: number): number | null {
  let schedule: ReturnType<typeof translateScheduleExpression>;
  try {
    schedule = translateScheduleExpression(
      cron.scheduleExpression,
      cron.timezone,
    );
  } catch {
    return null;
  }
  if (schedule.kind === "at") {
    if (schedule.timestamp > now) return schedule.timestamp;
    const fired =
      cron.lastInvokedAt !== undefined &&
      cron.lastInvokedAt >= schedule.timestamp;

    // A past time that never fired dispatches on resume, so it reads as due now.
    return fired ? null : now;
  }
  if (schedule.kind === "interval") {
    const anchor = cron.lastInvokedAt ?? cron.createdAt;
    const elapsed = Math.max(0, now - anchor);
    const fires = Math.floor(elapsed / schedule.ms) + 1;

    return anchor + fires * schedule.ms;
  }
  try {
    return CronExpressionParser.parse(schedule.cronspec, {
      currentDate: new Date(now),
      tz: schedule.tz ?? "UTC",
    })
      .next()
      .getTime();
  } catch {
    return null;
  }
}

export function untilLabel(ts: number, now: number): string {
  const seconds = Math.floor((ts - now) / 1000);
  if (seconds <= 0) return "now";
  if (seconds < 60) return `in ${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `in ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `in ${hours}h ${minutes % 60}m`;
  const days = Math.floor(hours / 24);

  return `in ${days}d ${hours % 24}h`;
}
