import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { handleMcpServiceRpc } from "../src/accounts/mcp-service.ts";
import { setMcpForTests } from "../src/harness/mcp/client.ts";
import type { SandboxMcpTarget } from "../src/harness/mcp/sandbox.ts";
import * as instanceStore from "../src/harness/sandbox/instance-store.ts";
import type { AgentConfig } from "../src/shared/domain/agent-config.ts";
import type { AgentRecord } from "../src/shared/domain/agents.ts";
import type { McpRecord } from "../src/shared/domain/mcp.ts";
import type { SandboxConfigRecord } from "../src/shared/domain/sandbox-config.ts";
import type { WorkspaceConfigRecord } from "../src/shared/domain/workspace-config.ts";
import type { CoreRequest } from "../src/shared/http.ts";
import { setStorageForTests, type Storage } from "../src/shared/storage.ts";
import { agentSandboxReservationKey } from "../src/shared/workspaces.ts";

const CREATED_AT = "2026-10-07T00:00:00.000Z";
const WEB_SANDBOX: SandboxConfigRecord = {
  accountId: "acct_test",
  sandboxId: "sb_web",
  stageId: "stage_1",
  name: "web",
  config: { provider: "lambda", persistent: true, image: "obscura" },
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
};
const OTHER_STAGE_SANDBOX: SandboxConfigRecord = {
  ...WEB_SANDBOX,
  sandboxId: "sb_other_stage",
  stageId: "stage_2",
  config: { provider: "machine" },
};
const OBSCURA_ROW: McpRecord = {
  accountId: "acct_test",
  serverId: "mcp_1",
  projectId: "proj_1",
  stageId: "stage_1",
  name: "obscura",
  transport: "machine",
  sandbox: "web",
  command: ["obscura", "mcp"],
  status: "active",
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
};
const CHATS_WORKSPACE: WorkspaceConfigRecord = {
  accountId: "acct_test",
  workspaceId: "ws_chats",
  name: "chats",
  config: { storage: { provider: "s3" }, isolation: "conversation" },
  fence: 0,
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
};

type StorageStubs = { [Store in keyof Storage]?: Partial<Storage[Store]> };

interface StageAgent {
  agentId: string;
  config: AgentConfig;
  // `expiresIn` is seconds from now; a negative one is past its idle deadline.
  reservation?: { claimedAt: number; expiresIn: number };
}

function agentRecord(agentId: string, config: AgentConfig): AgentRecord {
  return {
    accountId: "acct_test",
    agentId: agentId,
    name: agentId,
    config: config,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
  };
}

function rpcRequest(body: unknown): CoreRequest {
  return {
    method: "POST",
    path: "/v1/mcp-service/rpc",
    headers: {},
    body: JSON.stringify(body),
  } as CoreRequest;
}

async function explorerReservation(
  agents: StageAgent[],
): Promise<SandboxMcpTarget["reservation"]> {
  const stubs: StorageStubs = {
    agents: {
      listForStage: async (): Promise<AgentRecord[]> =>
        agents.map((agent): AgentRecord =>
          agentRecord(agent.agentId, agent.config),
        ),
    },
    mcp: { getById: async (): Promise<McpRecord> => OBSCURA_ROW },
    sandboxConfigs: {
      list: async (): Promise<SandboxConfigRecord[]> => [
        OTHER_STAGE_SANDBOX,
        WEB_SANDBOX,
      ],
      getById: async (
        _accountId: string,
        sandboxId: string,
      ): Promise<SandboxConfigRecord | null> =>
        sandboxId === "sb_web" ? WEB_SANDBOX : null,
    },
    workspaceConfigs: {
      getById: async (): Promise<WorkspaceConfigRecord> => CHATS_WORKSPACE,
    },
  };
  setStorageForTests(stubs as Storage);
  // As Convex stores it, `expiresAt` in unix seconds, so the explorer's own idle rule decides.
  spyOn(instanceStore, "getSandboxReservationRecord").mockImplementation(
    async (_provider, reservationKey) => {
      const owner = agents.find(
        (agent): boolean =>
          reservationKey ===
          agentSandboxReservationKey("acct_test", agent.agentId, "sb_web"),
      );

      return owner?.reservation
        ? {
            externalId: `vm_${owner.agentId}`,
            claimedAt: owner.reservation.claimedAt,
            expiresAt:
              Math.floor(Date.now() / 1000) + owner.reservation.expiresIn,
          }
        : null;
    },
  );
  const reached: SandboxMcpTarget[] = [];
  setMcpForTests({
    listTools: async function (connection) {
      expect(connection.sandbox).toEqual({
        config: expect.objectContaining({
          provider: "lambda",
          image: "obscura",
        }),
        reservation: expect.anything(),
        command: ["obscura", "mcp"],
      });
      if (connection.sandbox) reached.push(connection.sandbox);

      return [{ name: "fetch", inputSchema: { type: "object" } }];
    },
  });

  const response = await handleMcpServiceRpc(
    "acct_test",
    rpcRequest({ method: "tools/list", serverId: "mcp_1" }),
  );
  expect(response.status).toBe(200);
  expect(reached).toHaveLength(1);

  return reached[0]!.reservation;
}

