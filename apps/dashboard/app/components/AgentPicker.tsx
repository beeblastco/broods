"use client";

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/app/components/ui/select";
import type { AgentName } from "@/app/lib/queryTokens";
import { cn } from "@/app/lib/utils";

const ALL_AGENTS = "all";

/** One agent or all of them; `toneOf` adds the colour a chart drew that agent in, and
 * `onOpen` lets the owner load the agents only once the list is opened. */
export function AgentPicker({
  agents,
  agentId,
  toneOf,
  onOpen,
  onPick,
}: {
  agents: readonly AgentName[];
  agentId: string | null;
  toneOf?: (agentId: string) => string;
  onOpen?: () => void;
  onPick: (agentId: string | null) => void;
}): React.JSX.Element {
  const items = [
    { label: "All agents", value: ALL_AGENTS },
    ...agents.map((agent) => ({ label: agent.name, value: agent.id })),
  ];

  return (
    <Select
      items={items}
      value={agentId ?? ALL_AGENTS}
      onValueChange={(value) => onPick(value === ALL_AGENTS ? null : value)}
      onOpenChange={(open) => {
        if (open) onOpen?.();
      }}
    >
      <SelectTrigger size="sm" aria-label="Agent" className="cursor-pointer">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {toneOf && item.value !== ALL_AGENTS && (
              <span className={cn("size-2 rounded-sm", toneOf(item.value))} />
            )}
            {item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
