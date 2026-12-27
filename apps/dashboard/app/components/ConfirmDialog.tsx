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
import { type ReactNode, useRef } from "react";

export function ConfirmDialog({
  title,
  description,
  verb,
  variant = "destructive",
  pending,
  error,
  onConfirm,
  onClose,
}: {
  title: string;
  description: ReactNode;
  verb: string;
  variant?: "default" | "destructive";
  pending: boolean;
  error: string | null;
  onConfirm: () => void;
  onClose: () => void;
}): React.JSX.Element {
  // Not the first tabbable: that can be a blurred name in the description.
  const cancel = useRef<HTMLButtonElement>(null);

  return (
    <Dialog open onOpenChange={(open) => !open && !pending && onClose()}>
      <DialogContent className="sm:max-w-md" initialFocus={cancel}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button
            variant="ghost"
            size="sm"
            className="cursor-pointer"
            disabled={pending}
            onClick={onClose}
            ref={cancel}
          >
            Cancel
          </Button>
          <Button
            variant={variant}
            size="sm"
            className="cursor-pointer"
            disabled={pending}
            onClick={onConfirm}
          >
            {pending ? `${verb}…` : verb}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
