import {
  Client,
  InMemoryTransport,
} from "../../packages/broods/node_modules/@modelcontextprotocol/client";
import {
  createBroodsMcpServer,
  serveBroodsMcp,
} from "../../packages/broods/src/mcp.ts";
import { MCP_PROTOCOL_VERSION } from "../../apps/core/src/shared/mcp-protocol.ts";
import type { VerifyContext } from "./harness.ts";

export interface McpToolResult {
  isError: boolean;
  text: string;
}

/** `broods mcp` on the case's account credential, served in process. */
export async function broodsMcpTools(context: VerifyContext): Promise<{
  call: (name: string, args: Record<string, unknown>) => Promise<McpToolResult>;
  close: () => Promise<void>;
}> {
  // The server reads its credential from the environment once, at creation.
  const saved = {
    BROODS_ACCOUNT_SECRET: process.env.BROODS_ACCOUNT_SECRET,
    BROODS_BASE_URL: process.env.BROODS_BASE_URL,
  };
  process.env.BROODS_ACCOUNT_SECRET = context.accountSecret;
  process.env.BROODS_BASE_URL = context.edgeUrl;
  const server = createBroodsMcpServer();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  serveBroodsMcp(server, serverTransport);
  const client = new Client(
    { name: "local-verify", version: "1" },
    { versionNegotiation: { mode: { pin: MCP_PROTOCOL_VERSION } } },
  );
  await client.connect(clientTransport);

  return {
    call: async (name, args): Promise<McpToolResult> => {
      const result = await client.callTool({ name: name, arguments: args });
      const content = result.content as { text?: string }[];

      return {
        isError: result.isError === true,
        text: content.map((block): string => block.text ?? "").join("\n"),
      };
    },
    close: async (): Promise<void> => await client.close(),
  };
}
