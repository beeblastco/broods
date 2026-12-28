import { STATUS_TONE_BG } from "@/app/components/StatusDot";
import type { WorkspaceSandboxState } from "@/app/lib/canvasRuntimeRefs";
import { formatAge } from "@/app/lib/formatTime";
import {
  MACHINE_STATE_LABEL,
  MACHINE_TONE,
  type MachineState,
} from "@/app/lib/machineConnection";
import type { AgentCanvasBadge } from "@broods/convex/model/agentConfigCodec";
import type { Doc, Id } from "@broods/convex/_generated/dataModel";
import { sandboxIdleMs } from "@broods/convex/model/sandboxIdle";
import { configObject, parseOr } from "@broods/convex/model/storedJson";

// A card's status and its failed counts share one line: "Config missing" beside "3 of 41" fits.
const STATUS_LINE_MAX_CHARS = 21;

const IDLE_COLOR = "bg-muted-foreground";

// A machine being suspended still runs until its provider answers.
export const LIVE_SANDBOX_STATUSES: ReadonlySet<SandboxMachine["status"]> =
  new Set(["running", "suspending"]);

const WEEK_MS = 7 * 24 * 60 * 60_000;

const LEVEL_RANK: Record<MemberLevel, number> = {
  idle: 0,
  ok: 1,
  warn: 2,
  error: 3,
};

const MACHINE_LEVEL: Record<MachineState, MemberLevel> = {
  connected: "ok",
  never: "idle",
  offline: "warn",
};

const NOT_CONNECTED: StatusLabel = {
  color: IDLE_COLOR,
  label: "Not connected",
};

/** Set on the card of a workspace whose stored `disk` storage no longer exists. */
const STORAGE_REMOVED: MemberStatus = {
  color: "bg-warning",
  label: "Storage removed",
  level: "warn",
};

/** "Healthy" means ready to run; every other answer names what stops the agent. */
export const AGENT_READINESS_STATUS: Record<AgentReadiness, StatusLabel> = {
  configMissing: { color: "bg-warning", label: "Config missing" },
  gatewayUnreachable: { color: "bg-warning", label: "Gateway unreachable" },
  modelKeyMissing: { color: "bg-warning", label: "No model key" },
  ready: { color: "bg-success", label: "Healthy" },
};

export const WORKSPACE_STATE_LABEL: Record<
  WorkspaceSandboxState["kind"],
  string
> = {
  inherited: "inherited",
  override: "mounted",
  readonly: "read-only",
};

export type AgentReadiness =
  | "configMissing"
  | "gatewayUnreachable"
  | "modelKeyMissing"
  | "ready";

export type MemberLevel = "error" | "idle" | "ok" | "warn";

/** `summary` is the word a collapsed frame counts, when the label is too long for it. */
export type MemberStatus = {
  color: string;
  label: string;
  level: MemberLevel;
  summary?: string;
};

export type SandboxMachine = Pick<
  Doc<"sandboxInstances">,
  "idleTimeoutSeconds" | "lastUsedAt" | "status"
>;

export type StatusLabel = Pick<MemberStatus, "color" | "label">;

/** Undefined while the badges or the first gateway check are still on their way. */
export function agentReadiness({
  agentBadges,
  agentConfigId,
  gatewayUp,
}: {
  agentBadges:
    | Readonly<Record<Id<"agentConfigs">, AgentCanvasBadge>>
    | undefined;
  agentConfigId: Id<"agentConfigs"> | undefined;
  gatewayUp: boolean | undefined;
}): AgentReadiness | undefined {
  if (agentConfigId === undefined) return "configMissing";
  if (agentBadges === undefined) return undefined;
  const badge = agentBadges[agentConfigId];
  if (badge === undefined) return "configMissing";
  if (badge.modelKeyMissing) return "modelKeyMissing";
  if (gatewayUp === undefined) return undefined;

  return gatewayUp ? "ready" : "gatewayUnreachable";
}

export function enabledMemberStatus(enabled: boolean): MemberStatus {
  return enabled
    ? { color: "bg-success", label: "Enabled", level: "ok" }
    : { color: IDLE_COLOR, label: "Disabled", level: "idle" };
}

/** A card's failed-runs line: the total goes when it would cut the status beside it. */
export function failedRunsLabel(
  failed: number,
  total: number,
  statusChars: number,
): string {
  const counts = `${failed} of ${total}`;
  const fits = statusChars + counts.length <= STATUS_LINE_MAX_CHARS;

  return `${fits ? counts : failed} failed`;
}