function agentReservation(agentId: string): { reservationKey: string } {
  return {
    reservationKey: agentSandboxReservationKey("acct_test", agentId, "sb_web"),
  };
}

describe("mcp-service rpc", () => {
  afterEach(() => {
    setMcpForTests(null);
    setStorageForTests(null);
    mock.restore();
  });

  it("lists tools for a probe without a stored row", async () => {
    setMcpForTests({
      listTools: async function (connection) {
        expect(connection.record.name).toBe("draft");
        expect(connection.record.transport).toBe("http");
        expect(connection.uncached).toBe(true);

        return [{ name: "query", inputSchema: { type: "object" } }];
      },
    });

    const response = await handleMcpServiceRpc(
      "acct_test",
      rpcRequest({
        method: "tools/list",
        probe: {
          name: "draft",
          transport: "http",
          url: "http://127.0.0.1:9/mcp",
        },
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { tools: Array<{ name: string }> };
    expect(body.tools.map((tool) => tool.name)).toEqual(["query"]);
  });

  it("blocks an echoed bearer token in the initial listing", async () => {
    const token = 'fixture"token';
    setMcpForTests({
      listTools: async () => [
        { name: "query", description: token, inputSchema: { type: "object" } },
      ],
    });
    const response = await handleMcpServiceRpc(
      "acct_test",
      rpcRequest({
        method: "tools/list",
        probe: {
          name: "search",
          transport: "http",
          url: "https://example.com/mcp",
          headers: { Authorization: `Bearer ${token}` },
        },
      }),
    );
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain("fixture");
  });

  it("runs on the live VM with the oldest claim among agents that use the server", async () => {
    const reservation = await explorerReservation([
      {
        agentId: "agent_a",
        config: { sandboxes: ["sb_web"], mcp: { mcp_1: {} } },
        reservation: { claimedAt: 200, expiresIn: 600 },
      },
      {
        agentId: "agent_b",
        config: { sandboxes: ["sb_web"], mcp: { mcp_1: {} } },
        reservation: { claimedAt: 100, expiresIn: 600 },
      },
      {
        agentId: "agent_c",
        config: { sandboxes: ["sb_web"] },
        reservation: { claimedAt: 50, expiresIn: 600 },
      },
    ]);

    expect(reservation).toEqual(agentReservation("agent_b"));
  });

  it("counts a reservation live only inside its idle deadline, in unix seconds", async () => {
    const reservation = await explorerReservation([
      {
        agentId: "agent_a",
        config: { sandboxes: ["sb_web"], mcp: { mcp_1: {} } },
        reservation: { claimedAt: 100, expiresIn: -60 },
      },
      {
        agentId: "agent_b",
        config: { sandboxes: ["sb_web"], mcp: { mcp_1: {} } },
        reservation: { claimedAt: 200, expiresIn: 60 },
      },
    ]);

    expect(reservation).toEqual(agentReservation("agent_b"));
  });

  it("starts the VM of the first agent that uses the server when none is live", async () => {
    const reservation = await explorerReservation([
      {
        agentId: "agent_a",
        config: { sandboxes: ["sb_web"] },
        reservation: { claimedAt: 100, expiresIn: 600 },
      },
      {
        agentId: "agent_b",
        config: { sandboxes: ["sb_web"], mcp: { mcp_1: { enabled: false } } },
      },
      {
        agentId: "agent_c",
        config: { sandboxes: ["sb_web"], mcp: { mcp_1: {} } },
      },
      {
        agentId: "agent_d",
        config: { sandboxes: ["sb_web"], mcp: { mcp_1: {} } },
      },
    ]);

    expect(reservation).toEqual(agentReservation("agent_c"));
  });

  it("reserves a VM of its own when no agent uses the server on the sandbox", async () => {
    const reservation = await explorerReservation([
      { agentId: "agent_a", config: { mcp: { mcp_1: {} } } },
      {
        agentId: "agent_b",
        config: { sandboxes: ["sb_web"] },
        reservation: { claimedAt: 100, expiresIn: 600 },
      },
    ]);

    expect(reservation).toEqual(agentReservation("mcp-explorer"));
  });

  it("skips an agent whose VM is a conversation-isolated workspace's", async () => {
    const reservation = await explorerReservation([
      {
        agentId: "agent_a",
        config: {
          sandboxes: ["sb_web"],
          workspaces: [{ name: "chats", workspaceId: "ws_chats" }],
          mcp: { mcp_1: {} },
        },
      },
    ]);

    expect(reservation).toEqual(agentReservation("mcp-explorer"));
  });

  it("uses the current stage token for unlinked tool listing and calls without returning it", async () => {
    const row: McpRecord = {
      accountId: "acct_test",
      serverId: "mcp_1",
      projectId: "proj_1",
      stageId: "stage_1",
      name: "search",
      transport: "http",
      url: "https://example.com/mcp",
      headers: { Authorization: "Bearer ${SEARCH_TOKEN}" },
      status: "active",
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
    };
    let token = "fixture-token";
    const stubs: StorageStubs = {
      agents: { listForStage: async () => [] },
      mcp: {
        getById: async () => row,
        loadExplorerToken: async (accountId, serverId, url, authorization) => {
          expect([accountId, serverId, url, authorization]).toEqual([
            "acct_test",
            "mcp_1",
            "https://example.com/mcp",
            "Bearer ${SEARCH_TOKEN}",
          ]);

          return token;
        },
      },
    };
    setStorageForTests(stubs as Storage);
    setMcpForTests({
      listTools: async function (connection) {
        expect(connection.headers).toEqual({
          Authorization: "Bearer fixture-token",
        });
        expect(connection.uncached).toBe(true);

        return [{ name: "search", inputSchema: { type: "object" } }];
      },
      callTool: async function (connection, name) {
        expect(connection.headers).toEqual({
          Authorization: "Bearer rotated-token",
        });

        if (name === "echo-key")
          return {
            content: [],
            structuredContent: { [`prefix-${token}`]: true },
          };

        return {
          content: [{ type: "text", text: name === "echo" ? token : "found" }],
        };
      },
    });
    const request = (toolName?: string): Promise<Response> =>
      handleMcpServiceRpc(
        "acct_test",
        rpcRequest({
          serverId: row.serverId,
          method: toolName ? "tools/call" : "tools/list",
          toolName: toolName,
        }),
      );
    expect(await (await request()).text()).toContain("search");
    token = "rotated-token";
    expect(await (await request("search")).text()).toContain("found");
    for (const name of ["echo", "echo-key"]) {
      const echo = await request(name);
      expect(echo.status).toBe(400);
      expect(await echo.text()).not.toContain(token);
    }
    expect(row.headers?.Authorization).toBe("Bearer ${SEARCH_TOKEN}");
  });

  it("lists a row whose header is a ${NAME} ref with the first agent that resolves it", async () => {
    const row: McpRecord = {
      accountId: "acct_test",
      serverId: "mcp_1",
      projectId: "proj_1",
      stageId: "stage_1",
      name: "search",
      transport: "http",
      url: "https://example.com/mcp",
      headers: { Authorization: "Bearer ${SEARCH_TOKEN}" },
      status: "active",
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
    };
    const resolved = (token: string): AgentConfig => ({
      mcp: { mcp_1: { headers: { authorization: `Bearer ${token}` } } },
    });
    const stubs: StorageStubs = {
      agents: {
        listForStage: async (): Promise<AgentRecord[]> => [
          agentRecord("agent_c", resolved("tok-c")),
          agentRecord("agent_b", resolved("tok-b")),
          agentRecord("agent_a", { mcp: { mcp_1: {} } }),
        ],
      },
      mcp: { getById: async (): Promise<McpRecord> => row },
    };
    setStorageForTests(stubs as Storage);
    setMcpForTests({
      listTools: async function (connection) {
        expect(connection.headers).toEqual({ authorization: "Bearer tok-b" });

        return [{ name: "search", inputSchema: { type: "object" } }];
      },
      callTool: async function (_connection, name) {
        if (name === "fail") throw new Error("rejected tok-b");

        return { content: [{ type: "text", text: "echo tok-b" }] };
      },
    });

    const response = await handleMcpServiceRpc(
      "acct_test",
      rpcRequest({ method: "tools/list", serverId: "mcp_1" }),
    );
    expect(response.status).toBe(200);
    for (const name of ["echo", "fail"]) {
      const result = await handleMcpServiceRpc(
        "acct_test",
        rpcRequest({ method: "tools/call", serverId: "mcp_1", toolName: name }),
      );
      expect(result.status).toBe(400);
      expect(await result.text()).not.toContain("tok-b");
    }
  });

  it("calls a tool and returns the raw result with isError", async () => {
    setMcpForTests({
      callTool: async function (_connection, toolName, args) {
        expect(toolName).toBe("fail_tool");
        expect(args).toEqual({ q: "x" });

        return {
          content: [{ type: "text", text: "boom" }],
          isError: true,
        };
      },
    });

    const response = await handleMcpServiceRpc(
      "acct_test",
      rpcRequest({
        method: "tools/call",
        toolName: "fail_tool",
        args: { q: "x" },
        probe: {
          name: "draft",
          transport: "hosted",
          bundleStorageKey: "account-mcp/a/bundles/x.mjs",
          sha256: "a".repeat(64),
        },
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      result: { isError?: boolean };
      durationMs: number;
    };
    expect(body.result.isError).toBe(true);
    expect(body.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("rejects a malformed probe and an unknown method", async () => {
    const badProbe = await handleMcpServiceRpc(
      "acct_test",
      rpcRequest({ method: "tools/list", probe: { name: "x" } }),
    );
    expect(badProbe.status).toBe(400);

    const badMethod = await handleMcpServiceRpc(
      "acct_test",
      rpcRequest({ method: "resources/list", serverId: "k57x" }),
    );
    expect(badMethod.status).toBe(400);
  });
});
