"use client";

import {
  DataTable,
  DataTableBody,
  DataTableCell,
  DataTableCopyItem,
  DataTableHead,
  DataTableHeader,
  DataTableRow,
} from "@/app/components/DataTable";
import { DeleteConfirmDialog } from "@/app/components/DeleteConfirmDialog";
import { EmptyState } from "@/app/components/EmptyState";
import { IconTooltip } from "@/app/components/IconTooltip";
import { SearchInput } from "@/app/components/SearchInput";
import { useShortcut } from "@/app/components/ShortcutProvider";
import { ListTitle } from "@/app/components/ListTitle";
import { Toolbar } from "@/app/components/Toolbar";
import { Button } from "@/app/components/ui/button";
import {
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuSeparator,
} from "@/app/components/ui/context-menu";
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
import { Textarea } from "@/app/components/ui/textarea";
import { useListState } from "@/app/hooks/useListState";
import { useOrgRole } from "@/app/hooks/useOrgRole";
import { toErrorMessage } from "@/app/lib/errors";
import type { SortKey } from "@/app/lib/tableState";
import { api } from "@broods/convex/_generated/api";
import type { Doc, Id } from "@broods/convex/_generated/dataModel";
import { useMutation, useQuery } from "convex/react";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";

type Policy = Doc<"agentPolicies">;
type PolicyRow = Policy & { agents: number | undefined };
type Column = "name" | "description" | "agents";

const DEFAULT_POLICY_DOCUMENT = {
  version: 1,
  // Audit first, so a new policy cannot break a live agent the moment it is attached.
  mode: "audit",
  rules: [
    {
      id: "allow-tools",
      effect: "allow",
      actions: ["tool.call"],
    },
  ],
};

const NO_FIELDS: readonly never[] = [];

const SORT_KEY: Record<Column, (policy: PolicyRow) => SortKey> = {
  name: (policy) => policy.name,
  description: (policy) => policy.description ?? null,
  agents: (policy) => policy.agents ?? null,
};

interface Props {
  projectId: Id<"projects">;
  stageId: Id<"stages"> | null | undefined;
}

export function PoliciesPanel({
  projectId,
  stageId,
}: Props): React.JSX.Element {
  const { canWrite } = useOrgRole();
  const policies = useQuery(
    api.agent.policies.listForStage,
    stageId ? { projectId: projectId, stageId: stageId } : "skip",
  );
  const usageCounts = useQuery(
    api.agent.policies.usageCounts,
    stageId ? { projectId: projectId, stageId: stageId } : "skip",
  );
  const removePolicy = useMutation(api.agent.policies.remove);
  const rows = useMemo(
    () =>
      (policies ?? []).map((policy) => ({
        ...policy,
        agents:
          usageCounts === undefined
            ? undefined
            : (usageCounts[policy._id] ?? 0),
      })),
    [policies, usageCounts],
  );
  const list = useListState({
    rows: rows,
    fields: NO_FIELDS,
    initialSort: { column: "name", dir: "asc" },
    sortKey: SORT_KEY,
    text: policyText,
  });

  const [editing, setEditing] = useState<Policy | "new" | null>(null);
  const [deletingPolicy, setDeletingPolicy] = useState<Policy | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  useShortcut("table.create", () => canWrite && stageId && setEditing("new"));

  async function deletePolicy(): Promise<void> {
    if (!deletingPolicy) return;
    setIsDeleting(true);
    try {
      await removePolicy({ policyId: deletingPolicy._id });
      setDeletingPolicy(null);
    } finally {
      setIsDeleting(false);
    }
  }

  if (policies === undefined && stageId !== null) {
    return <p className="text-sm text-muted-foreground">Loading…</p>;
  }
  const total = policies?.length ?? 0;

  return (
    <section className="flex flex-col">
      <ListTitle
        title="Policies"
        description="Reusable runtime authorization policies for agents."
      />
      <div className="overflow-x-auto">
        <Toolbar>
          <SearchInput
            value={list.query}
            onChange={list.setQuery}
            fields={NO_FIELDS}
            placeholder="Search policies"
          />
          {canWrite && (
            <Button
              size="sm"
              className="cursor-pointer"
              disabled={!stageId}
              onClick={() => setEditing("new")}
            >
              <Plus className="size-4" />
              New policy
            </Button>
          )}
        </Toolbar>
        <DataTable>
          <DataTableHeader>
            <tr>
              <DataTableHead sort={list.sortFor("name")}>Name</DataTableHead>
              <DataTableHead sort={list.sortFor("description")}>
                Description
              </DataTableHead>
              <DataTableHead sort={list.sortFor("agents")}>
                Agents
              </DataTableHead>
              <DataTableHead align="right" />
            </tr>
          </DataTableHeader>
          <DataTableBody>
            {list.shown.map((policy) => (
              <DataTableRow
                key={policy._id}
                onClick={canWrite ? () => setEditing(policy) : undefined}
                menu={
                  <>
                    <ContextMenuGroup>
                      {canWrite && (
                        <ContextMenuItem
                          className="cursor-pointer"
                          onClick={() => setEditing(policy)}
                        >
                          <Pencil />
                          Edit
                        </ContextMenuItem>
                      )}
                      <DataTableCopyItem
                        value={policy.name}
                        label="Copy name"
                      />
                    </ContextMenuGroup>
                    {canWrite && (
                      <>
                        <ContextMenuSeparator />
                        <ContextMenuGroup>
                          <ContextMenuItem
                            variant="destructive"
                            className="cursor-pointer"
                            onClick={() => setDeletingPolicy(policy)}
                          >
                            <Trash2 />
                            Delete
                          </ContextMenuItem>
                        </ContextMenuGroup>
                      </>
                    )}
                  </>
                }
              >
                <DataTableCell className="font-medium">
                  <span className="inline-flex items-center gap-1.5">
                    {policy.name}
                    {policy.managedBy === "cli" && (
                      <span className="rounded border border-border px-1 text-xs text-muted-foreground">
                        CLI
                      </span>
                    )}
                  </span>
                </DataTableCell>
                <DataTableCell muted title={policy.description}>
                  <span className="block max-w-96 truncate">
                    {policy.description || "—"}
                  </span>
                </DataTableCell>
                <DataTableCell muted className="tabular-nums">
                  {policy.agents === undefined
                    ? "…"
                    : `${policy.agents} agent${policy.agents === 1 ? "" : "s"}`}
                </DataTableCell>
                <DataTableCell align="right">
                  {canWrite && (
                    <IconTooltip label={`Delete ${policy.name}`}>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        tone="muted-destructive"
                        className="cursor-pointer"
                        onClick={(event) => {
                          event.stopPropagation();
                          setDeletingPolicy(policy);
                        }}
                      >
                        <Trash2 />
                      </Button>
                    </IconTooltip>
                  )}
                </DataTableCell>
              </DataTableRow>
            ))}
          </DataTableBody>
        </DataTable>
        {!stageId ? (
          <EmptyState title="Select a stage to manage policies." />
        ) : (
          list.shown.length === 0 && (
            <EmptyState
              title={
                total === 0
                  ? "No policies yet."
                  : "No policies match the search."
              }
              detail={
                total === 0 &&
                "A policy names what an agent may do. Attach it in the agent's Policies tab."
              }
            />
          )
        )}
      </div>

      {editing && stageId && (
        <PolicyDialog
          projectId={projectId}
          stageId={stageId}
          policy={editing === "new" ? undefined : editing}
          onClose={() => setEditing(null)}
        />
      )}
      {deletingPolicy && (
        <DeleteConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open) setDeletingPolicy(null);
          }}
          resourceName={deletingPolicy.name}
          resourceType="policy"
          critical={false}
          onConfirm={deletePolicy}
          isDeleting={isDeleting}
        />
      )}
    </section>
  );
}

