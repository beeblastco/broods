import { describe, expect, test } from "bun:test";
import type { Id } from "@broods/convex/_generated/dataModel";
import type { AgentCanvasBadge } from "@broods/convex/model/agentConfigCodec";
import { formatAge } from "../app/lib/formatTime";
import {
  AGENT_READINESS_STATUS,
  agentReadiness,
  enabledMemberStatus,
  failedRunsLabel,
  lastRunLabel,
  lastUsedLabel,
  mcpMemberStatus,
  nodeStatus,
  type SandboxMachine,
  sandboxLiveStatus,
  sandboxMemberStatus,
  summarizeMembers,
  workspaceMemberStatus,
} from "../app/lib/memberStatus";

const CONFIG_ID = "config1" as Id<"agentConfigs">;
const BADGE: AgentCanvasBadge = {
  modelKeyMissing: null,
  publicAccess: false,
  skills: [],
  structuredOutput: false,
  voice: null,
};
const MISSING_KEY: AgentCanvasBadge["modelKeyMissing"] = {
  names: ["ANTHROPIC_API_KEY"],
  scope: "stage",
};

describe("agentReadiness", () => {
  test("Healthy only with config, model key and a gateway that answers", () => {
    const readiness = agentReadiness({
      agentBadges: { [CONFIG_ID]: BADGE },
      agentConfigId: CONFIG_ID,
      gatewayUp: true,
    });

    expect(readiness).toBe("ready");
    expect(AGENT_READINESS_STATUS.ready).toEqual({
      color: "bg-success",
      label: "Healthy",
    });
  });

  test("each missing piece is amber and named", () => {
    const missingKey = {
      [CONFIG_ID]: { ...BADGE, modelKeyMissing: MISSING_KEY },
    };

    expect(
      agentReadiness({
        agentBadges: missingKey,
        agentConfigId: CONFIG_ID,
        gatewayUp: true,
      }),
    ).toBe("modelKeyMissing");
    expect(
      agentReadiness({
        agentBadges: {},
        agentConfigId: CONFIG_ID,
        gatewayUp: true,
      }),
    ).toBe("configMissing");
    expect(
      agentReadiness({
        agentBadges: { [CONFIG_ID]: BADGE },
        agentConfigId: CONFIG_ID,
        gatewayUp: false,
      }),
    ).toBe("gatewayUnreachable");
    expect(
      [
        AGENT_READINESS_STATUS.configMissing,
        AGENT_READINESS_STATUS.gatewayUnreachable,
        AGENT_READINESS_STATUS.modelKeyMissing,
      ].map(({ color, label }) => `${color} ${label}`),
    ).toEqual([
      "bg-warning Config missing",
      "bg-warning Gateway unreachable",
      "bg-warning No model key",
    ]);
  });

  test("a missing key shows before the gateway answers; ready waits for it", () => {
    const missingKey = {
      [CONFIG_ID]: { ...BADGE, modelKeyMissing: MISSING_KEY },
    };

    expect(
      agentReadiness({
        agentBadges: missingKey,
        agentConfigId: CONFIG_ID,
        gatewayUp: undefined,
      }),
    ).toBe("modelKeyMissing");
    expect(
      agentReadiness({
        agentBadges: { [CONFIG_ID]: BADGE },
        agentConfigId: CONFIG_ID,
        gatewayUp: undefined,
      }),
    ).toBeUndefined();
    expect(
      agentReadiness({
        agentBadges: undefined,
        agentConfigId: CONFIG_ID,
        gatewayUp: true,
      }),
    ).toBeUndefined();
  });
});

