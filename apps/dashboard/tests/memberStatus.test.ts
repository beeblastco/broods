import { describe, expect, test } from "bun:test";
import {
  enabledMemberStatus,
  nodeStatus,
  sandboxMemberStatus,
  summarizeMembers,
  workspaceMemberStatus,
} from "../app/lib/memberStatus";

describe("summarizeMembers", () => {
  test("grey when every member is idle, disabled or never connected", () => {
    expect(
      summarizeMembers([
        enabledMemberStatus(false),
        sandboxMemberStatus({ label: "cloud", status: "idle" }, undefined),
        sandboxMemberStatus({ label: "mac" }, "never"),
        workspaceMemberStatus({ kind: "inherited", sandboxLabels: ["cloud"] }),
      ]),
    ).toEqual({
      color: "bg-muted-foreground",
      text: "1 disabled · 1 idle · 1 not connected yet · 1 inherited",
    });
  });

  test("a computer that went offline warns, even beside a connected one", () => {
    const connected = sandboxMemberStatus({ label: "mac" }, "connected");
    const offline = sandboxMemberStatus({ label: "old" }, "offline");
    const never = sandboxMemberStatus({ label: "new" }, "never");

    expect(offline).toMatchObject({ color: "bg-warning", level: "warn" });
    expect(summarizeMembers([connected, offline, never]).color).toBe(
      "bg-warning",
    );
    expect(summarizeMembers([never, connected]).color).toBe("bg-success");
  });

  test("takes the color of the member that matters most: error, warn, ok, idle", () => {
    const connected = sandboxMemberStatus({ label: "mac" }, "connected");
    const never = sandboxMemberStatus({ label: "new" }, "never");
    const readOnly = workspaceMemberStatus({ kind: "readonly" });
    const failed = sandboxMemberStatus(
      { label: "cloud", status: "error" },
      undefined,
    );

    expect(summarizeMembers([never, connected]).color).toBe("bg-success");
    expect(summarizeMembers([connected, readOnly]).color).toBe("bg-success");
    expect(summarizeMembers([readOnly, failed, connected]).color).toBe(
      "bg-destructive",
    );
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
  test("a read-only workspace is a chosen setting, grey like idle", () => {
    expect(workspaceMemberStatus({ kind: "readonly" })).toEqual({
      color: "bg-muted-foreground",
      label: "read-only",
      level: "idle",
    });
  });
});

describe("nodeStatus", () => {
  test("an agent shows nothing until its first health check answers", () => {
    const agent = { connectedToAgent: true, nodeType: "agent" };

    expect(nodeStatus(agent)).toBeNull();
    expect(nodeStatus({ ...agent, agentHealth: "healthy" })).toEqual({
      color: "bg-success",
      label: "Healthy",
    });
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

  test("a live state wins over the stored run state, which falls back to Idle", () => {
    const computer = sandboxMemberStatus({ label: "mac" }, "never");

    expect(
      nodeStatus({
        connectedToAgent: true,
        live: computer,
        nodeType: "sandbox",
        status: "error",
      }),
    ).toMatchObject({ label: "Not connected yet" });
    expect(
      nodeStatus({ connectedToAgent: true, nodeType: "workspace" }),
    ).toEqual({ color: "bg-muted-foreground", label: "Idle" });
  });

  test("a disabled skill or server is grey, and running is info blue", () => {
    expect(
      nodeStatus({
        connectedToAgent: true,
        live: enabledMemberStatus(false),
        nodeType: "skill",
      }),
    ).toMatchObject({ color: "bg-muted-foreground", label: "Disabled" });
    expect(
      nodeStatus({
        connectedToAgent: true,
        nodeType: "sandbox",
        status: "running",
      }),
    ).toEqual({ color: "bg-info", label: "Running" });
  });
});
