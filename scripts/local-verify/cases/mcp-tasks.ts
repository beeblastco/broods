import { createHash } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Doc } from "../../../packages/convex/_generated/dataModel.ts";
import {
  ACCOUNT_KEY_PREFIX,
  createAccountSecret,
  keyHint,
} from "../../../packages/convex/model/accountSecrets.ts";
import { BroodsSyncClient } from "../../../packages/broods/src/sync.ts";
import { sealStageSessionTicket } from "../../../packages/convex/model/stageSessionTicket.ts";
import type { AsyncStatus } from "../../../packages/broods/src/types.ts";
import {
  MODEL_KEY_HINT,
  OK_AGENT,
  assertStep,
  connectMachine,
  pollUntil,
  type VerifyContext,
} from "../harness.ts";

const PROTOCOL_VERSION = "2026-07-28";
const QUESTION_ID = "color";
const ANSWER = "Blue";
const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
const TASKS = { extensions: { [TASKS_EXTENSION]: {} } };
const TERMINAL = new Set(["completed", "cancelled", "failed"]);
const POLL = {
  initialIntervalMs: 200,
  maxIntervalMs: 2_000,
  timeoutMs: 120_000,
};

interface McpResponse {
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

interface Task {
  taskId: string;
  status: string;
  createdAt: string;
  lastUpdatedAt: string;
  inputRequests?: Record<string, unknown>;
  result?: { content: { type: string; text: string }[]; isError?: boolean };
}

/**
 * Broods as an MCP Tasks server at `/mcp`, through the edge: discovery, the
 * account's agents as tools, a tool call that answers a task, polling it to
 * the end, and cancel. With a model key, also a question answered through
 * `tasks/update` and a live run cancelled at its next step.
 */
export async function mcpTasks(context: VerifyContext): Promise<void> {
  const key = `mcp-tasks-${context.runId}`;
  const discovered = await mcp(
    context,
    "server/discover",
    {},
    { path: "/mcp/" },
  );
  assertStep(
    "/mcp/ advertises the tasks extension",
    JSON.stringify(discovered.result?.capabilities ?? {}).includes(
      TASKS_EXTENSION,
    ),
    JSON.stringify(discovered),
  );

  await assertMetadataRoute(context);

  const { agentId } = await context.account.createAgent({
    name: key,
    description: "Says OK.",
    config: { ...context.model, agent: OK_AGENT },
  });
  await assertAgentTool(context, key);

  const task = await callTool(context, agentId, "Say OK.");
  assertStep(
    "tools/call answers a task named by its run id",
    /^run_[0-9a-f]{32}$/.test(task.taskId),
    JSON.stringify(task),
  );
  const run = await context.client.getAsyncStatus(task.taskId);
  assertStep(
    "the run carries createdAt and lastUpdatedAt",
    run.createdAt === task.createdAt && typeof run.lastUpdatedAt === "string",
    JSON.stringify(run),
  );

  const done = await context.measure(
    "task polled to the end",
    (): Promise<Task | null> => pollTask(context, task.taskId, TERMINAL),
  );
  assertStep(
    context.hasModelKey
      ? "the task completed with the agent's answer"
      : `the task completed with the run's error (${MODEL_KEY_HINT})`,
    done?.status === "completed" &&
      done.result?.isError === !context.hasModelKey &&
      (!context.hasModelKey || /OK/.test(done.result?.content[0]?.text ?? "")),
    JSON.stringify(done),
  );

  const unknown = await mcp(context, "tools/call", {
    name: "ask_agent",
    arguments: { agent: `${key}-gone`, prompt: "hi" },
  });
  const refused = toolOutcome(unknown);
  assertStep(
    "asking an agent that does not exist points at list_agents",
    refused.isError && refused.text.includes("Call list_agents"),
    JSON.stringify(unknown),
  );
  const read = await mcp(
    context,
    "tools/call",
    { name: "get_run", arguments: { runId: task.taskId } },
    { capabilities: {} },
  );
  assertStep(
    "get_run reads the finished run without waiting",
    toolOutcome(read).isError === !context.hasModelKey,
    JSON.stringify(read),
  );
  const callback = await fetch(
    `${context.edgeUrl}/v1/mcp-connections/callback?code=x&state=forged`,
  );
  assertStep(
    "the edge sends an MCP sign-in callback to core, which refuses a forged state",
    callback.status === 400 && (await callback.text()).includes("expired"),
    String(callback.status),
  );

  const unknownTask = await mcp(context, "tasks/get", {
    taskId: "run_unknown",
  });
  assertStep(
    "an unknown task is invalid params",
    unknownTask.error?.code === -32602,
    JSON.stringify(unknownTask),
  );

  const toCancel = await callTool(context, agentId, "Say OK.");
  const cancelled = await mcp(context, "tasks/cancel", {
    taskId: toCancel.taskId,
  });
  const settled = await pollTask(context, toCancel.taskId, TERMINAL);
  assertStep(
    "tasks/cancel acks and the task still settles",
    cancelled.result?.resultType === "complete" && settled !== null,
    JSON.stringify({ cancelled: cancelled, settled: settled }),
  );

  await scopedKeyTasks(context, key, task.taskId);

  if (!context.hasModelKey) {
    console.log(`  skip MCP question and live cancel (${MODEL_KEY_HINT})`);
    return;
  }
  await questionRoundTrip(context, key);
  await liveCancel(context, key);
}

/** The tools are fixed, list_agents names the agent, and a client without tasks asks it inline. */
async function assertAgentTool(
  context: VerifyContext,
  key: string,
): Promise<void> {
  const tools = await mcp(context, "tools/list", {}, { capabilities: {} });
  const names = ((tools.result?.tools ?? []) as { name: string }[]).map(
    (tool) => tool.name,
  );
  assertStep(
    "tools/list is the same five tools for a client without tasks",
    names.join() === "list_agents,ask_agent,get_run,continue_run,stop_run",
    JSON.stringify(names),
  );

  const listed = await mcp(context, "tools/call", {
    name: "list_agents",
    arguments: {},
  });
  const agents = JSON.parse(toolOutcome(listed).text || "{}") as {
    agents?: { name: string; description?: string }[];
  };
  assertStep(
    "list_agents names the agent with its description",
    agents.agents?.some(
      (agent) => agent.name === key && agent.description === "Says OK.",
    ) === true,
    JSON.stringify(listed),
  );

  const direct = await mcp(
    context,
    "tools/call",
    { name: "ask_agent", arguments: { agent: key, prompt: "Say OK." } },
    { capabilities: {}, timeoutMs: 60_000 },
  );
  assertStep(
    "a client without the tasks extension gets the answer directly",
    direct.result?.resultType === "complete" &&
      (direct.result.isError === true) === !context.hasModelKey,
    JSON.stringify(direct),
  );
}

// The local stack runs without WorkOS: the edge still sends the metadata path to core.
async function assertMetadataRoute(context: VerifyContext): Promise<void> {
  const response = await fetch(
    `${context.edgeUrl}/.well-known/oauth-protected-resource/mcp`,
  );
  const text = await response.text();
  assertStep(
    "the edge sends /mcp's OAuth metadata path to core",
    response.status === 404 && text.includes("no OAuth sign-in"),
    `${response.status} ${text}`,
  );
}

/** Starts a run through `/mcp` and returns the task that names it. */
export async function callTool(
  context: VerifyContext,
  agentId: string,
  prompt: string,
  token?: string,
): Promise<Task> {
  const called = await mcp(
    context,
    "tools/call",
    { name: "ask_agent", arguments: { agent: agentId, prompt: prompt } },
    { token: token },
  );
  assertStep(
    "tools/call returned a task",
    called.result?.resultType === "task",
    JSON.stringify(called),
  );

  return called.result as unknown as Task;
}

/** A run stopped by tasks/cancel while it works ends cancelled. */
async function liveCancel(context: VerifyContext, key: string): Promise<void> {
  const machine = await connectMachine(context, {
    computer: false,
    name: `${key}-cancel`,
    timeout: 5,
  });
  try {
    const { agentId } = await context.account.createAgent({
      name: `${key}-cancel`,
      config: {
        ...context.model,
        agent: {
          system:
            "Use the bash tool to run `sleep 3`, ten times, one call per step. Then reply DONE.",
        },
        sandboxes: [machine.sandboxId],
      },
    });
    const task = await callTool(context, agentId, "Start.");
    await pollUntil(POLL, async (): Promise<AsyncStatus | null> => {
      const run = await context.client.getAsyncStatus(task.taskId);

      return run.status === "processing" ? run : null;
    });
    await mcp(
      context,
      "tools/call",
      { name: "stop_run", arguments: { runId: task.taskId } },
      { capabilities: {} },
    );
    const done = await pollTask(context, task.taskId, TERMINAL);
    assertStep(
      "a live run that stop_run stops ends cancelled at its next step",
      done?.status === "cancelled",
      JSON.stringify(done),
    );
  } finally {
    await machine.stop();
  }
}

async function mcp(
  context: VerifyContext,
  method: string,
  params: Record<string, unknown>,
  options: {
    capabilities?: object;
    path?: string;
    timeoutMs?: number;
    token?: string;
  } = {},
): Promise<McpResponse> {
  const name = params.taskId ?? params.name;
  const response = await fetch(`${context.edgeUrl}${options.path ?? "/mcp"}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${options.token ?? context.accountSecret}`,
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": method,
      ...(typeof name === "string" ? { "Mcp-Name": name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method: method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": {
            name: "local-verify",
            version: "1",
          },
          "io.modelcontextprotocol/clientCapabilities":
            options.capabilities ?? TASKS,
        },
      },
    }),
    signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
  });

  return (await response.json()) as McpResponse;
}

