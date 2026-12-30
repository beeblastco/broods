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
import { DeleteZone } from "@/app/components/DangerZone";
import { DeleteConfirmDialog } from "@/app/components/DeleteConfirmDialog";
import { DetailRows, type DetailRow } from "@/app/components/DetailSections";
import { DetailPanel, DetailSplit } from "@/app/components/DetailSplit";
import { EmptyState } from "@/app/components/EmptyState";
import { SearchInput } from "@/app/components/SearchInput";
import { useShortcut } from "@/app/components/ShortcutProvider";
import { StatusWord } from "@/app/components/StatusDot";
import { ListTitle } from "@/app/components/ListTitle";
import { FilterButton, Toolbar } from "@/app/components/Toolbar";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/app/components/ui/select";
import { PLATFORM, Who } from "@/app/components/Who";
import { createdRows } from "./createdRows";
import { useListState } from "@/app/hooks/useListState";
import { usePermissions } from "@/app/hooks/usePermissions";
import { useSubmit } from "@/app/hooks/useSubmit";
import { formatDate } from "@/app/lib/formatTime";
import type { SortKey } from "@/app/lib/tableState";
import { parseAsId } from "@/app/lib/urlState";
import { api } from "@broods/convex/_generated/api";
import type { Id } from "@broods/convex/_generated/dataModel";
import { POLICY_CONDITION_ATTRIBUTES } from "@broods/convex/model/policyDocument";
import {
  POLICY_CONDITION_OPERATORS,
  type PolicyConditionOperator,
} from "@broods/convex/model/policyRules";
import type { FunctionReturnType } from "convex/server";
import { useMutation, useQuery } from "convex/react";
import { PanelRight, Pencil, Plus, Trash2 } from "lucide-react";
import { useQueryState } from "nuqs";
import { useState } from "react";

type Policy = FunctionReturnType<typeof api.access.listPolicies>[number];
type Column =
  | "name"
  | "description"
  | "permissions"
  | "scope"
  | "mode"
  | "createdAt";
type Field = (typeof QUERY_FIELDS)[number];
type Mode = Policy["mode"];

interface ScopeItem {
  value: string;
  label: string;
  projectId?: Id<"projects">;
  stageId?: Id<"stages">;
}

const QUERY_FIELDS = ["scope", "mode"] as const;

const TABLE_MIN_WIDTH = 640;

const POLICY_ID = parseAsId<"agentPolicies">();

const NO_ROWS: Policy[] = [];

const ORGANIZATION: ScopeItem = {
  value: "organization",
  label: "Organization",
};

const MODES: Array<{ value: Mode; label: string }> = [
  { value: "audit", label: "Audit: record decisions, block nothing" },
  { value: "enforce", label: "Enforce: block what a rule denies" },
];

const SORT_KEY: Record<Column, (policy: Policy) => SortKey> = {
  name: (policy) => policy.name,
  description: (policy) => policy.description ?? null,
  permissions: (policy) => policy.permissions.length,
  scope: (policy) => policy.scope,
  mode: (policy) => policy.mode,
  createdAt: (policy) => policy.createdAt,
};

