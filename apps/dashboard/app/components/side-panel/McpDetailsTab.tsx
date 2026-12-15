"use client";

import { isCodeManagedOwner } from "@/app/components/canvas/edgeOwnership";
import {
  CodeSetLock,
  CodeSetRow,
} from "@/app/components/side-panel/ConfigControls";
import { Button } from "@/app/components/ui/button";
import { useOrgRole } from "@/app/hooks/useOrgRole";
import { Input } from "@/app/components/ui/input";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/app/components/ui/select";
import { Switch } from "@/app/components/ui/switch";
import { SectionHeader } from "@/app/components/side-panel/SectionHeader";
import { useConnectedAgentConfig } from "@/app/hooks/useConnectedAgentConfig";
import {
  readAgentBranch,
  type FlatAgentConfig,
} from "@/app/lib/agentConfigCodec";
import { toErrorMessage } from "@/app/lib/errors";
import { api } from "@broods/convex/_generated/api";
import type { Doc, Id } from "@broods/convex/_generated/dataModel";
import { enabledMcpEntry } from "@broods/convex/model/envRefs";
import { useAction, useQuery } from "convex/react";
import { useState } from "react";

const RUNTIME_OPTIONS = [
  { value: "auto", label: "Auto" },
  { value: "lambda", label: "Lambda" },
];

type McpRuntime = NonNullable<Doc<"mcp">["runtime"]>;

/** `locked`: a code-managed server; its deploy writes the runtime, never Enabled. */
export function McpDetailsTab({
  locked,
  projectId,
  stageId,
  nodeId,
  nodeLabel,
  editName,
  setEditName,
  onSaveName,
  nameChanged,
  isSavingName,
}: {
  locked: boolean;
  projectId: Id<"projects"> | undefined;
  stageId: Id<"stages"> | null;
  nodeId: string;
  nodeLabel: string;
  editName: string;
  setEditName: (name: string) => void;
  onSaveName: () => void;
  nameChanged: boolean;
  isSavingName: boolean;
}): React.JSX.Element {
  const { canWrite } = useOrgRole();
  const canQuery = !!projectId && !!stageId;
  const server = useQuery(
    api.mcp.getByNode,
    canQuery
      ? { projectId: projectId, stageId: stageId, nodeId: nodeId }
      : "skip",
  );
  const saveForNode = useAction(api.mcp.saveForNode);

  const [isSavingStatus, setIsSavingStatus] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);

  const isEnabled = server?.disabled !== true;

  async function saveServer(patch: {
    disabled?: boolean;
    runtime?: McpRuntime;
  }): Promise<void> {
    if (!projectId || !stageId) {
      setStatusError("Select a stage before changing this server.");

      return;
    }

    setIsSavingStatus(true);
    setStatusError(null);
    try {
      await saveForNode({
        projectId: projectId,
        stageId: stageId,
        nodeId: nodeId,
        nodeLabel: nodeLabel,
        ...patch,
      });
    } catch (error) {
      setStatusError(toErrorMessage(error));
    } finally {
      setIsSavingStatus(false);
    }
  }

  return (
    <div className="flex flex-1 flex-col gap-5 p-4">
      <CodeSetRow locked={locked} className="flex flex-col gap-1.5">
        <SectionHeader locked={locked}>Name</SectionHeader>
        <div className="flex items-center gap-2">
          <Input
            value={editName}
            onChange={(e) => setEditName(e.target.value)}
            disabled={locked}
            className="h-8"
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) onSaveName();
            }}
          />
          {nameChanged && canWrite && !locked && (
            <Button
              size="sm"
              variant="outline"
              className="h-8 shrink-0"
              disabled={!editName.trim() || isSavingName}
              onClick={onSaveName}
            >
              {isSavingName ? "…" : "Save"}
            </Button>
          )}
        </div>
      </CodeSetRow>

      <div className="flex flex-col gap-1.5">
        <SectionHeader>
          Server name (prefixes every tool as name__tool)
        </SectionHeader>
        <code className="text-sm text-foreground">
          {server?.name ?? "generated_on_save"}
        </code>
      </div>

      <div className="flex flex-col gap-1.5">
        <SectionHeader>Transport</SectionHeader>
        <code className="text-sm text-foreground">
          {transportLabel(server)}
        </code>
      </div>

      {server?.transport === "hosted" && (
        <RuntimeRow
          runtime={server.runtime}
          locked={locked}
          disabled={isSavingStatus || !canWrite}
          onChange={(runtime): Promise<void> =>
            saveServer({ runtime: runtime })
          }
        />
      )}

      {server?.sha256 && (
        <div className="flex flex-col gap-1.5">
          <SectionHeader>Checksum</SectionHeader>
          <code className="break-all text-sm text-foreground">
            {server.sha256}
          </code>
        </div>
      )}

      <div className="flex items-center justify-between rounded-md border border-border bg-muted/40 px-3 py-2">
        <div className="flex flex-col">
          <span className="text-sm font-medium text-foreground">Enabled</span>
          <span className="text-sm text-muted-foreground">
            {isEnabled
              ? "Server can register tools on agent runs."
              : "Server is disabled."}
          </span>
        </div>
        <Switch
          checked={isEnabled}
          onCheckedChange={(nextEnabled): Promise<void> =>
            saveServer({ disabled: !nextEnabled })
          }
          disabled={isSavingStatus || !canQuery || !server}
          aria-label="Toggle MCP server enabled state"
        />
      </div>

      <AgentWireRow nodeId={nodeId} server={server ?? null} />

      {statusError && (
        <p role="alert" className="text-sm text-destructive">
          {statusError}
        </p>
      )}
    </div>
  );
}

