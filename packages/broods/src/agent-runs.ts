import { MCP_PROTOCOL_VERSION } from "../../../apps/core/src/shared/mcp-protocol.ts";
import type { StageScope } from "./account.ts";
import { BroodsApiError } from "./api-error.ts";
import type { BroodsClientOptions } from "./client.ts";

const STAGE_TICKET_PREFIX = "bdts_";

/** What `BroodsAccountClient.openRunSession` gives: how to reach the runs of one stage. */
export type RunSession = Required<
  Pick<BroodsClientOptions, "apiKey" | "baseUrl" | "fetch">
>;

interface ListedAgent {
  id: string;
  name: string;
  project?: string;
  stage?: string;
}

/** Runs an agent of the stage and waits up to 50 seconds, in core's own words for an LLM. */
export async function askAgent(
  session: RunSession,
  scope: StageScope,
  input: { agent: string; prompt: string; conversationId?: string },
): Promise<string> {
  return await callRunTool(session, "ask_agent", {
    ...input,
    agent: await stageAgentId(session, scope, input.agent),
  });
}

/** Waits up to 50 seconds more; `answers` maps the question ids the run asked to answers. */
export async function continueRun(
  session: RunSession,
  runId: string,
  answers?: Record<string, string>,
): Promise<string> {
  return await callRunTool(session, "continue_run", {
    runId: runId,
    ...(answers ? { answers: answers } : {}),
  });
}

// One tool call to core's `/mcp`, which holds the run rules this package would otherwise repeat.
async function callRunTool(
  session: RunSession,
  name: string,
  args: object,
): Promise<string> {
  const response = await session.fetch(`${session.baseUrl}/mcp`, {
    method: "POST",
    headers: {
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${session.apiKey}`,
      "Content-Type": "application/json",
      "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
      "Mcp-Method": "tools/call",
      "Mcp-Name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": {
            name: "broods",
            version: "1",
          },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const body = await response.text();
  if (!response.ok)
    throw new BroodsApiError(
      `${name} failed: ${response.status}`,
      response.status,
      body,
    );
  const { error, result } = JSON.parse(body) as {
    error?: { message: string };
    result?: { content: Array<{ text: string }>; isError?: boolean };
  };
  if (!result) throw new Error(error?.message ?? `${name} gave no result`);
  const text = result.content.map((part): string => part.text).join("\n");
  if (result.isError) throw new Error(text);

  return text;
}

// A name may be written as its slug, like everywhere else a project or stage is named.
function sameName(left: string, right: string | undefined): boolean {
  const slug = (name: string): string =>
    name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-");

  return right !== undefined && slug(left) === slug(right);
}

// An id is taken as it is; a name only from the asked stage, never the same name elsewhere.
async function stageAgentId(
  session: RunSession,
  scope: StageScope,
  wanted: string,
): Promise<string> {
  const listed = await callRunTool(session, "list_agents", {});
  // With no agent to list, core answers a sentence.
  if (!listed.startsWith("{")) throw new Error(listed);
  const { agents } = JSON.parse(listed) as { agents: ListedAgent[] };
  // A ticket lists its own stage only, and an agent that several stages share has no stage there.
  const here = session.apiKey.startsWith(STAGE_TICKET_PREFIX)
    ? agents
    : agents.filter(
        ({ project, stage }): boolean =>
          sameName(scope.project, project) && sameName(scope.stage, stage),
      );
  const found =
    agents.find(({ id }): boolean => id === wanted) ??
    here.find(({ name }): boolean => sameName(wanted, name));
  if (!found)
    throw new Error(
      `No agent ${wanted} in project ${scope.project} (stage ${scope.stage}). This credential may run there: ${here.map(({ name }): string => name).join(", ") || "none"}.`,
    );

  return found.id;
}
