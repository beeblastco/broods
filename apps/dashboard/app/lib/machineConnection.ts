import type { StatusTone } from "@/app/components/StatusDot";
import type { api } from "@broods/convex/_generated/api";
import type { FunctionReturnType } from "convex/server";

// Core stamps `lastSeenAt` every minute: two missed heartbeats plus slack means offline.
const HEARTBEAT_GRACE_MS = 150_000;

export const MACHINE_LABEL = "broods machine";

export const MACHINE_STATE_LABEL: Record<MachineState, string> = {
  connected: "Connected",
  never: "Not connected yet",
  offline: "Offline",
};

export const MACHINE_TONE: Record<MachineState, StatusTone> = {
  connected: "ok",
  never: "ended",
  offline: "warn",
};

export type MachineConnection = FunctionReturnType<
  typeof api.sandbox.machines.listForActiveOrg
>[number];

export type MachineState = "connected" | "never" | "offline";

/** Registered with `broods machine setup`: its key, not a login, connects it. */
export function isRegisteredMachine(
  connection: MachineConnection | null | undefined,
): boolean {
  return connection?.allowedAgents !== undefined;
}

/** `broods machine [setup] <name>` with the flags the computer last connected with. */
export function machineSetupCommand(
  name: string,
  connection: MachineConnection | null | undefined,
  setup: boolean,
): string {
  const flags = [
    ...(connection?.computer ? ["--computer"] : []),
    ...(connection?.mcp.length ? ["--mcp <file>"] : []),
  ];

  return ["broods machine", ...(setup ? ["setup"] : []), name, ...flags].join(
    " ",
  );
}

/** A registered computer's service comes back with `start`; any other runs in a terminal. */
export function machineStartCommand(
  name: string,
  connection: MachineConnection | null | undefined,
): string {
  return isRegisteredMachine(connection)
    ? "broods machine start"
    : machineSetupCommand(name, connection, false);
}

export function machineState(
  connection: MachineConnection | null | undefined,
  now: number,
): MachineState {
  if (!connection) return "never";

  return connection.disconnectedAt === undefined &&
    now - connection.lastSeenAt < HEARTBEAT_GRACE_MS
    ? "connected"
    : "offline";
}

export function machineStateByName(
  connections: readonly MachineConnection[] | undefined,
  name: string,
  now: number,
): MachineState | undefined {
  if (connections === undefined) return undefined;

  return machineState(
    connections.find((connection) => connection.name === name),
    now,
  );
}