export function OrgPoliciesPanel(): React.JSX.Element {
  const { can } = usePermissions();
  const canChange = can("access:write");
  const policies = useQuery(api.access.listPolicies, {});
  const removePolicy = useMutation(api.access.removePolicy);
  const [selectedId, setSelectedId] = useQueryState("sel", POLICY_ID);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<Policy | null>(null);
  const [deleting, setDeleting] = useState<Policy | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const list = useListState({
    rows: policies ?? NO_ROWS,
    fields: QUERY_FIELDS,
    initialSort: { column: "name", dir: "asc" },
    sortKey: SORT_KEY,
    matches: matchesField,
    text: searchText,
  });
  const selected = policies?.find((policy) => policy._id === selectedId);
  const filters = {
    scope: list.filterFor("scope", [
      ...new Set((policies ?? []).map((policy) => policy.scope.toLowerCase())),
    ]),
    mode: list.filterFor("mode", ["audit", "enforce"]),
  };

  useShortcut("table.create", () => canChange && setCreating(true));

  if (policies === undefined) {
    return <p className="px-6 pt-6 text-sm text-muted-foreground">Loading…</p>;
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <ListTitle
        title="Policies"
        description="Rules that allow or deny actions, attached to roles, agents and channels."
      />
      <Toolbar>
        <SearchInput
          value={list.query}
          onChange={list.setQuery}
          fields={QUERY_FIELDS}
          placeholder="Search policies · scope: mode:"
        />
        <FilterButton
          columns={[
            { label: "Scope", filter: filters.scope },
            { label: "Mode", filter: filters.mode },
          ]}
        />
        {canChange && (
          <Button
            size="sm"
            className="cursor-pointer"
            onClick={() => setCreating(true)}
          >
            <Plus className="size-4" />
            New policy
          </Button>
        )}
      </Toolbar>
      <DetailSplit
        flush
        tableMinWidth={TABLE_MIN_WIDTH}
        detail={
          selected && (
            <PolicyPanel
              key={selected._id}
              policy={selected}
              canChange={canChange}
              onClose={() => setSelectedId(null)}
            />
          )
        }
      >
        <DataTable>
          <DataTableHeader>
            <tr>
              <DataTableHead sort={list.sortFor("name")}>Policy</DataTableHead>
              <DataTableHead sort={list.sortFor("description")}>
                Description
              </DataTableHead>
              <DataTableHead sort={list.sortFor("permissions")}>
                Permissions
              </DataTableHead>
              <DataTableHead sort={list.sortFor("scope")}>Scope</DataTableHead>
              <DataTableHead sort={list.sortFor("mode")}>Mode</DataTableHead>
              <DataTableHead sort={list.sortFor("createdAt")}>
                Created
              </DataTableHead>
              <DataTableHead>Created by</DataTableHead>
            </tr>
          </DataTableHeader>
          <DataTableBody>
            {list.shown.map((policy) => {
              const editable = canChange && policy.managedBy !== "cli";
              const isSelected = selectedId === policy._id;

              return (
                <DataTableRow
                  key={policy._id}
                  selected={isSelected}
                  onClick={() => setSelectedId(isSelected ? null : policy._id)}
                  menu={
                    <>
                      <ContextMenuGroup>
                        <ContextMenuItem
                          className="cursor-pointer"
                          onClick={() =>
                            setSelectedId(isSelected ? null : policy._id)
                          }
                        >
                          <PanelRight />
                          {isSelected ? "Close details" : "Open details"}
                        </ContextMenuItem>
                        {editable && (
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
                      {editable && (
                        <>
                          <ContextMenuSeparator />
                          <ContextMenuGroup>
                            <ContextMenuItem
                              variant="destructive"
                              className="cursor-pointer"
                              onClick={() => setDeleting(policy)}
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
                    {policy.name}
                  </DataTableCell>
                  <DataTableCell muted className="max-w-72 truncate">
                    {policy.description || "—"}
                  </DataTableCell>
                  <DataTableCell className="tabular-nums">
                    {policy.permissions.length}
                  </DataTableCell>
                  <DataTableCell muted>{policy.scope}</DataTableCell>
                  <DataTableCell>
                    <StatusWord
                      tone={policy.mode === "enforce" ? "ok" : "ended"}
                    >
                      {policy.mode}
                    </StatusWord>
                  </DataTableCell>
                  <DataTableCell muted>
                    {formatDate(policy.createdAt)}
                  </DataTableCell>
                  <DataTableCell>
                    <Who actor={policy.createdBy ?? PLATFORM} />
                  </DataTableCell>
                </DataTableRow>
              );
            })}
          </DataTableBody>
        </DataTable>
        {list.shown.length === 0 && (
          <EmptyState
            title={
              policies.length === 0
                ? "No policies yet."
                : "No policies match the current filters."
            }
            detail={
              policies.length === 0 &&
              "A policy is a named set of rules. Roles, agents and channels attach it."
            }
          />
        )}
      </DetailSplit>
      {creating && <PolicyDialog onClose={() => setCreating(false)} />}
      {editing && (
        <PolicyDialog policy={editing} onClose={() => setEditing(null)} />
      )}
      {deleting && (
        <DeleteConfirmDialog
          open
          onOpenChange={(open) => !open && setDeleting(null)}
          resourceName={deleting.name}
          resourceType="policy"
          critical={false}
          isDeleting={isDeleting}
          onConfirm={async (): Promise<void> => {
            setIsDeleting(true);
            try {
              await removePolicy({ policyId: deleting._id });
              if (selectedId === deleting._id) void setSelectedId(null);
              setDeleting(null);
            } finally {
              setIsDeleting(false);
            }
          }}
        />
      )}
    </div>
  );
}

function PolicyPanel({
  policy,
  canChange,
  onClose,
}: {
  policy: Policy;
  canChange: boolean;
  onClose: () => void;
}): React.JSX.Element {
  const removeRule = useMutation(api.access.removeRule);
  const removePolicy = useMutation(api.access.removePolicy);
  const [editing, setEditing] = useState(false);
  const [adding, setAdding] = useState(false);
  const { error, run } = useSubmit();
  const editable = canChange && policy.managedBy !== "cli";
  const facts: DetailRow[] = [
    {
      key: "description",
      label: "Description",
      value: policy.description || "—",
      words: true,
    },
    { key: "scope", label: "Scope", value: policy.scope, words: true },
    { key: "mode", label: "Mode", value: policy.mode, words: true },
    ...createdRows(policy.createdAt, policy.createdBy),
  ];

  return (
    <DetailPanel
      title={policy.name}
      actions={
        editable && (
          <Button
            variant="outline"
            size="xs"
            tone="muted"
            className="cursor-pointer"
            onClick={() => setEditing(true)}
          >
            Edit
          </Button>
        )
      }
      onClose={onClose}
    >
      <DetailRows rows={facts} />
      {policy.managedBy === "cli" && (
        <p className="mt-2 text-sm text-muted-foreground">
          Managed by code. Change it in the project and deploy.
        </p>
      )}
      {error && (
        <p role="alert" className="mt-2 text-sm text-destructive">
          {error}
        </p>
      )}

      <div className="mt-5 mb-1.5 flex items-center justify-between gap-2">
        <h4 className="text-sm font-medium text-muted-foreground">
          Rules · {policy.rules.length}
        </h4>
        {editable && (
          <Button
            variant="outline"
            size="sm"
            tone="muted"
            className="cursor-pointer"
            onClick={() => setAdding(true)}
          >
            Add rule
          </Button>
        )}
      </div>
      {policy.rules.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No rules yet. A rule is one permission in one scope.
        </p>
      ) : (
        <ul className="text-xs">
          {policy.rules.map((rule) => (
            <li
              key={rule.id}
              className="grid grid-cols-[3.5rem_minmax(0,1fr)_auto] items-baseline gap-2 border-b border-border/60 py-1.5"
            >
              <StatusWord tone={rule.effect === "allow" ? "ok" : "error"}>
                {rule.effect}
              </StatusWord>
              <div className="min-w-0 font-mono break-words">
                {rule.permissions.join(", ")}
                {rule.target && (
                  <>
                    <span className="text-muted-foreground"> on </span>
                    {rule.target}
                  </>
                )}
                {rule.scope !== "organization" && (
                  <span className="text-muted-foreground">
                    {" "}
                    in {rule.scope}
                  </span>
                )}
                {rule.condition && (
                  <div className="text-muted-foreground">
                    if {rule.condition}
                  </div>
                )}
              </div>
              {editable && (
                <Button
                  variant="ghost"
                  size="xs"
                  tone="muted"
                  className="cursor-pointer"
                  onClick={() =>
                    run(() =>
                      removeRule({ policyId: policy._id, ruleId: rule.id }),
                    )
                  }
                >
                  Remove
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}

      {editable && (
        <DeleteZone
          description="Delete the policy. Detach it from every role, agent and channel record that lists it first."
          resourceName={policy.name}
          resourceType="policy"
          onDelete={() => removePolicy({ policyId: policy._id })}
          onDeleted={onClose}
        />
      )}

      {editing && (
        <PolicyDialog policy={policy} onClose={() => setEditing(false)} />
      )}
      {adding && (
        <AddRuleDialog policyId={policy._id} onClose={() => setAdding(false)} />
      )}
    </DetailPanel>
  );
}

function PolicyDialog({
  policy,
  onClose,
}: {
  policy?: Policy;
  onClose: () => void;
}): React.JSX.Element {
  const create = useMutation(api.access.createPolicy);
  const update = useMutation(api.access.updatePolicy);
  const [name, setName] = useState(policy?.name ?? "");
  const [description, setDescription] = useState(policy?.description ?? "");
  const [mode, setMode] = useState<Mode>(policy?.mode ?? "audit");
  const { pending, error, run } = useSubmit();

  async function submit(): Promise<void> {
    const done = await run(() =>
      policy
        ? update({
            policyId: policy._id,
            name: name.trim(),
            description: description.trim() || null,
            mode: mode,
          })
        : create({
            name: name.trim(),
            description: description.trim() || undefined,
            mode: mode,
          }),
    );
    if (done) onClose();
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !pending && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{policy ? "Edit policy" : "New policy"}</DialogTitle>
          <DialogDescription>
            A policy is named rules. Add them once it exists.
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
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
                placeholder="Support runner"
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
                placeholder="Run and watch the support agents"
              />
            </div>
            <div className="grid gap-1">
              <Label htmlFor="policy-mode" variant="muted">
                Mode
              </Label>
              <Select
                items={MODES}
                value={mode}
                onValueChange={(value) => {
                  const picked = MODES.find((item) => item.value === value);
                  if (picked) setMode(picked.value);
                }}
              >
                <SelectTrigger
                  id="policy-mode"
                  className="w-full cursor-pointer"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {MODES.map((item) => (
                    <SelectItem
                      key={item.value}
                      value={item.value}
                      className="cursor-pointer"
                    >
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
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
              disabled={pending}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              className="cursor-pointer"
              type="submit"
              disabled={pending || !name.trim()}
            >
              {pending ? "Saving…" : policy ? "Save" : "Create"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function AddRuleDialog({
  policyId,
  onClose,
}: {
  policyId: Id<"agentPolicies">;
  onClose: () => void;
}): React.JSX.Element {
  const addRule = useMutation(api.access.addRule);
  const permissions = useQuery(api.access.listPermissions, {});
  const projects = useQuery(api.dashboardReads.projects, {});
  const [permission, setPermission] = useState("");
  const [effect, setEffect] = useState<"allow" | "deny">("allow");
  const [scope, setScope] = useState<ScopeItem>(ORGANIZATION);
  const [attribute, setAttribute] = useState("");
  const [operator, setOperator] = useState<PolicyConditionOperator>("equals");
  const [value, setValue] = useState("");
  const { pending, error, run } = useSubmit();
  const stages = useQuery(
    api.dashboardReads.stages,
    scope.projectId ? { projectId: scope.projectId } : "skip",
  );

  const scopeItems: ScopeItem[] = [
    ORGANIZATION,
    ...(projects ?? []).map((project): ScopeItem => ({
      value: project._id,
      label: `Project ${project.name}`,
      projectId: project._id,
    })),
    ...(stages ?? []).map((stage): ScopeItem => ({
      value: stage._id,
      label: `Stage ${stage.name}`,
      projectId: stage.projectId,
      stageId: stage._id,
    })),
  ];
  const permissionItems = (permissions ?? []).map((row) => ({
    value: row.name,
    label: row.name,
  }));

  async function submit(): Promise<void> {
    const done = await run(() =>
      addRule({
        policyId: policyId,
        permission: permission,
        effect: effect,
        scope: { projectId: scope.projectId, stageId: scope.stageId },
        ...(attribute.trim()
          ? {
              condition: {
                attribute: attribute.trim(),
                operator: operator,
                value: value.trim(),
              },
            }
          : {}),
      }),
    );
    if (done) onClose();
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !pending && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Add rule</DialogTitle>
          <DialogDescription>One permission in one scope.</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <div className="grid gap-3 py-2">
            <div className="grid gap-1">
              <Label htmlFor="rule-permission" variant="muted">
                Permission
              </Label>
              <Select
                items={permissionItems}
                value={permission}
                onValueChange={(next) => next !== null && setPermission(next)}
              >
                <SelectTrigger
                  id="rule-permission"
                  className="w-full cursor-pointer"
                >
                  <SelectValue placeholder="Pick a permission" />
                </SelectTrigger>
                <SelectContent>
                  {permissionItems.map((item) => (
                    <SelectItem
                      key={item.value}
                      value={item.value}
                      className="cursor-pointer font-mono text-mono"
                    >
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1">
                <Label htmlFor="rule-effect" variant="muted">
                  Effect
                </Label>
                <Select
                  items={[
                    { value: "allow", label: "Allow" },
                    { value: "deny", label: "Deny" },
                  ]}
                  value={effect}
                  onValueChange={(next) =>
                    (next === "allow" || next === "deny") && setEffect(next)
                  }
                >
                  <SelectTrigger
                    id="rule-effect"
                    className="w-full cursor-pointer"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="allow" className="cursor-pointer">
                      Allow
                    </SelectItem>
                    <SelectItem value="deny" className="cursor-pointer">
                      Deny
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="grid gap-1">
                <Label htmlFor="rule-scope" variant="muted">
                  Scope
                </Label>
                <Select
                  items={scopeItems}
                  value={scope.value}
                  onValueChange={(next) => {
                    const picked = scopeItems.find(
                      (item) => item.value === next,
                    );
                    if (picked) setScope(picked);
                  }}
                >
                  <SelectTrigger
                    id="rule-scope"
                    className="w-full cursor-pointer"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {scopeItems.map((item) => (
                      <SelectItem
                        key={item.value}
                        value={item.value}
                        className="cursor-pointer"
                      >
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="grid gap-1">
              <Label variant="muted">Condition (optional)</Label>
              <div className="grid grid-cols-[1fr_auto_1fr] gap-2">
                <Input
                  value={attribute}
                  onChange={(event) => setAttribute(event.target.value)}
                  placeholder={POLICY_CONDITION_ATTRIBUTES[0]}
                  aria-label="Condition attribute"
                  className="font-mono"
                />
                <Select
                  items={POLICY_CONDITION_OPERATORS}
                  value={operator}
                  onValueChange={(next) => {
                    const picked = POLICY_CONDITION_OPERATORS.find(
                      (item) => item.value === next,
                    );
                    if (picked) setOperator(picked.value);
                  }}
                >
                  <SelectTrigger
                    aria-label="Condition operator"
                    className="w-24 cursor-pointer"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {POLICY_CONDITION_OPERATORS.map((item) => (
                      <SelectItem
                        key={item.value}
                        value={item.value}
                        className="cursor-pointer"
                      >
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Input
                  value={value}
                  onChange={(event) => setValue(event.target.value)}
                  placeholder="bash"
                  aria-label="Condition value"
                  className="font-mono"
                />
              </div>
              <p className="text-xs text-muted-foreground">
                Attributes available: {POLICY_CONDITION_ATTRIBUTES.join(", ")}.
              </p>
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
              disabled={pending}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              className="cursor-pointer"
              type="submit"
              disabled={pending || !permission}
            >
              {pending ? "Adding…" : "Add"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function matchesField(policy: Policy, field: Field, value: string): boolean {
  return field === "scope"
    ? policy.scope.toLowerCase().startsWith(value)
    : policy.mode === value;
}

function searchText(policy: Policy): string {
  return `${policy.name} ${policy.description ?? ""}`;
}