async function pollTask(
  context: VerifyContext,
  taskId: string,
  until: ReadonlySet<string>,
  token?: string,
): Promise<Task | null> {
  return pollUntil(POLL, async (): Promise<Task | null> => {
    const got = await mcp(
      context,
      "tasks/get",
      { taskId: taskId },
      { token: token },
    );
    const task = got.result as unknown as Task | undefined;

    return task && until.has(task.status) ? task : null;
  });
}

/**
 * An ask_questions prompt surfaces as a form; its answer resumes the same task.
 * Called with a member's stage ticket, so the continuation must keep the stage.
 */
async function questionRoundTrip(
  context: VerifyContext,
  key: string,
): Promise<void> {
  const sync = new BroodsSyncClient({
    baseUrl: context.edgeUrl,
    token: context.accountSecret,
  });
  const deployed = await sync.putManifest(
    {
      version: 1,
      project: `${key}-ask`,
      stage: "development",
      resources: [
        {
          kind: "agent",
          name: "ask",
          config: {
            ...context.model,
            agent: {
              system: `On the first user message call ask_questions exactly once, with blocking true and one question: id "${QUESTION_ID}", header "Color", question "Which color?", options "Red" and "Blue". Then end your turn with no other tool call. Never call ask_questions again in this conversation: once the answer arrives, call no tool and reply with exactly the chosen color and nothing else.`,
            },
          },
        },
      ],
    },
    true,
  );
  const { deployment } = deployed;
  const agentId = deployed.ids.agents.ask;
  assertStep(
    "the asking agent deployed to a stage",
    deployment !== undefined && deployment !== null && agentId !== undefined,
    JSON.stringify(deployed.ids),
  );
  const ticket = await sealStageSessionTicket(
    {
      accountId: deployment.accountId,
      endpointId: deployment.endpointId,
      projectId: `${key}-ask`,
      projectSlug: deployment.projectSlug,
      stageId: deployment.stageSlug,
      stageSlug: deployment.stageSlug,
      expiresAt: Date.now() + 15 * 60_000,
    },
    context.stageTicketSecret,
  );
  const task = await callTool(context, agentId, "Pick a color for me.", ticket);
  const asked = await pollTask(
    context,
    task.taskId,
    new Set([...TERMINAL, "input_required"]),
    ticket,
  );
  const requestKey = Object.keys(asked?.inputRequests ?? {})[0] ?? "";
  assertStep(
    "the open question is one elicitation form",
    asked?.status === "input_required" &&
      requestKey.startsWith("question-") &&
      JSON.stringify(asked.inputRequests).includes(`"enum":["Red","Blue"]`),
    JSON.stringify(asked),
  );

  await mcp(
    context,
    "tasks/update",
    {
      taskId: task.taskId,
      inputResponses: {
        [requestKey]: { action: "accept", content: { [QUESTION_ID]: ANSWER } },
      },
    },
    { token: ticket },
  );
  const answered = await pollTask(context, task.taskId, TERMINAL, ticket);
  assertStep(
    "the answered task completes with the chosen option",
    answered?.status === "completed" &&
      (answered.result?.content[0]?.text ?? "").includes(ANSWER),
    JSON.stringify(answered),
  );
}

