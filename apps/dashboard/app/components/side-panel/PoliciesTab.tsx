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
import {
  CodeSetLock,
  CodeSetRow,
} from "@/app/components/side-panel/ConfigControls";
import { Button } from "@/app/components/ui/button";
import {
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuSeparator,
} from "@/app/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/app/components/ui/dropdown-menu";
import { toErrorMessage } from "@/app/lib/errors";
import { api } from "@broods/convex/_generated/api";
import { useQuery } from "convex/react";
import { Unlink } from "lucide-react";
import { useState } from "react";

interface Props {
  assignedPolicyIds: string[];
  /** A code-managed agent: its deploy writes the list, so it reads as code-set and never saves. */
  locked: boolean;
  /** `null` clears the list. Absent when the viewer cannot write. */
  onUpdatePolicyConfig?: (policies: string[] | null) => Promise<void>;
}

export function PoliciesTab({
  assignedPolicyIds,
  locked,
  onUpdatePolicyConfig,
}: Props): React.JSX.Element {
  const update = locked ? undefined : onUpdatePolicyConfig;
  const policies = useQuery(api.access.listPolicies, {});
  const assigned = new Set(assignedPolicyIds);
  const attached = (policies ?? []).filter((policy) =>
    assigned.has(policy._id),
  );
  const attachable = (policies ?? []).filter(
    (policy) => !assigned.has(policy._id),
  );

  const [error, setError] = useState<string | null>(null);
  const write = (next: string[]): void => {
    setError(null);
    update?.(next.length === 0 ? null : next).catch((e: unknown): void =>
      setError(toErrorMessage(e)),
    );
  };

  return (
    <div className="flex flex-1 flex-col gap-3 p-4">
      <div className="flex items-center justify-between">
        <h3 className="flex items-center gap-1 text-sm font-medium text-muted-foreground">
          Policies
          {locked && <CodeSetLock />}
        </h3>
        {update && attachable.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="outline"
                  size="sm"
                  className="cursor-pointer"
                />
              }
            >
              Attach policy
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {attachable.map((policy) => (
                <DropdownMenuItem
                  key={policy._id}
                  onClick={() => write([...assignedPolicyIds, policy._id])}
                >
                  {policy.name}
                  <span className="text-muted-foreground">{policy.scope}</span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <CodeSetRow locked={locked}>
        {policies === undefined ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : attached.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Without a policy, nothing is checked.
          </p>
        ) : (
          <DataTable>
            <DataTableHeader className="static">
              <tr>
                <DataTableHead>Policy</DataTableHead>
                <DataTableHead>Permissions</DataTableHead>
                <DataTableHead>Mode</DataTableHead>
                <DataTableHead align="right" />
              </tr>
            </DataTableHeader>
            <DataTableBody>
              {attached.map((policy) => (
                <DataTableRow
                  key={policy._id}
                  menu={
                    <>
                      <ContextMenuGroup>
                        <DataTableCopyItem
                          value={policy.name}
                          label="Copy name"
                        />
                      </ContextMenuGroup>
                      {update && (
                        <>
                          <ContextMenuSeparator />
                          <ContextMenuGroup>
                            <ContextMenuItem
                              className="cursor-pointer"
                              onClick={() =>
                                write(
                                  assignedPolicyIds.filter(
                                    (id) => id !== policy._id,
                                  ),
                                )
                              }
                            >
                              <Unlink />
                              Detach
                            </ContextMenuItem>
                          </ContextMenuGroup>
                        </>
                      )}
                    </>
                  }
                >
                  <DataTableCell>{policy.name}</DataTableCell>
                  <DataTableCell muted className="max-w-48 truncate font-mono">
                    {policy.permissions.join(", ") || "—"}
                  </DataTableCell>
                  <DataTableCell muted>{policy.mode}</DataTableCell>
                  <DataTableCell align="right">
                    {update && (
                      <Button
                        variant="ghost"
                        size="sm"
                        tone="muted"
                        className="cursor-pointer"
                        onClick={() =>
                          write(
                            assignedPolicyIds.filter((id) => id !== policy._id),
                          )
                        }
                      >
                        Detach
                      </Button>
                    )}
                  </DataTableCell>
                </DataTableRow>
              ))}
            </DataTableBody>
          </DataTable>
        )}
      </CodeSetRow>
    </div>
  );
}
