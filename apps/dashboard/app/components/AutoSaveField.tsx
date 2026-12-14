"use client";

import { Input } from "@/app/components/ui/input";
import { SettingRow } from "@/app/components/SettingRow";
import { Textarea } from "@/app/components/ui/textarea";
import { toErrorMessage } from "@/app/lib/errors";
import { useRef, useState } from "react";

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
  isPrivate?: boolean;
}): React.JSX.Element {
  const [draft, setDraft] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>("idle");
  const [error, setError] = useState<string | null>(null);
  const revision = useRef(0);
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
    const submitted = revision.current;
    setError(null);
    setStatus("saving");
    try {
      await onSave(next);
      if (revision.current !== submitted) return;
      setDraft(null);
      setStatus("saved");
    } catch (err) {
      if (revision.current !== submitted) return;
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
      revision.current += 1;
      setStatus("idle");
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
      revision.current += 1;
      setDraft(event.target.value);
      setError(null);
      setStatus("idle");
    },
    onBlur: (): void => void commit(),
    onKeyDown: onKeyDown,
  };

  const state =
    status === "saving"
      ? "Saving…"
      : editing
        ? "Enter to save, Esc to cancel"
        : status === "saved"
          ? "Saved"
          : "";

  return (
    <SettingRow
      label={label}
      htmlFor={id}
      top={multiline}
      note={
        error ? (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        ) : (
          <span className="text-2xs text-muted-foreground" aria-live="polite">
            {state}
          </span>
        )
      }
    >
      {multiline ? (
        <Textarea {...fieldProps} className="resize-none" rows={3} />
      ) : (
        <Input {...fieldProps} />
      )}
    </SettingRow>
  );
}