describe("sandboxLiveStatus", () => {
  const now = Date.UTC(2026, 11, 27, 12);
  const machines = (
    ...statuses: SandboxMachine["status"][]
  ): SandboxMachine[] =>
    statuses.map((status) => ({ lastUsedAt: now - 60_000, status: status }));

  test("running machines speak first, then failed ones", () => {
    expect(
      sandboxLiveStatus(
        machines("suspended", "running", "error", "running"),
        now,
      ),
    ).toEqual({ color: "bg-success", label: "2 running", level: "ok" });
    expect(sandboxLiveStatus(machines("suspended", "error"), now)).toEqual({
      color: "bg-destructive",
      label: "1 failed",
      level: "error",
    });
    expect(
      sandboxLiveStatus(machines("suspending", "suspended"), now),
    ).toMatchObject({ label: "1 running" });
  });

  test("suspended machines and ones being removed say nothing", () => {
    expect(sandboxLiveStatus(machines("suspended", "suspended"), now)).toBe(
      null,
    );
    expect(sandboxLiveStatus(machines("terminating"), now)).toBe(null);
  });

  test("a machine past its idle timeout no longer counts as running, whatever its row says", () => {
    const minute = 60_000;
    const idle = { lastUsedAt: now - 16 * minute, status: "running" as const };

    expect(sandboxLiveStatus([idle], now)).toBe(null);
    expect(
      sandboxLiveStatus([{ ...idle, idleTimeoutSeconds: 3600 }], now),
    ).toMatchObject({ label: "1 running" });
    expect(
      sandboxLiveStatus(
        [{ ...idle, idleTimeoutSeconds: 300, lastUsedAt: now - 6 * minute }],
        now,
      ),
    ).toBe(null);
  });

  test("a sandbox with no machine has not started", () => {
    expect(sandboxLiveStatus([], now)).toMatchObject({
      label: "Not started",
      level: "idle",
    });
  });

  test("the last-used line reads as the last-run line does", () => {
    const now = Date.UTC(2026, 11, 27, 12);

    expect(lastUsedLabel(now - 2 * 60_000, now)).toBe("used 2m ago");
    expect(lastUsedLabel(now - 20_000, now)).toBe("used just now");
    const lastWeek = now - 240 * 60 * 60_000;

    expect(lastUsedLabel(lastWeek, now)).toBe(
      `used ${formatAge(lastWeek, now)}`,
    );
  });
});

describe("mcpMemberStatus", () => {
  test("an enabled server on an offline computer names it in amber", () => {
    const server = { disabled: false, sandbox: "laptop" };

    expect(mcpMemberStatus(server, "offline")).toEqual({
      color: "bg-warning",
      label: "Enabled · laptop offline",
      level: "warn",
      summary: "computer offline",
    });
    expect(mcpMemberStatus(server, "never")).toMatchObject({
      label: "Enabled · laptop not connected yet",
      summary: "computer not connected",
    });
    expect(mcpMemberStatus(server, "connected")).toMatchObject({
      color: "bg-success",
      label: "Enabled",
    });
  });

  test("Disabled wins, and a server off any computer is only Enabled", () => {
    expect(
      mcpMemberStatus({ disabled: true, sandbox: "laptop" }, "offline"),
    ).toMatchObject({ label: "Disabled", level: "idle" });
    expect(
      mcpMemberStatus({ disabled: false, sandbox: null }, undefined),
    ).toEqual(enabledMemberStatus(true));
  });
});

describe("summarizeMembers", () => {
  test("members with no state leave the frame without a light", () => {
    expect(summarizeMembers([sandboxMemberStatus(undefined), null])).toBeNull();
  });

  test("grey when every member is disabled, inherited or never connected", () => {
    expect(
      summarizeMembers([
        enabledMemberStatus(false),
        sandboxMemberStatus(undefined),
        sandboxMemberStatus("never"),
        workspaceMemberStatus({ kind: "inherited", sandboxLabels: ["cloud"] }),
      ]),
    ).toEqual({
      color: "bg-muted-foreground",
      text: "1 disabled · 1 not connected yet · 1 inherited",
    });
  });

  test("a computer that went offline warns, even beside a connected one", () => {
    const connected = sandboxMemberStatus("connected");
    const offline = sandboxMemberStatus("offline");
    const never = sandboxMemberStatus("never");

    expect(offline).toMatchObject({ color: "bg-warning", level: "warn" });
    expect(summarizeMembers([connected, offline, never])?.color).toBe(
      "bg-warning",
    );
    expect(summarizeMembers([never, connected])?.color).toBe("bg-success");
  });

  test("an MCP on an offline computer counts by its short word", () => {
    expect(
      summarizeMembers([
        mcpMemberStatus({ sandbox: "laptop" }, "offline"),
        enabledMemberStatus(true),
      ]),
    ).toEqual({ color: "bg-warning", text: "1 computer offline · 1 enabled" });
  });

  test("a mounted workspace reads as active in its own color", () => {
    const mounted = workspaceMemberStatus({
      kind: "override",
      sandboxLabels: ["cloud"],
    });

    expect(
      summarizeMembers([
        workspaceMemberStatus({ kind: "inherited", sandboxLabels: ["cloud"] }),
        mounted,
      ]),
    ).toEqual({ color: "bg-canvas-mount", text: "1 inherited · 1 mounted" });
  });
});

