"use client";

import { CopyButton } from "@/app/components/CopyButton";
import { DetailPanel } from "@/app/components/DetailSplit";
import { ExternalLink } from "@/app/components/ExternalLink";
import {
  isRegisteredMachine,
  MACHINE_STATE_LABEL,
  machineFlags,
  machineStartCommand,
  machineState,
  type MachineConnection,
} from "@/app/lib/machineConnection";
import type { Doc } from "@broods/convex/_generated/dataModel";
import {
  DetailField,
  formatProvider,
  machineStatusDot,
  relativeTime,
  SpecsValue,
} from "./sandboxFormat";

const DOCS_URL = "https://docs.broods.app/guides/sandboxes/machine";

type Agent = Pick<Doc<"agents">, "_id" | "name">;

interface MachineCommand {
  command: string;
  purpose: string;
}

interface MachineMode {
  runsAs: string;
  commands: MachineCommand[];
}

export function MachinePanel({
  machine,
  agents,
  now,
  onClose,
}: {
  machine: MachineConnection;
  /** Resolves the agent ids a registered computer serves to names. */
  agents: Agent[];
  /** The table's clock, so the row and this panel tick off one timer. */
  now: number;
  onClose: () => void;
}): React.JSX.Element {
  const state = machineState(machine, now);
  const registered = isRegisteredMachine(machine);
  const serves = [
    "bash",
    ...(machine.computer ? ["computer use"] : []),
    ...machine.mcp.map((server): string => `mcp: ${server}`),
  ];
  const host = [machine.hostname, machine.platform].filter(Boolean).join(" · ");
  const mode = registered ? serviceMode(machine) : terminalMode(machine);

  return (
    <DetailPanel
      title={
        <span className="flex items-center gap-2">
          {machine.name}
          {machineStatusDot(state)}
        </span>
      }
      meta={
        <div className="mt-0.5 text-xs text-muted-foreground">
          {formatProvider("machine")}
        </div>
      }
      onClose={onClose}
    >
      <div className="rounded-lg border border-border bg-card px-4">
        <DetailField label="Status" value={MACHINE_STATE_LABEL[state]} />
        <DetailField label="Runs as" value={mode.runsAs} />
        <DetailField
          label="Stages"
          value={
            machine.stageId === undefined
              ? "Any stage whose agents list it"
              : "This stage"
          }
        />
        {registered && (
          <DetailField
            label="Agents"
            value={allowedAgentNames(machine.allowedAgents ?? [], agents)}
          />
        )}
        <DetailField
          label="Host"
          value={<span className="break-all">{host || "—"}</span>}
        />
        <DetailField
          label="Size"
          value={
            <SpecsValue specs={machine.specs} verified provider="machine" />
          }
        />
        <DetailField label="Serves" value={serves.join(", ")} />
        <DetailField
          label="Connected"
          value={relativeTime(machine.connectedAt, now)}
        />
        <DetailField
          label="Last seen"
          value={relativeTime(machine.lastSeenAt, now)}
        />
        {machine.disconnectedAt !== undefined && (
          <DetailField
            label="Disconnected"
            value={relativeTime(machine.disconnectedAt, now)}
          />
        )}
      </div>

      <div className="mt-5 flex items-baseline justify-between gap-4">
        <h4 className="text-sm font-medium text-foreground">
          On that computer
        </h4>
        <ExternalLink href={DOCS_URL}>Machine guide</ExternalLink>
      </div>
      <div className="mt-2 rounded-lg border border-border bg-card px-4">
        {mode.commands.map(({ command, purpose }): React.JSX.Element => (
          <DetailField
            key={command}
            label={purpose}
            value={
              <span className="flex items-center justify-end gap-2">
                <code className="font-mono break-words">{command}</code>
                <CopyButton value={command} label="command" />
              </span>
            }
          />
        ))}
      </div>
    </DetailPanel>
  );
}

function allowedAgentNames(ids: string[], agents: Agent[]): string {
  if (ids.length === 0) return "None yet";
  const names = new Map<string, string>(
    agents.map((agent) => [agent._id, agent.name]),
  );

  return ids.map((id): string => names.get(id) ?? id).join(", ");
}

function serviceMode(machine: MachineConnection): MachineMode {
  return {
    runsAs: "Background service, own key",
    commands: [
      { command: "broods machine status", purpose: "Check" },
      {
        command: machineStartCommand(machine.name, machine),
        purpose: "Start or resume",
      },
      {
        command: "broods machine agents add <agentId>",
        purpose: "Allow an agent",
      },
      {
        command: [
          "broods machine setup",
          machine.name,
          ...machineFlags(machine),
        ].join(" "),
        purpose: "Change, resets options left out",
      },
    ],
  };
}

function terminalMode(machine: MachineConnection): MachineMode {
  return {
    runsAs: "Terminal session, your login",
    commands: [
      {
        command: machineStartCommand(machine.name, machine),
        purpose: "Connect",
      },
      {
        command: "broods machine setup <new-name>",
        purpose: "Run without a terminal, new name",
      },
    ],
  };
}
