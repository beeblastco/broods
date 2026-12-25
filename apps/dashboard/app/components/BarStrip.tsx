"use client";

import { cn } from "@/app/lib/utils";
import type { ComponentProps, ReactNode } from "react";

// The tallest bar stops here, so the label above it stays readable.
const BAR_MAX_PERCENT = 60;

export interface StripBar {
  key: string | number;
  /** 0 to 1, against the tallest bar. */
  height: number;
  tone: string;
  title?: string;
  dimmed?: boolean;
}

export function BarStrip({
  bars,
  label,
  children,
  className,
  ...props
}: ComponentProps<"div"> & {
  bars: StripBar[];
  label: ReactNode;
}): React.JSX.Element {
  return (
    <div
      className={cn(
        "relative flex h-9 shrink-0 items-end gap-px border-b border-border pt-1 select-none",
        className,
      )}
      {...props}
    >
      {bars.map((bar) => (
        <span
          key={bar.key}
          title={bar.title}
          style={{
            "--bar-height": `${Math.min(1, bar.height) * BAR_MAX_PERCENT}%`,
          }}
          className={cn(
            "h-(--bar-height) min-h-px flex-1",
            bar.tone,
            bar.dimmed && "opacity-30",
          )}
        />
      ))}
      {children}
      {/* A label may end at the client's clock, which the server render cannot know. */}
      <span
        suppressHydrationWarning
        className="pointer-events-none absolute top-0 right-3 max-w-full truncate bg-background font-mono text-xs text-muted-foreground"
      >
        {label}
      </span>
    </div>
  );
}
