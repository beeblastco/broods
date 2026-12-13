"use client";

import {
  useAgentRuns,
  useCanvasFrames,
} from "@/app/components/canvas/CanvasFramesContext";
import { BaseNode, type BaseNodeData } from "@/app/components/node/BaseNode";
import { useGatewayHealth } from "@/app/hooks/useGatewayHealth";
import { agentReadiness } from "@/app/lib/memberStatus";
import type { Id } from "@broods/convex/_generated/dataModel";
import {
  agentProviderLabel,
  type AgentVoice,
} from "@broods/convex/model/modelProviders";
import type { NodeProps } from "@xyflow/react";
import { Mic } from "lucide-react";
import { useMemo } from "react";

export function AgentNode({ id, data }: NodeProps): React.JSX.Element {
  const nodeData = data as BaseNodeData;
  const agentConfigId = nodeData.agentConfigId as
    | Id<"agentConfigs">
    | undefined;
  const gatewayUp = useGatewayHealth(agentConfigId !== undefined);
  // Badges come from the canvas's one query; only the side panel reads the full config.
  const { agentBadges } = useCanvasFrames();
  const agentRuns = useAgentRuns();
  const readiness = agentReadiness({
    agentBadges: agentBadges,
    agentConfigId: agentConfigId,
    gatewayUp: gatewayUp,
  });
  const badge = agentConfigId ? agentBadges?.[agentConfigId] : undefined;
  const structuredOutput = badge?.structuredOutput === true;
  const voice = (badge?.voice ?? null) as AgentVoice | null;
  const voiceLabel = voice
    ? voice.native
      ? "native"
      : agentProviderLabel(voice.provider)
    : null;
  const featureRows = useMemo(
    () => [
      ...(voiceLabel
        ? [
            {
              key: "voice",
              icon: <Mic className="inline size-3 align-[-2px]" />,
              label: voiceLabel,
            },
          ]
        : []),
      ...(structuredOutput
        ? [{ key: "structured-output", label: "structured output" }]
        : []),
    ],
    [structuredOutput, voiceLabel],
  );
  const ownRuns = agentConfigId
    ? agentRuns?.byAgent.get(agentConfigId)
    : undefined;
  const since = agentRuns?.since;
  const runs = useMemo(
    () =>
      ownRuns && since !== undefined ? { ...ownRuns, since: since } : undefined,
    [ownRuns, since],
  );
  const withAccess: BaseNodeData = {
    ...nodeData,
    config: { ...nodeData.config, publicAccess: badge?.publicAccess === true },
  };

  return (
    <BaseNode
      id={id}
      nodeType="agent"
      data={withAccess}
      icon={null}
      agentReadiness={readiness}
      subtitle={badge?.modelId ?? undefined}
      featureRows={featureRows}
      runs={runs}
      showSideHandles={true}
    />
  );
}