function AgentWireRow({
  nodeId,
  server,
}: {
  nodeId: string;
  server: Doc<"mcp"> | null;
}): React.JSX.Element {
  const { agentConfig, updateBranch } = useConnectedAgentConfig(nodeId);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const branch = readAgentBranch<Record<string, { enabled?: boolean }>>(
    agentConfig as FlatAgentConfig | undefined,
    "mcp",
  );
  const enabledOnAgent = !!server && branch[server._id]?.enabled === true;
  // The agent's deploy writes its `mcp` list, so a code-managed agent's switch never saves.
  const locked = isCodeManagedOwner(agentConfig?.managedBy);

  async function handleChange(nextEnabled: boolean): Promise<void> {
    if (!server) return;

    setIsSaving(true);
    setError(null);
    try {
      const next: Record<string, { enabled?: boolean }> = { ...branch };
      if (nextEnabled) {
        next[server._id] = enabledMcpEntry(server.headers);
      } else {
        delete next[server._id];
      }
      await updateBranch(
        ["mcp"],
        Object.keys(next).length > 0 ? next : undefined,
      );
    } catch (err) {
      setError(toErrorMessage(err));
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <>
      <div
        data-code-set={locked || undefined}
        className="flex items-center justify-between rounded-md border border-border bg-muted/40 px-3 py-2 data-code-set:bg-muted"
      >
        <div className="flex flex-col">
          <span className="flex items-center gap-1 text-sm font-medium text-foreground">
            Enabled on connected agent
            {locked && <CodeSetLock />}
          </span>
          <span className="text-sm text-muted-foreground">
            {agentConfig
              ? "Writes mcp into the wired agent's config."
              : "Wire this node to an agent first."}
          </span>
        </div>
        <Switch
          checked={enabledOnAgent}
          onCheckedChange={handleChange}
          disabled={isSaving || !agentConfig || !server || locked}
          aria-label="Toggle server on the connected agent"
        />
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </>
  );
}

/** Where a hosted server runs; "auto" picks Workers when its bundle can run there. */
function RuntimeRow({
  runtime,
  locked,
  disabled,
  onChange,
}: {
  runtime: McpRuntime | undefined;
  locked: boolean;
  disabled: boolean;
  onChange: (runtime: McpRuntime) => void;
}): React.JSX.Element {
  return (
    <CodeSetRow locked={locked} className="flex flex-col gap-1.5">
      <SectionHeader locked={locked}>Runtime</SectionHeader>
      <Select
        items={RUNTIME_OPTIONS}
        value={runtime ?? "auto"}
        onValueChange={(value): void => {
          if (value === "auto" || value === "lambda") onChange(value);
        }}
        disabled={disabled || locked}
      >
        <SelectTrigger size="sm" className="w-full" aria-label="Runtime">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {RUNTIME_OPTIONS.map((option): React.JSX.Element => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
    </CodeSetRow>
  );
}

function transportLabel(server: Doc<"mcp"> | null | undefined): string {
  if (!server) return "set in the Server tab";

  if (server.transport === "hosted") {
    return "hosted bundle";
  }
  if (server.transport === "machine") {
    return `on your computer (machine sandbox ${server.sandbox ?? ""})`;
  }

  return `external (${server.url ?? ""})`;
}
