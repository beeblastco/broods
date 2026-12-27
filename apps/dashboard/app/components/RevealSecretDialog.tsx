"use client";

import { CopyButton } from "@/app/components/CopyButton";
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
import type { ReactNode } from "react";

export function RevealSecretDialog({
  title,
  label,
  secret,
  children,
  onClose,
}: {
  title: string;
  label: string;
  secret: string;
  children?: ReactNode;
  onClose: () => void;
}): React.JSX.Element {
  return (
    <Dialog
      open
      // A stray click outside would lose the only copy.
      disablePointerDismissal
      onOpenChange={(open) => !open && onClose()}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            Copy it now. It will not be shown again.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 py-2">
          <div className="flex items-center gap-1">
            <Input readOnly value={secret} className="font-mono" />
            <CopyButton value={secret} label={label} />
          </div>
          {children}
        </div>
        <DialogFooter>
          <Button size="sm" className="cursor-pointer" onClick={onClose}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