function PolicyDialog({
  projectId,
  stageId,
  policy,
  onClose,
}: {
  projectId: Id<"projects">;
  stageId: Id<"stages">;
  policy?: Policy;
  onClose: () => void;
}): React.JSX.Element {
  const createPolicy = useMutation(api.agent.policies.create);
  const updatePolicy = useMutation(api.agent.policies.update);
  const [name, setName] = useState(policy?.name ?? "");
  const [description, setDescription] = useState(policy?.description ?? "");
  const [documentText, setDocumentText] = useState(
    JSON.stringify(policy?.document ?? DEFAULT_POLICY_DOCUMENT, null, 2),
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function savePolicy(): Promise<void> {
    if (!name.trim()) return;
    let document: unknown;
    try {
      document = JSON.parse(documentText);
    } catch {
      setError("Policy document must be valid JSON.");

      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (policy) {
        await updatePolicy({
          policyId: policy._id,
          name: name.trim(),
          description: description.trim() || null,
          document: document,
        });
      } else {
        await createPolicy({
          projectId: projectId,
          stageId: stageId,
          name: name.trim(),
          description: description.trim() || undefined,
          document: document,
        });
      }
      onClose();
    } catch (err) {
      setError(toErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{policy ? "Edit policy" : "New policy"}</DialogTitle>
          <DialogDescription>
            Rules this stage&apos;s agents run under, as a JSON document.
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void savePolicy();
          }}
        >
          <div className="grid gap-3 py-2">
            <div className="grid gap-1">
              <Label htmlFor="policy-name" variant="muted">
                Name
              </Label>
              <Input
                id="policy-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="Policy name"
              />
            </div>
            <div className="grid gap-1">
              <Label htmlFor="policy-description" variant="muted">
                Description
              </Label>
              <Input
                id="policy-description"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                placeholder="Description"
              />
            </div>
            <div className="grid gap-1">
              <Label htmlFor="policy-document" variant="muted">
                Document
              </Label>
              <Textarea
                id="policy-document"
                variant="code"
                value={documentText}
                onChange={(event) => setDocumentText(event.target.value)}
                className="max-h-96 min-h-64"
              />
            </div>
            {error && (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="cursor-pointer"
              onClick={onClose}
              disabled={busy}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              className="cursor-pointer"
              disabled={busy || !name.trim()}
              type="submit"
            >
              {busy ? "Saving…" : policy ? "Save" : "Create"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function policyText(policy: PolicyRow): string {
  return `${policy.name} ${policy.description ?? ""}`;
}
