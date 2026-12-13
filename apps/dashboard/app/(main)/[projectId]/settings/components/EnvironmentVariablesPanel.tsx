"use client";

import {
  DataTable,
  DataTableBody,
  DataTableCell,
  DataTableHead,
  DataTableHeader,
  DataTableRow,
} from "@/app/components/DataTable";
import { DeleteConfirmDialog } from "@/app/components/DeleteConfirmDialog";
import { EmptyState } from "@/app/components/EmptyState";
import { IconTooltip } from "@/app/components/IconTooltip";
import { SearchInput } from "@/app/components/SearchInput";
import { SecretInput } from "@/app/components/SecretInput";
import { useShortcut } from "@/app/components/ShortcutProvider";
import { ListTitle } from "@/app/components/ListTitle";
import { Toolbar } from "@/app/components/Toolbar";
import { Button } from "@/app/components/ui/button";
import { Input } from "@/app/components/ui/input";
import { useListState } from "@/app/hooks/useListState";
import { useOrgRole } from "@/app/hooks/useOrgRole";
import { analytics } from "@/app/lib/analytics";
import { toErrorMessage } from "@/app/lib/errors";
import { formatDate } from "@/app/lib/formatTime";
import type { SortKey } from "@/app/lib/tableState";
import { api } from "@broods/convex/_generated/api";
import type { Id } from "@broods/convex/_generated/dataModel";
import { useMutation, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { Check, Eye, EyeOff, Plus, Trash2, X } from "lucide-react";
import { useRef, useState } from "react";
import { flushSync } from "react-dom";

type EnvironmentVariable = FunctionReturnType<
  typeof api.environmentVariables.list
>[number];
type Column = "name" | "updatedAt";

const FIELD_CLASS = "h-7 font-mono";

const NO_FIELDS: readonly never[] = [];

const NO_ROWS: EnvironmentVariable[] = [];

const SORT_KEY: Record<Column, (variable: EnvironmentVariable) => SortKey> = {
  name: (variable) => variable.name,
  updatedAt: (variable) => variable.updatedAt,
};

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
  const list = useListState({
    rows: variables ?? NO_ROWS,
    fields: NO_FIELDS,
    initialSort: { column: "name", dir: "asc" },
    sortKey: SORT_KEY,
    text: variableText,
  });

  const [adding, setAdding] = useState(false);
  const newButton = useRef<HTMLButtonElement>(null);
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

  useShortcut("table.create", () => canWrite && stageId && setAdding(true));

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
      closeAdd();
    } catch (err) {
      setError(toErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  function cancelAdd(): void {
    closeAdd();
    setName("");
    setValue("");
    setError(null);
  }

  // The button is disabled while the row is open, so it takes focus only once that has rendered.
  function closeAdd(): void {
    flushSync(() => setAdding(false));
    newButton.current?.focus();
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

  if (variables === undefined && stageId) {
    return <p className="text-xs text-muted-foreground">Loading…</p>;
  }
  const total = variables?.length ?? 0;

  return (
    <section className="flex flex-col">
      <ListTitle
        title="Environment variables"
        description="Set per stage. Values stay masked until revealed."
      />
      <div className="overflow-x-auto">
        <Toolbar>
          <SearchInput
            value={list.query}
            onChange={list.setQuery}
            fields={NO_FIELDS}
            placeholder="Search variables"
          />
          {canWrite && (
            <Button
              ref={newButton}
              size="sm"
              className="cursor-pointer"
              disabled={!stageId || adding}
              onClick={() => setAdding(true)}
            >
              <Plus className="size-4" />
              New variable
            </Button>
          )}
        </Toolbar>
        <DataTable>
          <DataTableHeader>
            <tr>
              <DataTableHead sort={list.sortFor("name")}>Name</DataTableHead>
              <DataTableHead>Value</DataTableHead>
              <DataTableHead sort={list.sortFor("updatedAt")}>
                Updated
              </DataTableHead>
              <DataTableHead align="right" />
            </tr>
          </DataTableHeader>
          <DataTableBody>
            {adding && (
              <DataTableRow
                onKeyDown={(event) => {
                  if (event.key === "Escape") cancelAdd();
                  if (
                    event.key === "Enter" &&
                    event.target instanceof HTMLInputElement
                  )
                    void handleAdd();
                }}
              >
                <DataTableCell>
                  <Input
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="KEY_NAME"
                    aria-label="Variable name"
                    spellCheck={false}
                    autoCapitalize="none"
                    autoCorrect="off"
                    className={FIELD_CLASS}
                    // oxlint-disable-next-line jsx-a11y/no-autofocus -- opened by the user's New variable click
                    autoFocus
                  />
                </DataTableCell>
                <DataTableCell>
                  <SecretInput
                    noun="value"
                    value={value}
                    onChange={(e) => setValue(e.target.value)}
                    placeholder="value"
                    aria-label="Variable value"
                    className={FIELD_CLASS}
                  />
                </DataTableCell>
                <DataTableCell muted>—</DataTableCell>
                <DataTableCell align="right">
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    tone="muted"
                    className="cursor-pointer"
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
                    className="cursor-pointer"
                    onClick={cancelAdd}
                    title="Cancel"
                    aria-label="Cancel"
                  >
                    <X className="size-3.5" />
                  </Button>
                </DataTableCell>
              </DataTableRow>
            )}
            {list.shown.map((v) => {
              const shown = revealed[`${v._id}:${v.updatedAt}`];

              return (
                <DataTableRow key={v._id}>
                  <DataTableCell className="font-mono font-medium">
                    <span className="block max-w-64 truncate">{v.name}</span>
                  </DataTableCell>
                  <DataTableCell className="font-mono">
                    <span className="block max-w-96 truncate">
                      {shown !== undefined
                        ? shown || (
                            <span className="text-muted-foreground">empty</span>
                          )
                        : "••••••••"}
                    </span>
                  </DataTableCell>
                  <DataTableCell muted>{formatDate(v.updatedAt)}</DataTableCell>
                  <DataTableCell align="right">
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
                            className="cursor-pointer"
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
                            className="cursor-pointer"
                            onClick={() => setDeletingVar(v)}
                          >
                            <Trash2 className="size-3.5" />
                          </Button>
                        </IconTooltip>
                      </>
                    )}
                  </DataTableCell>
                </DataTableRow>
              );
            })}
          </DataTableBody>
        </DataTable>
        {!stageId ? (
          <EmptyState title="Select a stage to manage its variables." />
        ) : (
          list.shown.length === 0 &&
          !adding && (
            <EmptyState
              title={
                total === 0
                  ? "No variables yet."
                  : "No variables match the search."
              }
              detail={
                total === 0 &&
                "Add one here, or push the ones your code reads from .env.local."
              }
              command={total === 0 ? "broods env sync" : undefined}
              action={
                total === 0 &&
                canWrite && (
                  <Button
                    size="sm"
                    className="cursor-pointer"
                    onClick={() => setAdding(true)}
                  >
                    <Plus className="size-4" />
                    New variable
                  </Button>
                )
              }
            />
          )
        )}
      </div>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}

      {deletingVar && (
        <DeleteConfirmDialog
          open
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
    </section>
  );
}

function variableText(variable: EnvironmentVariable): string {
  return variable.name;
}
