"use client";

import { Button } from "@/app/components/ui/button";
import { useOrgRole } from "@/app/hooks/useOrgRole";
import { Textarea } from "@/app/components/ui/textarea";
import { CodeSetRow } from "@/app/components/side-panel/ConfigControls";
import { SectionHeader } from "@/app/components/side-panel/SectionHeader";
import { Check } from "lucide-react";
import { useId, useMemo, useState } from "react";
import { toErrorMessage } from "@/app/lib/errors";

const EMPTY_DEFAULT = "{}";

/** Unsaved text, and the saved value it was typed over: null after a refusal, until read again. */
interface Edit {
  base: string | null;
  text: string;
}

/** `locked`: set in code, so the JSON reads as a code-set row and never saves. */
export function BranchEditor({
  title,
  value,
  onSave,
  locked = false,
}: {
  title: string;
  value: unknown;
  onSave: (parsed: unknown) => Promise<void> | void;
  locked?: boolean;
}): React.JSX.Element {
  const editable = useOrgRole().canWrite && !locked;
  const serialized = useMemo(
    () =>
      value === undefined || value === null
        ? EMPTY_DEFAULT
        : JSON.stringify(value, null, 2),
    [value],
  );

  const [edit, setEdit] = useState<Edit | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const errorId = useId();

  // Adjusted during render: someone else's save ends the edit, a refused save keeps it.
  if (edit && !isSaving && edit.base !== serialized) {
    if (edit.base === null) {
      setEdit({ base: serialized, text: edit.text });
    } else {
      setEdit(null);
      setError(null);
    }
  }

  const draft = edit?.text ?? serialized;
  const dirty = draft !== serialized;

  async function handleSave(): Promise<void> {
    let parsed: unknown;
    try {
      parsed = draft.trim().length === 0 ? undefined : JSON.parse(draft);
    } catch {
      setError("Invalid JSON");

      return;
    }

    setError(null);
    setIsSaving(true);
    try {
      await onSave(parsed);
      setEdit(null);
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (e) {
      setEdit({ base: null, text: draft });
      setError(toErrorMessage(e));
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <CodeSetRow locked={locked} className="flex flex-col gap-2">
        <SectionHeader locked={locked}>{title}</SectionHeader>
        <Textarea
          variant="code"
          value={draft}
          onChange={(e) => {
            setEdit({ base: serialized, text: e.target.value });
            setError(null);
            setSaved(false);
          }}
          spellCheck={false}
          aria-label={title}
          aria-invalid={error !== null}
          aria-describedby={error !== null ? errorId : undefined}
          rows={8}
          className="min-h-32 resize-y"
          readOnly={!editable || isSaving}
        />
      </CodeSetRow>
      {error && (
        <p id={errorId} role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="flex items-center gap-2">
        {editable && (
          <Button
            size="sm"
            variant="outline"
            className="h-8 cursor-pointer"
            disabled={!dirty || isSaving}
            onClick={handleSave}
          >
            {isSaving ? "Saving…" : "Save"}
          </Button>
        )}
        {saved && (
          <span className="flex items-center gap-1 text-sm text-success">
            <Check className="size-3" /> Saved
          </span>
        )}
      </div>
    </div>
  );
}
