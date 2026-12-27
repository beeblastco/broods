"use client";

import type { NodeType } from "@/app/components/canvas/nodeTemplates";
import type { CodeOwner } from "@/app/hooks/useNodeOwnership";
import { Button } from "@/app/components/ui/button";

const DELETE_DESCRIPTIONS: Record<NodeType, string> = {
  agent: "Permanently delete this agent and all its data.",
  mcp: "Delete the MCP server registration.",
  workspace:
    "Move this workspace and its files to the trash. For 7 days `broods workspace undelete` brings them back.",
  sandbox: "Delete this sandbox from the stage.",
  skill: "Remove this skill from the canvas.",
};

export function SettingsTab({
  nodeType,
  onDelete,
  managedByCode = false,
  codeOwner,
  deleteLocked = managedByCode,
}: {
  nodeType: NodeType;
  onDelete: () => void;
  managedByCode?: boolean;
  codeOwner?: CodeOwner;
  deleteLocked?: boolean;
}): React.JSX.Element {
  // A stale layout can carry a retired node type: fall back rather than crash the panel.
  const description =
    DELETE_DESCRIPTIONS[nodeType] ?? "Remove this node from the canvas.";

  return (
    <div className="flex flex-1 flex-col gap-5 p-4">
      {deleteLocked ? (
        <div className="rounded-lg border border-destructive/40 p-4">
          <div className="flex items-center justify-between gap-3">
            <div>
              <p className="text-sm font-medium text-destructive">
                Danger zone
              </p>
              <p className="mt-0.5 text-sm text-muted-foreground">
                {managedByCode && codeOwner === "api" ? (
                  <>
                    Managed through the account API. Delete it via{" "}
                    <span className="font-mono">DELETE /v1/…</span> (or the SDK)
                    instead.
                  </>
                ) : managedByCode ? (
                  <>
                    Managed by code in{" "}
                    <span className="font-mono">broods/</span>. Delete it from
                    your code, then run{" "}
                    <span className="font-mono">broods deploy --prune</span>.
                  </>
                ) : (
                  "Checking ownership before delete is available."
                )}
              </p>
            </div>
            <Button
              variant="destructive"
              size="sm"
              className="shrink-0 cursor-not-allowed"
              disabled
            >
              Delete
            </Button>
          </div>
        </div>
      ) : (
        <div className="rounded-lg border border-destructive/40 p-4">
          <div className="flex items-center justify-between gap-3">
            <div>
              <p className="text-sm font-medium text-destructive">
                Danger zone
              </p>
              <p className="mt-0.5 text-sm text-muted-foreground">
                {description}
              </p>
            </div>
            <Button
              variant="destructive"
              size="sm"
              className="shrink-0 cursor-pointer"
              onClick={onDelete}
            >
              Delete
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
