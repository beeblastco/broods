import { describe, expect, test } from "bun:test";
import {
  machineStartCommand,
  machineState,
  type MachineConnection,
} from "../app/lib/machineConnection";

const NOW = 1_000_000_000;

describe("machineState", () => {
  test("reads a row as connected until two heartbeats go missing", () => {
    expect(machineState(connection({ lastSeenAt: NOW - 149_000 }), NOW)).toBe(
      "connected",
    );
    expect(machineState(connection({ lastSeenAt: NOW - 150_000 }), NOW)).toBe(
      "offline",
    );
  });

  test("reads a stamped disconnect as offline even right after a heartbeat", () => {
    expect(machineState(connection({ disconnectedAt: NOW }), NOW)).toBe(
      "offline",
    );
  });
});

describe("machineStartCommand", () => {
  test("repeats the flags the daemon last started with", () => {
    expect(
      machineStartCommand(
        "my-mac",
        connection({ computer: true, mcp: ["echo"] }),
      ),
    ).toBe("broods machine my-mac --computer --mcp <file>");
    expect(machineStartCommand("my-mac", null)).toBe("broods machine my-mac");
  });

  test("tells a registered computer to start its service, not a terminal session", () => {
    expect(
      machineStartCommand(
        "my-mac",
        connection({ computer: true, allowedAgents: [] }),
      ),
    ).toBe("broods machine start");
  });
});

function connection(overrides: Partial<MachineConnection>): MachineConnection {
  return {
    _creationTime: NOW,
    _id: "conn_1" as MachineConnection["_id"],
    accountId: "acct_1" as MachineConnection["accountId"],
    computer: false,
    connectedAt: NOW,
    connectionId: "first",
    lastSeenAt: NOW,
    mcp: [],
    name: "my-mac",
    sandboxConfigId: "cfg_1" as MachineConnection["sandboxConfigId"],
    ...overrides,
  };
}
