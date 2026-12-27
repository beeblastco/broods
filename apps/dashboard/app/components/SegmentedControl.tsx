"use client";

import { cn } from "@/app/lib/utils";

interface SegmentedOption<T extends string> {
  id: T;
  label?: string;
  count?: number;
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
}: {
  options: ReadonlyArray<SegmentedOption<T>>;
  value: T;
  onChange: (id: T) => void;
  ariaLabel: string;
}): React.JSX.Element {
  return (
    <fieldset
      aria-label={ariaLabel}
      className="flex h-8 items-center gap-0.5 rounded-md border border-border bg-card p-0.5"
    >
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          aria-pressed={value === option.id}
          onClick={() => onChange(option.id)}
          className={cn(
            "flex h-full cursor-pointer items-center rounded-sm px-2.5 text-sm font-medium whitespace-nowrap transition-colors active:opacity-80",
            value === option.id
              ? "bg-accent text-foreground"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {option.label ?? option.id}
          {option.count !== undefined && (
            <span className="ml-1 font-mono text-xs tabular-nums opacity-80">
              {option.count.toLocaleString()}
            </span>
          )}
        </button>
      ))}
    </fieldset>
  );
}
