"use client";

import { Button } from "@/app/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/app/components/ui/dialog";
import { Input } from "@/app/components/ui/input";
import { Label } from "@/app/components/ui/label";
import { Private } from "@/app/components/Private";
import { toErrorMessage } from "@/app/lib/errors";
import { type FormEvent, useRef, useState } from "react";

const CRITICAL_SAFETY_PHRASE =
  "I understand that it will delete all data and can't undo";

const REVERSIBLE_VERBS = new Set(["Disconnect", "Remove", "Unlink"]);

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  resourceName: string;
  // The name is a person's: streamer mode blurs it.
  privateName?: true;
  resourceType: string;
  critical?: boolean;
  onConfirm: () => Promise<void>;
  isDeleting?: boolean;
  verb?: string;
}

export function DeleteConfirmDialog({
  open,
  onOpenChange,
  resourceName,
  privateName,
  resourceType,
  critical = false,
  onConfirm,
  isDeleting = false,
  verb = "Delete",
}: Props): React.JSX.Element {
  const [phrase, setPhrase] = useState("");
  const [error, setError] = useState<string | null>(null);
  const phraseInput = useRef<HTMLInputElement>(null);
  const deletePhrase = critical
    ? `${verb.toLowerCase()} ${resourceName}, ${CRITICAL_SAFETY_PHRASE}`
    : `${verb.toLowerCase()} ${resourceName}`;
  const canConfirm = phrase === deletePhrase && !isDeleting;

  function handleOpenChange(next: boolean): void {
    if (!next && isDeleting) return;
    if (!next) {
      setPhrase("");
      setError(null);
    }
    onOpenChange(next);
  }

  async function handleSubmit(
    event: FormEvent<HTMLFormElement>,
  ): Promise<void> {
    event.preventDefault();
    if (!canConfirm) return;
    setError(null);
    try {
      await onConfirm();
    } catch (err) {
      setError(toErrorMessage(err));
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-md" initialFocus={phraseInput}>
        <form className="grid gap-4" onSubmit={handleSubmit}>
          <DialogHeader>
            <DialogTitle>
              {verb} {resourceType}
            </DialogTitle>
            <DialogDescription>
              {!REVERSIBLE_VERBS.has(verb) && "This action cannot be undone. "}
              Type the following to confirm.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-4 py-2">
            <div className="grid gap-1">
              <Label htmlFor="delete-confirm-primary" variant="muted">
                Confirmation text
              </Label>
              <div
                className="select-text whitespace-pre-wrap wrap-break-word rounded-md border bg-muted/40 px-3 py-2 font-mono text-mono leading-5 text-foreground"
                aria-label="Text to type for delete confirmation"
              >
                {privateName ? <Private>{deletePhrase}</Private> : deletePhrase}
              </div>
              <Input
                ref={phraseInput}
                id="delete-confirm-primary"
                value={phrase}
                onChange={(e) => setPhrase(e.target.value)}
                placeholder={privateName ? undefined : deletePhrase}
                data-private={privateName ? "" : undefined}
                autoComplete="off"
              />
              {error ? (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              ) : null}
            </div>
          </div>
          <DialogFooter>
            <Button
              size="sm"
              type="button"
              variant="ghost"
              className="cursor-pointer"
              onClick={() => handleOpenChange(false)}
              disabled={isDeleting}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              type="submit"
              variant="destructive"
              className="cursor-pointer"
              disabled={!canConfirm}
            >
              {isDeleting ? `${verb.replace(/e$/, "")}ing…` : verb}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
