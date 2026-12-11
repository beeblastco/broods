"use client";

import { DeleteConfirmDialog } from "@/app/components/DeleteConfirmDialog";
import { IconTooltip } from "@/app/components/IconTooltip";
import { SecretInput } from "@/app/components/SecretInput";
import { Section } from "@/app/components/Section";
import { Button } from "@/app/components/ui/button";
import { useOrgRole } from "@/app/hooks/useOrgRole";
import { Input } from "@/app/components/ui/input";
import { toErrorMessage } from "@/app/lib/errors";
import { cn } from "@/app/lib/utils";
import { api } from "@broods/convex/_generated/api";
import type { Id } from "@broods/convex/_generated/dataModel";
import { useMutation, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { analytics } from "@/app/lib/analytics";
import { Check, Eye, EyeOff, Plus, Trash2, X } from "lucide-react";
import { useState } from "react";

type EnvironmentVariable = FunctionReturnType<
  typeof api.environmentVariables.list
>[number];

// The add inputs also need `md:text-xs`: the Input's own `md:text-sm` beats `text-xs`.
const FIELD_CLASS = "h-8 min-w-0 flex-1 font-mono text-xs";

interface Props {
  projectId: Id<"projects">;
  stageId: Id<"stages"> | null;
}

export function EnvironmentVariablesPanel({
  projectId,
  stageId,
}: Props): React.JSX.Element {
  const { canWrite } = useOrgRole();
  const variables = useQuery(
    api.environmentVariables.list,
    stageId ? { projectId: projectId, stageId: stageId } : "skip",
  );
  const setVariable = useMutation(api.environmentVariables.set);
  const removeVariable = useMutation(api.environmentVariables.remove);
  const revealVariable = useMutation(api.environmentVariables.reveal);

  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Keyed by id and updatedAt, so a value set after the reveal is not shown as current.
  const [revealedState, setRevealedState] = useState<{
    stageId: Id<"stages"> | null;
    values: Record<string, string>;
  }>({ stageId: null, values: {} });
  const revealed =
    revealedState.stageId === stageId ? revealedState.values : {};

  const [deletingVar, setDeletingVar] = useState<EnvironmentVariable | null>(
    null,
  );
  const [isDeletingVar, setIsDeletingVar] = useState(false);

  async function toggleReveal(variable: EnvironmentVariable): Promise<void> {
    if (!stageId) return;
    const revealKey = `${variable._id}:${variable.updatedAt}`;
    if (revealed[revealKey] !== undefined) {
      setRevealedState((prev) => {
        const next = {
          ...(prev.stageId === stageId ? prev.values : {}),
        };
        delete next[revealKey];

        return { stageId: stageId, values: next };
      });

      return;
    }
    const { value: plaintext } = await revealVariable({
      projectId: projectId,
      stageId: stageId,
      variableId: variable._id,
    });
    setRevealedState((prev) => ({
      stageId: stageId,
      values: {
        ...(prev.stageId === stageId ? prev.values : {}),
        [revealKey]: plaintext,
      },
    }));
  }

  async function handleAdd(): Promise<void> {
    if (!name.trim() || busy || !stageId) return;
    setBusy(true);
    setError(null);
    try {
      await setVariable({
        projectId: projectId,
        stageId: stageId,
        name: name.trim(),
        value: value,
      });
      void analytics.then((posthog): void => {
        posthog.capture("environment_variable_added", {
          has_value: Boolean(value),
        });
      });
      setName("");
      setValue("");
      setAdding(false);
    } catch (err) {
      setError(toErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteVar(): Promise<void> {
    if (!deletingVar) return;
    setIsDeletingVar(true);
    try {
      await removeVariable({ variableId: deletingVar._id });
      void analytics.then((posthog): void => {
        posthog.capture("environment_variable_removed");
      });
      setDeletingVar(null);
    } finally {
      setIsDeletingVar(false);
    }
  }

  if (!stageId) {
    return (
      <Section description="Environment variables for this stage.">
        <p className="text-sm text-muted-foreground">
          Select a stage to manage its variables.
        </p>
      </Section>
    );
  }

  return (
    <>
      <Section description="Environment variables for this stage.">
        {stageId && variables === undefined && (
          <p className="text-sm text-muted-foreground">Loading…</p>
        )}
        {variables && variables.length === 0 && (
          <p className="text-sm text-muted-foreground">No variables yet.</p>
        )}
        <div className="grid grid-cols-1 gap-2">
          {variables?.map((v) => {
            const shown = revealed[`${v._id}:${v.updatedAt}`];

            return (
              <div key={v._id} className="flex min-w-0 items-center gap-2">
                <code
                  className={cn(
                    FIELD_CLASS,
                    "truncate rounded-md bg-muted px-3 leading-8",
                  )}
                >
                  {v.name}
                </code>
                <code
                  className={cn(
                    FIELD_CLASS,
                    "truncate rounded-md bg-muted px-3 leading-8",
                  )}
                >
                  {shown !== undefined
                    ? shown || (
                        <span className="text-muted-foreground">empty</span>
                      )
                    : "••••••••"}
                </code>
                {canWrite && (
                  <>
                    <IconTooltip
                      label={
                        shown !== undefined
                          ? `Hide ${v.name}`
                          : `Reveal ${v.name}`
                      }
                    >
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        tone="muted"
                        className="shrink-0 cursor-pointer"
                        onClick={() =>
                          toggleReveal(v).catch((err) =>
                            setError(toErrorMessage(err)),
                          )
                        }
                      >
                        {shown !== undefined ? (
                          <EyeOff className="size-3.5" />
                        ) : (
                          <Eye className="size-3.5" />
                        )}
                      </Button>
                    </IconTooltip>
                    <IconTooltip label={`Delete ${v.name}`}>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        tone="muted-destructive"
                        className="shrink-0 cursor-pointer"
                        onClick={() => setDeletingVar(v)}
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </IconTooltip>
                  </>
                )}
              </div>
            );
          })}
        </div>
        {adding ? (
          <div className="flex min-w-0 items-center gap-2">
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="KEY_NAME"
              aria-label="Variable name"
              spellCheck={false}
              autoCapitalize="none"
              autoCorrect="off"
              className={cn(FIELD_CLASS, "md:text-xs")}
              // oxlint-disable-next-line jsx-a11y/no-autofocus -- opened by the user's Add click
              autoFocus
            />
            <SecretInput
              noun="value"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder="value"
              aria-label="Variable value"
              className={cn(FIELD_CLASS, "md:text-xs")}
            />
            <Button
              variant="ghost"
              size="icon-xs"
              tone="muted"
              className="shrink-0 cursor-pointer"
              disabled={!name.trim() || busy}
              onClick={handleAdd}
              title="Add variable"
              aria-label="Add variable"
            >
              <Check className="size-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              tone="muted-destructive"
              className="shrink-0 cursor-pointer"
              onClick={() => {
                setAdding(false);
                setName("");
                setValue("");
                setError(null);
              }}
              title="Cancel"
              aria-label="Cancel"
            >
              <X className="size-3.5" />
            </Button>
          </div>
        ) : canWrite ? (
          <Button
            variant="outline"
            size="sm"
            className="w-fit cursor-pointer"
            onClick={() => setAdding(true)}
          >
            <Plus className="mr-1 size-3.5" />
            Add Variable
          </Button>
        ) : null}
        {error ? (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        ) : null}
      </Section>

      {deletingVar && (
        <DeleteConfirmDialog
          open={deletingVar !== null}
          onOpenChange={(open) => {
            if (!open) setDeletingVar(null);
          }}
          resourceName={deletingVar.name}
          resourceType="variable"
          critical={false}
          onConfirm={handleDeleteVar}
          isDeleting={isDeletingVar}
        />
      )}
    </>
  );
}
