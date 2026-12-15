"use client";

import { cn } from "@/app/lib/utils";
import { useState } from "react";

export function RevealValue({
  label,
  load,
  multiline = false,
  audited = false,
}: {
  label: string;
  load: () => Promise<string | null>;
  multiline?: boolean;
  audited?: boolean;
}): React.JSX.Element {
  const [value, setValue] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const visible = value !== null;

  async function toggle(): Promise<void> {
    if (pending) return;
    if (visible) {
      setValue(null);
      return;
    }
    setPending(true);
    setFailed(false);
    try {
      const result = await load();
      setValue(result);
      setFailed(result === null);
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <button
        type="button"
        aria-label={`${visible ? "Hide" : "Reveal"} ${label}${audited ? " (logged)" : ""}`}
        aria-pressed={visible}
        aria-disabled={pending}
        className={cn(
          "group/reveal relative block min-h-6 w-full min-w-0 cursor-pointer rounded-sm text-left focus-visible:ring-2 focus-visible:ring-ring aria-disabled:cursor-not-allowed",
          visible && "select-text",
        )}
        onClick={(event): void => {
          event.stopPropagation();
          if (visible && window.getSelection()?.toString()) return;
          void toggle();
        }}
      >
        {visible ? (
          <span
            className={cn(
              "block",
              multiline
                ? "max-h-[50vh] overflow-auto font-mono whitespace-pre-wrap wrap-anywhere"
                : "truncate",
            )}
          >
            {value || "Empty"}
          </span>
        ) : pending ? (
          <span className="font-sans text-xs text-muted-foreground">
            Revealing…
          </span>
        ) : (
          <>
            <span
              aria-hidden="true"
              className="inline-block select-none text-muted-foreground blur-xs group-hover/reveal:invisible group-focus-visible/reveal:invisible pointer-coarse:invisible"
            >
              ••••••••••••
            </span>
            <span className="absolute inset-0 hidden items-center font-sans text-xs text-foreground group-hover/reveal:flex group-focus-visible/reveal:flex pointer-coarse:flex">
              Click to reveal
            </span>
          </>
        )}
      </button>
      {failed && (
        <span role="alert" className="text-xs text-destructive">
          Couldn’t reveal {label}. Try again.
        </span>
      )}
    </>
  );
}
