"use client";

import {
  useCanvasFrames,
  useSandboxInstances,
} from "@/app/components/canvas/CanvasFramesContext";
import { useInfraAnalysis } from "@/app/components/canvas/InfraAnalysisContext";
import {
  BaseNode,
  isNetworkOn,
  type BaseNodeData,
} from "@/app/components/node/BaseNode";
import { ResourceChip } from "@/app/components/node/ResourceChip";
import { useNow } from "@/app/hooks/useNow";
import { MACHINE_LABEL, machineStateByName } from "@/app/lib/machineConnection";
import { SANDBOX_PROVIDER_OPTIONS } from "@/app/lib/sandboxProviderOptions";
import { formatDateTime } from "@/app/lib/formatTime";
import {
  lastUsedLabel,
  LIVE_SANDBOX_STATUSES,
  sandboxLiveStatus,
  sandboxMemberStatus,
  type MemberStatus,
} from "@/app/lib/memberStatus";
import type { NodeProps } from "@xyflow/react";
import { Box, Monitor } from "lucide-react";
import { useMemo } from "react";

const WORKSPACE_ONLY_NOTE = "workspace only";

export function SandboxNode({
  id,
  data,
  parentId,
}: NodeProps): React.JSX.Element {
  const nodeData = data as BaseNodeData;
  const { sandboxOrderNumbers, workspaceOnlySandboxIds } = useCanvasFrames();
  const instancesBySandbox = useSandboxInstances();
  const instances = instancesBySandbox?.get(nodeData.resourceId ?? "") ?? [];
  // A card whose machine row says running re-reads the clock, to see it pass its idle timeout.
  const now = useNow(
    instances.some((instance) => LIVE_SANDBOX_STATUSES.has(instance.status))
      ? undefined
      : null,
  );
  const featureRows = useMemo(() => {
    if (nodeData.config?.persistent !== true) {
      return undefined;
    }

    return [{ key: "persistent", label: "persistent" }];
  }, [nodeData.config?.persistent]);

  if (nodeData.config?.provider === "machine") {
    return (
      <MachineSandboxNode
        id={id}
        data={nodeData}
        framed={parentId !== undefined}
      />
    );
  }
  const liveStatus = instancesBySandbox
    ? sandboxLiveStatus(instances, now)
    : undefined;
  if (parentId !== undefined) {
    return (
      <SandboxChip
        id={id}
        data={nodeData}
        icon={<Box className="size-3.5" />}
        // A chip has no empty line to fill: it speaks only once a machine exists.
        status={(instances.length > 0 && liveStatus) || undefined}
      />
    );
  }
  const lastUsedAt = Math.max(
    0,
    ...instances.map((instance) => instance.lastUsedAt),
  );

  return (
    <BaseNode
      id={id}
      nodeType="sandbox"
      data={nodeData}
      icon={<Box className="size-3.5" />}
      subtitle={providerLabel(nodeData)}
      featureRows={featureRows}
      liveStatus={liveStatus ?? undefined}
      statusEnd={lastUsedAt > 0 ? <LastUsed at={lastUsedAt} /> : undefined}
      note={orderSubtitle(
        null,
        sandboxOrderNumbers.get(id),
        workspaceOnlySandboxIds.has(id),
      )}
      showSideHandles={true}
    />
  );
}

// Its own component, so only machine nodes run the clock.
function MachineSandboxNode({
  id,
  data,
  framed,
}: {
  id: string;
  data: BaseNodeData;
  framed: boolean;
}): React.JSX.Element {
  const { machineConnections, sandboxOrderNumbers, workspaceOnlySandboxIds } =
    useCanvasFrames();
  const now = useNow();
  const state = machineStateByName(machineConnections, data.label, now);
  const status = sandboxMemberStatus(state);

  if (framed) {
    return (
      <SandboxChip
        id={id}
        data={data}
        icon={<Monitor className="size-3.5" />}
        status={status ?? undefined}
      />
    );
  }

  return (
    <BaseNode
      id={id}
      nodeType="sandbox"
      data={data}
      icon={<Monitor className="size-3.5" />}
      subtitle={orderSubtitle(
        MACHINE_LABEL,
        sandboxOrderNumbers.get(id),
        workspaceOnlySandboxIds.has(id),
      )}
      liveStatus={status ?? undefined}
      showSideHandles={true}
    />
  );
}

// Its own component, so a card with no running machine redraws only this line on a tick.
function LastUsed({ at }: { at: number }): React.JSX.Element {
  return (
    <span
      title={`Last used ${formatDateTime(at)}`}
      className="shrink-0 cursor-help text-xs leading-4 text-muted-foreground tabular-nums group-data-far/canvas:hidden"
    >
      {lastUsedLabel(at, useNow())}
    </span>
  );
}

function chipDetails(
  subtitle: string | undefined,
  persistent: boolean,
): string | undefined {
  const parts = [subtitle, persistent ? "persistent" : null].filter(
    (part): part is string => typeof part === "string",
  );

  return parts.length > 0 ? parts.join(" · ") : undefined;
}

function chipNote(
  orderNumber: number | undefined,
  sharedCount: number,
  workspaceOnly: boolean,
): string | undefined {
  if (orderNumber === 1) return "default";
  if (orderNumber !== undefined) return undefined;
  if (sharedCount > 1) return `shared ×${sharedCount}`;

  return workspaceOnly ? WORKSPACE_ONLY_NOTE : undefined;
}

function providerLabel(data: BaseNodeData): string | undefined {
  const provider = data.config?.provider;

  return (
    SANDBOX_PROVIDER_OPTIONS.find((option) => option.value === provider)
      ?.label ?? (typeof provider === "string" ? provider : undefined)
  );
}

function orderSubtitle(
  where: string | null,
  orderNumber: number | undefined,
  workspaceOnly: boolean,
): string | undefined {
  const parts = [
    where,
    orderNumber === 1 ? "default" : null,
    orderNumber === undefined && workspaceOnly ? WORKSPACE_ONLY_NOTE : null,
  ].filter((part): part is string => typeof part === "string");

  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/**
 * The frame stacks members in their agents' order, so only the top chip says "default". A
 * shared sandbox its agents order differently has no one place: it says how many share it.
 */
function SandboxChip({
  id,
  data,
  icon,
  status,
}: {
  id: string;
  data: BaseNodeData;
  icon: React.ReactNode;
  status?: MemberStatus;
}): React.JSX.Element {
  const { expandedMemberId, sandboxOrderNumbers, workspaceOnlySandboxIds } =
    useCanvasFrames();
  const orderNumber = sandboxOrderNumbers.get(id);
  const sharedCount = useInfraAnalysis().agentRefCounts[id] ?? 0;
  const workspaceOnly = workspaceOnlySandboxIds.has(id);
  const expanded = expandedMemberId === id;
  const note = expanded
    ? undefined
    : chipNote(orderNumber, sharedCount, workspaceOnly);
  const text = [status?.label, note].filter(Boolean).join(" · ");

  return (
    <ResourceChip
      details={chipDetails(
        orderSubtitle(null, orderNumber, workspaceOnly),
        data.config?.persistent === true,
      )}
      expanded={expanded}
      icon={icon}
      label={data.label}
      mountable={true}
      networkOn={
        data.config?.provider === "machine"
          ? undefined
          : isNetworkOn("sandbox", data)
      }
      nodeId={id}
      nodeType="sandbox"
      managedBy={data.managedBy}
      status={text ? { color: status?.color, text: text } : undefined}
    />
  );
}
