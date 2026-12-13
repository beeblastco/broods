"use client";

import { Input } from "@/app/components/ui/input";
import { Label } from "@/app/components/ui/label";
import { Textarea } from "@/app/components/ui/textarea";
import { toErrorMessage } from "@/app/lib/errors";
import { useState } from "react";

type Status = "idle" | "saving" | "saved";

// A settings field that saves itself: Enter or leaving it commits, Escape restores the saved value.
export function AutoSaveField({
  id,
  label,
  value,
  onSave,
  validate,
  normalize = (next: string): string => next.trim(),
  multiline = false,
  readOnly = false,
  placeholder,
  hint,
  isPrivate = false,
}: {
  id: string;
  label: string;
  value: string;
  onSave: (next: string) => Promise<unknown>;
  validate?: (next: string) => string | null;
  normalize?: (next: string) => string;
  multiline?: boolean;
  readOnly?: boolean;
  placeholder?: string;
  hint?: React.ReactNode;
  isPrivate?: boolean;
}): React.JSX.Element {
  const [draft, setDraft] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>("idle");
  const [error, setError] = useState<string | null>(null);
  const shown = draft ?? value;
  const editing = draft !== null && normalize(draft) !== value;

  async function commit(): Promise<void> {
    if (draft === null || status === "saving") return;
    const next = normalize(draft);
    if (next === value) {
      setDraft(null);

      return;
    }
    const invalid = validate?.(next) ?? null;
    if (invalid) {
      setError(invalid);

      return;
    }
    setStatus("saving");
    try {
      await onSave(next);
      setDraft(null);
      setStatus("saved");
    } catch (err) {
      setError(toErrorMessage(err));
      setStatus("idle");
    }
  }

  function onKeyDown(
    event: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>,
  ): void {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter" && !(multiline && event.shiftKey)) {
      event.preventDefault();
      void commit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      setDraft(null);
      setError(null);
      event.currentTarget.blur();
    }
  }

  const fieldProps = {
    id: id,
    value: shown,
    readOnly: readOnly,
    placeholder: placeholder,
    "aria-invalid": error ? true : undefined,
    "data-private": isPrivate ? "" : undefined,
    onChange: (
      event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>,
    ): void => {
      setDraft(event.target.value);
      setError(null);
      setStatus("idle");
    },
    onBlur: (): void => void commit(),
    onKeyDown: onKeyDown,
  };

  return (
    <div className="grid gap-1">
      <div className="flex items-center justify-between gap-2">
        <Label htmlFor={id} variant="muted">
          {label}
        </Label>
        <span className="text-2xs text-muted-foreground" aria-live="polite">
          {status === "saving"
            ? "Saving…"
            : editing
              ? "Enter to save · Esc to cancel"
              : status === "saved"
                ? "Saved"
                : ""}
        </span>
      </div>
      {multiline ? (
        <Textarea {...fieldProps} className="resize-none" rows={3} />
      ) : (
        <Input {...fieldProps} />
      )}
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : (
        hint && <p className="text-xs text-muted-foreground">{hint}</p>
      )}
    </div>
  );
}