/**
 * A key minted at `POST /v1/account/keys` lists and runs its stage's agents and reads back
 * only its own tasks. A key without the stage pin or `runs:write` lists none.
 */
async function scopedKeyTasks(
  context: VerifyContext,
  key: string,
  accountTaskId: string,
): Promise<void> {
  const sync = new BroodsSyncClient({
    baseUrl: context.edgeUrl,
    token: context.accountSecret,
  });
  const deploy = async (
    project: string,
  ): Promise<{ agentId: string; accountId: string }> => {
    const deployed = await sync.putManifest(
      {
        version: 1,
        project: project,
        stage: "development",
        resources: [
          {
            kind: "agent",
            name: "ok",
            config: { ...context.model, agent: OK_AGENT },
          },
        ],
      },
      true,
    );

    return {
      agentId: deployed.ids.agents.ok ?? "",
      accountId: deployed.deployment?.accountId ?? "",
    };
  };
  const home = await deploy(`${key}-pinned`);
  const pinnedAgent = home.agentId;
  const otherAgent = (await deploy(`${key}-other`)).agentId;
  const rows = <T>(table: string): T[] => {
    const cli = context.convex([
      "data",
      table,
      "--format",
      "json",
      "--limit",
      "1000",
    ]);

    return JSON.parse(cli.output.slice(cli.output.indexOf("["))) as T[];
  };
  const project = rows<Doc<"projects">>("projects").find(
    (row): boolean => row.slug === `${key}-pinned`,
  );
  const stage = rows<Doc<"stages">>("stages").find(
    (row): boolean =>
      row.projectId === project?._id &&
      row.name.toLowerCase() === "development",
  );
  // Seeded like the harness seeds its org: the verify account's org has no dashboard member.
  const mint = (
    actions: string[],
    pinned: boolean,
    expiresAt: number,
  ): string => {
    const token = createAccountSecret();
    const path = join(tmpdir(), `scoped-key-${crypto.randomUUID()}.jsonl`);
    writeFileSync(
      path,
      JSON.stringify({
        accountId: home.accountId,
        ...(pinned ? { projectId: project?._id, stageId: stage?._id } : {}),
        name: `${key}-${actions.join("-")}`,
        keyHash: createHash("sha256").update(token).digest("hex"),
        keyHint: keyHint(ACCOUNT_KEY_PREFIX, token),
        policy: {
          version: 1,
          rules: [{ id: "key", effect: "allow", actions: actions }],
        },
        expiresAt: expiresAt,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }) + "\n",
    );
    const cli = context.convex([
      "import",
      "--append",
      "--table",
      "accountApiKeys",
      path,
    ]);
    rmSync(path);
    if (!cli.ok) throw new Error(`Seeding a scoped key failed: ${cli.output}`);

    return token;
  };
  const listed = async (token: string): Promise<string[]> => {
    const response = await mcp(
      context,
      "tools/call",
      { name: "list_agents", arguments: {} },
      { token: token },
    );
    const parsed = JSON.parse(
      toolOutcome(response).text.startsWith("{")
        ? toolOutcome(response).text
        : "{}",
    ) as { agents?: { id: string }[] };

    return (parsed.agents ?? []).map(({ id }) => id);
  };
  const unknownTask = async (taskId: string, token: string): Promise<boolean> =>
    (await mcp(context, "tasks/get", { taskId: taskId }, { token: token }))
      .error?.code === -32602;

  const hour = Date.now() + 60 * 60 * 1000;
  const stageKey = async (): Promise<string> =>
    (
      await context.account.createStageKey(
        { project: `${key}-pinned`, stage: "development" },
        { expiresInSeconds: 3600 },
      )
    ).token;
  const [runner, neighbour] = await Promise.all([stageKey(), stageKey()]);
  const seen = await listed(runner);
  assertStep(
    "a pinned key with runs:write lists its stage's agents and no other",
    seen.includes(pinnedAgent) && !seen.includes(otherAgent),
    JSON.stringify(seen),
  );
  const task = await callTool(context, pinnedAgent, "Say OK.", runner);
  const done = await pollTask(context, task.taskId, TERMINAL, runner);
  assertStep(
    "the key's task runs to the end and reads back with the key",
    done?.status === "completed",
    JSON.stringify(done),
  );
  const outside = await mcp(
    context,
    "tools/call",
    { name: "ask_agent", arguments: { agent: otherAgent, prompt: "hi" } },
    { token: runner },
  );
  assertStep(
    "the key cannot ask an agent outside its stage",
    toolOutcome(outside).isError,
    JSON.stringify(outside),
  );
  assertStep(
    "the key reads neither the account key's task nor is its own read by a neighbour",
    (await unknownTask(accountTaskId, runner)) &&
      (await unknownTask(task.taskId, neighbour)),
    `${accountTaskId} ${task.taskId}`,
  );
  const [readerSees, unpinnedSees] = await Promise.all([
    listed(mint(["agents:read", "runs:read"], true, hour)),
    listed(mint(["runs:read", "runs:write"], false, hour)),
  ]);
  assertStep(
    "a key without runs:write, or without a stage pin, lists no agent",
    readerSees.length === 0 && unpinnedSees.length === 0,
    JSON.stringify({ reader: readerSees, unpinned: unpinnedSees }),
  );
  const expired = await fetch(`${context.edgeUrl}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${mint(["runs:read", "runs:write"], true, Date.now() - 1000)}`,
    },
    signal: AbortSignal.timeout(10_000),
  });
  await expired.body?.cancel();
  assertStep(
    "an expired key gets 401 on /mcp",
    expired.status === 401,
    String(expired.status),
  );
}

/** What a tool call answered a client that reads it directly. */
function toolOutcome(response: McpResponse): {
  text: string;
  isError: boolean;
} {
  const result = response.result as Task["result"];

  return {
    text: result?.content[0]?.text ?? "",
    isError: result?.isError === true,
  };
}
