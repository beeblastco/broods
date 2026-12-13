"use client";

import { BranchEditor } from "@/app/components/side-panel/BranchEditor";
import {
  toNestedAgentConfig,
  type FlatAgentConfig,
} from "@/app/lib/agentConfigCodec";
import type { Id } from "@broods/convex/_generated/dataModel";
import { useMemo } from "react";

/** Branches the Config tab edits; saving replaces exactly these and keeps the rest. */
export const CONFIG_TAB_BRANCHES = [
  "agent",
  "model",
  "transcription",
  "provider",
  "session",
] as const;

/** `locked`: a code-managed agent, whose next deploy would overwrite these edits. */
export function ConfigTab({
  agentConfig,
  locked,
  onSave,
}: {
  agentConfig:
    | (FlatAgentConfig & { _id?: Id<"agentConfigs"> })
    | null
    | undefined;
  locked: boolean;
  onSave: (value: unknown) => Promise<void>;
}): React.JSX.Element {
  const configValue = useMemo(() => {
    if (!agentConfig) return {};
    const n = toNestedAgentConfig(agentConfig) as Record<string, unknown>;

    return Object.fromEntries(
      CONFIG_TAB_BRANCHES.filter((branch) => n[branch] !== undefined).map(
        (branch) => [branch, n[branch]],
      ),
    );
  }, [agentConfig]);

  if (!agentConfig) {
    return (
      <div className="flex flex-1 items-center justify-center p-4">
        <p className="text-center text-xs text-muted-foreground">
          {agentConfig === null
            ? "This agent's configuration is gone."
            : "Loading agent configuration…"}
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-1 flex-col gap-5 fade-block overflow-y-auto p-4">
      <BranchEditor
        title="Config"
        value={configValue}
        locked={locked}
        onSave={onSave}
      />
    </div>
  );
}
