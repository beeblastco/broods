// `broods mcp`: the shared tools over stdio, with the credential from the environment.

import { McpServer } from "@modelcontextprotocol/server";
import {
  type ServeStdioOptions,
  serveStdio,
  type StdioServerHandle,
} from "@modelcontextprotocol/server/stdio";
import { BroodsAccountClient, resolveEnvCredential } from "./account.ts";
import {
  type McpScopeDefaults,
  registerBroodsTools,
  registerCliScope,
  registerDestructive,
} from "./mcp-tools.ts";
import type { BroodsSyncClient } from "./sync.ts";

export interface BroodsMcpServerOptions {
  allowDestructive?: boolean;
  cli?: BroodsSyncClient | null;
  /** The stored login: logs and traces open only with one, whatever else the shell holds. */
  login?: BroodsAccountClient | null;
  scope?: McpScopeDefaults;
}

// The credential is the environment's, else the stored login, and never a tool argument.
export function createBroodsMcpServer(
  options: BroodsMcpServerOptions = {},
): McpServer {
  const keyed = resolveEnvCredential() ? new BroodsAccountClient({}) : null;
  const client = keyed ?? options.login;
  if (!client && !options.cli) {
    throw new Error(
      "broods mcp needs a credential: set BROODS_SESSION_TOKEN or BROODS_ACCOUNT_SECRET, or run `broods login`.",
    );
  }
  const server = new McpServer(
    { name: "broods", version: "1" },
    { capabilities: { tools: {} } },
  );

  if (client)
    registerBroodsTools(
      server,
      client,
      options.scope ?? {},
      options.login ?? client,
    );
  if (options.cli) registerCliScope(server, options.cli);
  if (options.allowDestructive) {
    // A login cannot rotate the account key, so only the shell's own credential gets that tool.
    registerDestructive(server, keyed, options.cli ?? null);
  }

  return server;
}

export function serveBroodsMcp(
  server: McpServer,
  transport?: ServeStdioOptions["transport"],
): StdioServerHandle {
  return serveStdio((): McpServer => server, {
    legacy: "reject",
    ...(transport ? { transport: transport } : {}),
  });
}