describe("workspaceMemberStatus", () => {
  test("a read-only workspace is a chosen setting, grey", () => {
    expect(workspaceMemberStatus({ kind: "readonly" })).toEqual({
      color: "bg-muted-foreground",
      label: "read-only",
      level: "idle",
    });
  });

  test("a workspace no sandbox mounts has no state", () => {
    expect(workspaceMemberStatus(undefined)).toBeNull();
  });

  test("a workspace on the retired disk storage says so, mounted or not", () => {
    const config = { storage: { provider: "disk" } };
    const removed = {
      color: "bg-warning",
      label: "Storage removed",
      level: "warn",
    };
    expect(workspaceMemberStatus(undefined, config)).toMatchObject(removed);
    expect(workspaceMemberStatus({ kind: "readonly" }, config)).toMatchObject(
      removed,
    );
    expect(
      nodeStatus({
        connectedToAgent: false,
        live: workspaceMemberStatus(undefined, config) ?? undefined,
        nodeType: "workspace",
      }),
    ).toMatchObject(removed);
  });
});

describe("nodeStatus", () => {
  test("an agent shows nothing until its readiness is known", () => {
    const agent = { connectedToAgent: true, nodeType: "agent" };

    expect(nodeStatus(agent)).toBeNull();
    expect(nodeStatus({ ...agent, agentReadiness: "modelKeyMissing" })).toEqual(
      { color: "bg-warning", label: "No model key" },
    );
  });

  test("a node no agent uses says so before any live state", () => {
    expect(
      nodeStatus({
        connectedToAgent: false,
        live: enabledMemberStatus(true),
        nodeType: "mcp",
      }),
    ).toEqual({ color: "bg-muted-foreground", label: "Not connected" });
  });

  test("a cloud sandbox or workspace has no constant Idle light", () => {
    expect(
      nodeStatus({ connectedToAgent: true, nodeType: "sandbox" }),
    ).toBeNull();
    expect(
      nodeStatus({ connectedToAgent: true, nodeType: "workspace" }),
    ).toBeNull();
    expect(
      nodeStatus({
        connectedToAgent: true,
        live: sandboxMemberStatus("never") ?? undefined,
        nodeType: "sandbox",
        status: "error",
      }),
    ).toMatchObject({ label: "Not connected yet" });
  });
});

describe("lastRunLabel", () => {
  test("says how long ago, and says so when nothing ran", () => {
    const now = Date.UTC(2026, 8, 14, 12);
    const hour = 60 * 60_000;

    expect(lastRunLabel(null, now)).toBe("No runs in 24h");
    expect(lastRunLabel(now - 20_000, now)).toBe("Last run just now");
    expect(lastRunLabel(now - 3 * hour, now)).toBe("Last run 3h ago");
  });
});

describe("failedRunsLabel", () => {
  test("names the total while it fits beside the status, and drops it when it would not", () => {
    const healthy = "Healthy".length;
    const configMissing = "Config missing".length;

    expect(failedRunsLabel(3, 41, healthy)).toBe("3 of 41 failed");
    expect(failedRunsLabel(120, 1300, healthy)).toBe("120 of 1300 failed");
    expect(failedRunsLabel(3, 41, configMissing)).toBe("3 of 41 failed");
    expect(failedRunsLabel(12, 340, configMissing)).toBe("12 failed");
  });
});
