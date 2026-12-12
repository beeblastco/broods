"use client";

import { useCanvasFrames } from "@/app/components/canvas/CanvasFramesContext";
import { BaseNode, type BaseNodeData } from "@/app/components/node/BaseNode";
import { ResourceChip } from "@/app/components/node/ResourceChip";
import { useNow } from "@/app/hooks/useNow";
import type { StageMcpServer } from "@/app/lib/canvasFrameNodes";
import { machineStateByName } from "@/app/lib/machineConnection";
import { mcpMemberStatus, type MemberStatus } from "@/app/lib/memberStatus";
import type { NodeProps } from "@xyflow/react";
import { Plug } from "lucide-react";

const TRANSPORT_SUBTITLE: Record<StageMcpServer["transport"], string> = {
  hosted: "hosted",
  http: "external",
  machine: "your computer",
};

type McpViewProps = {
  data: BaseNodeData;
  framed: boolean;
  id: string;
  server: StageMcpServer | undefined;
};

/** A machine server's card keeps unconnectable side handles for its runs-on edge. */
export function McpNode({ id, data, parentId }: NodeProps): React.JSX.Element {
  const server = useCanvasFrames().mcpServers.get(id);
  const view = {
    data: data as BaseNodeData,
    framed: parentId !== undefined,
    id: id,
    server: server,
  };

  return server?.sandbox ? (
    <MachineMcpNode {...view} sandbox={server.sandbox} />
  ) : (
    <McpView {...view} status={mcpMemberStatus(server, undefined)} />
  );
}

// Its own component, so only servers on a computer run the clock.
function MachineMcpNode({
  sandbox,
  ...view
}: McpViewProps & { sandbox: string }): React.JSX.Element {
  const { machineConnections } = useCanvasFrames();
  const now = useNow();
  const machine = machineStateByName(machineConnections, sandbox, now);

  return <McpView {...view} status={mcpMemberStatus(view.server, machine)} />;
}

function McpView({
  data,
  framed,
  id,
  server,
  status,
}: McpViewProps & { status: MemberStatus }): React.JSX.Element {
  const { expandedMemberId } = useCanvasFrames();

  if (framed) {
    const expanded = expandedMemberId === id;
    // An offline label already names the computer.
    const where =
      server?.sandbox && !expanded && status.level !== "warn"
        ? ` · ${server.sandbox}`
        : "";

    return (
      <ResourceChip
        details={transportSubtitle(server)}
        expanded={expanded}
        icon={<Plug className="size-3.5" />}
        label={data.label}
        managedBy={data.managedBy}
        mountable={false}
        nodeId={id}
        nodeType="mcp"
        status={{ color: status.color, text: `${status.label}${where}` }}
      />
    );
  }

  return (
    <BaseNode
      id={id}
      nodeType="mcp"
      data={data}
      icon={<Plug className="size-3.5" />}
      subtitle={transportSubtitle(server)}
      liveStatus={status}
      showSideHandles={server?.transport === "machine"}
    />
  );
}

function transportSubtitle(
  server: StageMcpServer | undefined,
): string | undefined {
  if (server === undefined) return undefined;

  return server.sandbox || TRANSPORT_SUBTITLE[server.transport];
}
