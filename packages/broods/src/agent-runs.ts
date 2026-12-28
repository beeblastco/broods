import { MCP_PROTOCOL_VERSION } from "../../../apps/core/src/shared/mcp-protocol.ts";
import type { StageScope } from "./account.ts";
import { BroodsApiError } from "./api-error.ts";
import type { BroodsClientOptions } from "./client.ts";
import type { StopRunResult, StopRunTarget } from "./types.ts";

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

/** What both `BroodsClient.stopRun` and the `agent-run` tool send. */
export async function stopRun(
  target: StopRunTarget,
  options: {
    baseUrl: string;
    headers: Record<string, string>;
    send: (url: string, init: RequestInit) => Promise<Response>;
  },
): Promise<StopRunResult> {
  const response = await options.send(`${options.baseUrl}/v1/runs/stop`, {
    method: "POST",
    headers: options.headers,
    body: JSON.stringify(target),
  });
  if (!response.ok)
    throw new BroodsApiError(
      `Stop failed: ${response.status}`,
      response.status,
      await response.text(),
    );

  return (await response.json()) as StopRunResult;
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

export function assertStageTicketStage(token: string, scope: StageScope): void {
  const ticket = decodeStageTicketScope(token);
  if (ticket && !sameLabel(ticket.stageSlug, scope.stage)) {
    throw new Error(
      `Stage ticket is for ${ticket.projectSlug} (${ticket.stageSlug}), not project ${scope.project} (stage ${scope.stage}).`,
    );
  }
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

// The items with exactly this name, else those whose name has the same slug.
function named<T>(
  items: readonly T[],
  wanted: string,
  nameOf: (item: T) => string | undefined,
): T[] {
  const exact = items.filter((item): boolean => nameOf(item) === wanted);
  const slug = slugOf(wanted);
  if (exact.length > 0 || !slug) return exact;

  return items.filter((item): boolean => slugOf(nameOf(item) ?? "") === slug);
}

function sameLabel(actual: string, wanted: string): boolean {
  if (actual === wanted) return true;
  const slug = slugOf(wanted);

  return slug.length > 0 && slugOf(actual) === slug;
}

function slugOf(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function decodeStageTicketScope(
  token: string,
): { projectSlug: string; stageSlug: string } | null {
  if (!token.startsWith(STAGE_TICKET_PREFIX)) return null;
  const [payload, signature, ...rest] = token
    .slice(STAGE_TICKET_PREFIX.length)
    .split(".");
  if (!payload || !signature || rest.length > 0) return null;
  try {
    const padded = payload
      .replaceAll("-", "+")
      .replaceAll("_", "/")
      .padEnd(Math.ceil(payload.length / 4) * 4, "=");
    const bytes = Uint8Array.from(atob(padded), (char): number =>
      char.charCodeAt(0),
    );
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as {
      projectSlug?: unknown;
      stageSlug?: unknown;
    };
    if (
      typeof parsed.projectSlug !== "string" ||
      typeof parsed.stageSlug !== "string"
    )
      return null;

    return { projectSlug: parsed.projectSlug, stageSlug: parsed.stageSlug };
  } catch {
    return null;
  }
}

function assertTicketMatchesScope(
  agents: readonly ListedAgent[],
  ticket: { projectSlug: string; stageSlug: string } | null,
  scope: StageScope,
): void {
  const labeled = agents.filter(
    ({ project, stage }): boolean =>
      project !== undefined || stage !== undefined,
  );
  // An opaque test ticket with only unlabeled shared agents carries no scope to disagree with.
  if (ticket === null && labeled.length === 0) return;
  const projectMatches =
    (ticket !== null && sameLabel(ticket.projectSlug, scope.project)) ||
    (labeled.length > 0 &&
      labeled.every(
        ({ project }): boolean =>
          project === undefined || sameLabel(project, scope.project),
      ));
  const stageMatches =
    (ticket !== null && sameLabel(ticket.stageSlug, scope.stage)) ||
    (labeled.length > 0 &&
      labeled.every(
        ({ stage }): boolean =>
          stage === undefined || sameLabel(stage, scope.stage),
      ));
  if (projectMatches && stageMatches) return;
  const actual = ticket
    ? `${ticket.projectSlug} (${ticket.stageSlug})`
    : `${labeled[0]?.project ?? "unknown"} (${labeled[0]?.stage ?? "unknown"})`;

  throw new Error(
    `Stage ticket is for ${actual}, not project ${scope.project} (stage ${scope.stage}).`,
  );
}

// An id is taken as it is; a name only from the asked stage, never the same name elsewhere.
async function stageAgentId(
  session: RunSession,
  scope: StageScope,
  wanted: string,
): Promise<string> {
  const ticket = decodeStageTicketScope(session.apiKey);
  if (ticket && !sameLabel(ticket.stageSlug, scope.stage)) {
    throw new Error(
      `Stage ticket is for ${ticket.projectSlug} (${ticket.stageSlug}), not project ${scope.project} (stage ${scope.stage}).`,
    );
  }
  const listed = await callRunTool(session, "list_agents", {});
  // With no agent to list, core answers a sentence.
  if (!listed.startsWith("{")) throw new Error(listed);
  const { agents } = JSON.parse(listed) as { agents: ListedAgent[] };
  if (session.apiKey.startsWith(STAGE_TICKET_PREFIX)) {
    assertTicketMatchesScope(agents, ticket, scope);
  }
  if (agents.some(({ id }): boolean => id === wanted)) return wanted;
  // A ticket lists its own stage only, and an agent that several stages share has no stage there.
  const here = session.apiKey.startsWith(STAGE_TICKET_PREFIX)
    ? agents
    : named(
        named(
          agents,
          scope.project,
          ({ project }): string | undefined => project,
        ),
        scope.stage,
        ({ stage }): string | undefined => stage,
      );
  const found = named(here, wanted, ({ name }): string => name);
  if (found[0] && found.length === 1) return found[0].id;
  const choices = found.length > 0 ? found : here;

  throw new Error(
    `${found.length > 0 ? "Several agents are" : "No agent is"} named ${wanted} in project ${scope.project} (stage ${scope.stage}). This credential may run there: ${choices.map(({ id, name }): string => `${name} (${id})`).join(", ") || "none"}.`,
  );
}
