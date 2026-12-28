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
import type { BroodsSyncClient, CliOnboardingContext } from "./sync.ts";

const ONBOARDING_PATH = "/v1/account/onboarding";
const ORG_CHECK_TIMEOUT_MS = 30_000;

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

/**
 * `fetch` for one stored login, refusing a write once another terminal moved the login to a
 * different organization. The agent's own `select-org` and `create-org` move it knowingly.
 */
export function oneOrgFetch(login: {
  baseUrl: string;
  token: string;
}): typeof fetch {
  let home = currentOrg(login);
  // The first write reports a failed check; until then nothing awaits it.
  home.catch((): void => {});
  const guarded = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    if ((init?.method ?? "GET") === "GET") return await fetch(input, init);
    const url = input instanceof Request ? input.url : input.toString();
    if (url.endsWith(ONBOARDING_PATH)) {
      const response = await fetch(input, init);
      if (response.ok) {
        const moved = (await response.clone().json()) as CliOnboardingContext;
        home = Promise.resolve(moved.currentOrgId);
      }

      return response;
    }
    try {
      const [started, now] = await Promise.all([home, currentOrg(login)]);
      if (started !== now) {
        return orgRefusal(
          "This login was switched to another organization outside this session, so nothing was changed. Call select-org to pick the one to work in, or restart broods mcp.",
        );
      }
    } catch (error) {
      return orgRefusal(
        `Could not check which organization this login is in (${error instanceof Error ? error.message : String(error)}), so nothing was changed. Restart broods mcp, after \`broods login\` if the login expired.`,
      );
    }

    return await fetch(input, init);
  };

  return Object.assign(guarded, fetch);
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

// Null for a login below admin, which cannot switch organization.
async function currentOrg(login: {
  baseUrl: string;
  token: string;
}): Promise<string | null> {
  const response = await fetch(`${login.baseUrl}${ONBOARDING_PATH}`, {
    headers: { Authorization: `Bearer ${login.token}` },
    signal: AbortSignal.timeout(ORG_CHECK_TIMEOUT_MS),
  });
  if (response.status === 403) return null;
  if (!response.ok) throw new Error(`status ${response.status}`);

  return ((await response.json()) as CliOnboardingContext).currentOrgId;
}

// An answer, not a throw: the CLI client reports a throw as an unreachable server.
function orgRefusal(message: string): Response {
  return Response.json({ error: { message: message } }, { status: 409 });
}
