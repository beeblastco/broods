"use client";

import { CopyButton } from "@/app/components/CopyButton";
import { DetailPanel } from "@/app/components/DetailSplit";
import {
  isRegisteredMachine,
  MACHINE_STATE_LABEL,
  machineSetupCommand,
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
  const commands = registered
    ? serviceCommands(machine)
    : terminalCommands(machine);

  return (
    <DetailPanel
      title={
        <span className="flex items-center gap-2">
          {machine.name}
          {machineStatusDot(state)}
        </span>
      }
      meta={
        <div className="mt-0.5 text-2xs text-muted-foreground">
          {formatProvider("machine")}
        </div>
      }
      onClose={onClose}
    >
      <div className="rounded-lg border border-border bg-card px-4">
        <DetailField label="Status" value={MACHINE_STATE_LABEL[state]} />
        <DetailField
          label="Runs as"
          value={
            registered
              ? "Background service, its own key"
              : "Terminal session, your login"
          }
        />
        <DetailField
          label="Stages"
          value={registered ? "Any stage whose agents list it" : "This stage"}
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

      <div className="mt-5">
        <h4 className="text-sm font-medium text-foreground">
          On that computer
        </h4>
        <p className="mt-1 text-xs text-muted-foreground">
          {registered
            ? "It connects by itself after a restart or a network drop."
            : "It stays connected while the command runs."}{" "}
          <a
            href={DOCS_URL}
            target="_blank"
            rel="noreferrer"
            className="cursor-pointer text-foreground underline underline-offset-2"
          >
            Machine guide
          </a>
        </p>
        <div className="mt-2 flex flex-col gap-2">
          {commands.map(({ command, purpose }): React.JSX.Element => (
            <div key={command}>
              <div className="text-2xs text-muted-foreground">{purpose}</div>
              <div className="mt-1 flex items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2">
                <code className="min-w-0 flex-1 font-mono text-xs break-all text-foreground">
                  {command}
                </code>
                <CopyButton value={command} label="command" />
              </div>
            </div>
          ))}
        </div>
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

function serviceCommands(machine: MachineConnection): MachineCommand[] {
  return [
    { command: "broods machine status", purpose: "Check the service" },
    {
      command: "broods machine start",
      purpose: "Start it after stop, or resume a pause",
    },
    {
      command: "broods machine agents add <agentId>",
      purpose: "Let an agent use it",
    },
    {
      command: machineSetupCommand(machine.name, machine, true),
      purpose: "Change what it serves",
    },
  ];
}

function terminalCommands(machine: MachineConnection): MachineCommand[] {
  return [
    {
      command: machineSetupCommand(machine.name, machine, false),
      purpose: "Connect it again",
    },
    {
      command: "broods machine setup <new-name>",
      purpose:
        "Keep a computer connected without a terminal, under a name of its own",
    },
  ];
}
