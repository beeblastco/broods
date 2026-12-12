"use client";

import { Switch } from "@/app/components/ui/switch";
import { cn } from "@/app/lib/utils";
import { Lock } from "lucide-react";
import { useId, type ReactNode } from "react";

/** `locked`: set in code, so it reads as a code-set row and never edits. */
export function ToggleRow({
  label,
  description,
  checked,
  onCheckedChange,
  disabled,
  locked = false,
}: {
  label: string;
  description?: string;
  checked: boolean;
  onCheckedChange: (next: boolean) => void;
  disabled?: boolean;
  locked?: boolean;
}): React.JSX.Element {
  const id = useId();

  return (
    <CodeSetRow
      locked={locked}
      className="flex items-center justify-between gap-3"
    >
      <div className="flex flex-col">
        <span
          id={`${id}-label`}
          className="flex items-center gap-1 text-xs font-medium text-foreground"
        >
          {label}
          {locked && <CodeSetLock />}
        </span>
        {description && (
          <span
            id={`${id}-description`}
            className="text-2xs text-muted-foreground"
          >
            {description}
          </span>
        )}
      </div>
      <Switch
        aria-labelledby={`${id}-label`}
        aria-describedby={description ? `${id}-description` : undefined}
        checked={checked}
        onCheckedChange={onCheckedChange}
        disabled={disabled || locked}
        className={disabled || locked ? "cursor-not-allowed" : "cursor-pointer"}
      />
    </CodeSetRow>
  );
}

/** The lock after the label of a field set in code. */
export function CodeSetLock(): React.JSX.Element {
  return (
    <span title="Set in code" className="inline-flex cursor-help">
      <Lock aria-hidden className="size-3 shrink-0 text-muted-foreground" />
      <span className="sr-only">Set in code</span>
    </span>
  );
}

/** A field's row: tinted when the field is set in code, plain when it is still editable. */
export function CodeSetRow({
  children,
  className,
  locked,
}: {
  children: ReactNode;
  className?: string;
  locked: boolean;
}): React.JSX.Element {
  return (
    <div
      data-code-set={locked || undefined}
      className={cn(
        className,
        locked && "-mx-2 rounded-md bg-muted px-2 py-1.5",
      )}
    >
      {children}
    </div>
  );
}

export function ExpandBlock({
  children,
}: {
  children: ReactNode;
}): React.JSX.Element {
  return (
    <div className="ml-1 flex flex-col gap-2.5 border-l-2 border-border pl-3">
      {children}
    </div>
  );
}
