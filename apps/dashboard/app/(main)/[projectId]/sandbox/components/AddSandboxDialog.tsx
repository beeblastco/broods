"use client";

import type { BaseNodeData } from "@/app/components/node/BaseNode";
import { SandboxConfigFields } from "@/app/components/side-panel/ResourceNodeTabs";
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
import { useStage } from "@/app/hooks/useStage";
import { useSubmit } from "@/app/hooks/useSubmit";
import { defaultRuntimeNodeData } from "@/app/lib/canvasRuntimeRefs";
import { api } from "@broods/convex/_generated/api";
import type { Id } from "@broods/convex/_generated/dataModel";
import { useMutation } from "convex/react";
import { type FormEvent, useId, useState } from "react";

/** Adds a sandbox from the Sandbox page with the canvas's own settings form. */
export function AddSandboxDialog({
  projectId,
  defaultName,
  onClose,
}: {
  projectId: Id<"projects">;
  defaultName: string;
  onClose: () => void;
}): React.JSX.Element {
  const nameId = useId();
  const { stageId } = useStage();
  const add = useMutation(api.canvas.addSandbox);
  const [draft, setDraft] = useState<BaseNodeData>(() =>
    defaultRuntimeNodeData("sandbox", defaultName, ""),
  );
  const { pending, error, run } = useSubmit();
  const ready = stageId !== null && draft.label.trim() !== "" && !pending;

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!stageId) return;
    const done = await run(() =>
      add({
        projectId: projectId,
        stageId: stageId,
        name: draft.label,
        config: draft.config ?? {},
      }),
    );
    if (done) onClose();
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Add sandbox</DialogTitle>
            <DialogDescription>
              It appears on Architecture as an unconnected card. Connect it to
              an agent there.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-1.5">
            <Label htmlFor={nameId}>Name</Label>
            <Input
              id={nameId}
              value={draft.label}
              onChange={(event) =>
                setDraft({ ...draft, label: event.target.value })
              }
            />
          </div>
          <SandboxConfigFields
            data={draft}
            onUpdateNodeData={(patch) => setDraft({ ...draft, ...patch })}
          />
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="cursor-pointer"
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={!ready}
              className={ready ? "cursor-pointer" : "cursor-not-allowed"}
            >
              Add sandbox
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