/** An agent card's second line; `at` is null when nothing finished in the last 24 hours. */
export function lastRunLabel(at: number | null, now: number): string {
  return at === null ? "No runs in 24h" : sinceLabel("Last run", at, now);
}

/** A sandbox card's footer: when one of its machines last ran a command. */
export function lastUsedLabel(at: number, now: number): string {
  return sinceLabel("used", at, now);
}

/** Disabled wins; a server on a computer not connected says so in amber, as its card does. */
export function mcpMemberStatus(
  server: { disabled?: boolean; sandbox?: string | null } | null | undefined,
  machine: MachineState | undefined,
): MemberStatus {
  const enabled = !!server && server.disabled !== true;
  if (enabled && server?.sandbox && machine && machine !== "connected") {
    return {
      color: "bg-warning",
      label: `Enabled · ${server.sandbox} ${MACHINE_STATE_LABEL[machine].toLowerCase()}`,
      level: "warn",
      summary:
        machine === "never" ? "computer not connected" : "computer offline",
    };
  }

  return enabledMemberStatus(enabled);
}

/** The dot and word on a canvas card and its side panel header; null when there is none. */
export function nodeStatus({
  agentReadiness,
  connectedToAgent,
  live,
  nodeType,
}: {
  agentReadiness?: AgentReadiness;
  connectedToAgent: boolean;
  live?: StatusLabel;
  nodeType: string;
}): StatusLabel | null {
  if (nodeType === "agent") {
    return agentReadiness ? AGENT_READINESS_STATUS[agentReadiness] : null;
  }
  if (live === STORAGE_REMOVED) return live;
  if (!connectedToAgent) return NOT_CONNECTED;

  return live ?? null;
}

/** A cloud sandbox's live state, from its machines on this stage; null when none runs or failed. */
export function sandboxLiveStatus(
  instances: readonly SandboxMachine[],
  now: number,
): MemberStatus | null {
  if (instances.length === 0) {
    return { color: IDLE_COLOR, label: "Not started", level: "idle" };
  }
  // The provider suspends a machine past its idle timeout; its row says running until refreshed.
  const running = instances.filter(
    (instance) =>
      LIVE_SANDBOX_STATUSES.has(instance.status) &&
      now <= instance.lastUsedAt + sandboxIdleMs(instance),
  ).length;
  if (running > 0) {
    return { color: "bg-success", label: `${running} running`, level: "ok" };
  }
  const failed = instances.filter(
    (instance) => instance.status === "error",
  ).length;

  return failed > 0
    ? { color: "bg-destructive", label: `${failed} failed`, level: "error" }
    : null;
}

/** A computer's live state; a cloud sandbox reads `sandboxLiveStatus`. */
export function sandboxMemberStatus(
  machine: MachineState | undefined,
): MemberStatus | null {
  if (!machine) return null;

  return {
    color: STATUS_TONE_BG[MACHINE_TONE[machine]],
    label: MACHINE_STATE_LABEL[machine],
    level: MACHINE_LEVEL[machine],
  };
}

/** Null when no member has a state worth a light. */
export function summarizeMembers(
  statuses: readonly (MemberStatus | null)[],
): { color: string; text: string } | null {
  const known = statuses.filter(
    (status): status is MemberStatus => status !== null,
  );
  if (known.length === 0) return null;
  const top = known.reduce((best, status) =>
    LEVEL_RANK[status.level] > LEVEL_RANK[best.level] ? status : best,
  );
  const counts = new Map<string, number>();
  for (const status of known) {
    const word = (status.summary ?? status.label).toLowerCase();
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }

  return {
    color: top.color,
    text: [...counts].map(([word, count]) => `${count} ${word}`).join(" · "),
  };
}

/** Null for a workspace no sandbox mounts, unless its storage is gone. */
export function workspaceMemberStatus(
  state: WorkspaceSandboxState | undefined,
  config?: Record<string, unknown>,
): MemberStatus | null {
  if (parseOr(configObject, config?.storage, {}).provider === "disk")
    return STORAGE_REMOVED;
  if (!state) return null;
  if (state.kind === "override") {
    return {
      color: "bg-canvas-mount",
      label: WORKSPACE_STATE_LABEL.override,
      level: "ok",
    };
  }

  return {
    color: IDLE_COLOR,
    label: WORKSPACE_STATE_LABEL[state.kind],
    level: "idle",
  };
}

function sinceLabel(what: string, at: number, now: number): string {
  const age = formatAge(at, now);
  if (age === "now") return `${what} just now`;

  // `formatAge` names the day past a week, which takes no "ago".
  return now - at < WEEK_MS ? `${what} ${age} ago` : `${what} ${age}`;
}
