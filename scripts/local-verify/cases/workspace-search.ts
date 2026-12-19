import { BroodsAccountApiError } from "../../../packages/broods/src/account.ts";
import { broodsCli } from "../cli.ts";
import {
  MODEL_KEY_HINT,
  assertStep,
  convexResult,
  pollUntil,
  runToTerminal,
  type VerifyContext,
} from "../harness.ts";
import { broodsMcpTools } from "../mcp-client.ts";

// Words of one meaning share a dimension, so a query finds a synonym it never spells.
const MEANINGS = [
  ["car", "cars", "automobile", "vehicle", "tires"],
  ["dog", "dogs", "puppy", "canine"],
  ["invoice", "payment", "money", "cash"],
];
const DIMENSIONS = 64;
const FOUND_WITHIN_MS = 15_000;
// An idle chain waits 2, 4, 8 then 16 s: past this, it has backed off.
const BACKED_OFF_MS = 16_000;

// BR-42: files written to a workspace's indexed folders are found by words and by meaning within
// seconds, on the API, SDK, CLI and MCP; other folders and changes since are kept out.
export async function workspaceSearch(context: VerifyContext): Promise<void> {
  const account = context.account;
  const { workspaceId } = await account.createWorkspace({
    name: `search-${context.runId}`,
    config: { storage: { provider: "s3" }, search: { folders: ["docs"] } },
  });
  const plain = await account.createWorkspace({
    name: `search-off-${context.runId}`,
  });
  const embeddings = embeddingServer(context.identityProviderPort);
  try {
    const write = (path: string, text: string): Promise<unknown> =>
      account.writeWorkspaceFile(workspaceId, path, text);
    const paths = async (
      query: string,
      mode: "text" | "vector" = "text",
    ): Promise<string[]> =>
      (
        await account.searchWorkspace(workspaceId, query, { mode: mode })
      ).results.map((hit): string => `${hit.path}:${hit.line}`);
    const waitFor = async (
      step: string,
      ok: () => Promise<boolean>,
    ): Promise<void> => {
      const started = Date.now();
      const found = await context.measure(step, () =>
        pollUntil(
          {
            initialIntervalMs: 250,
            maxIntervalMs: 500,
            timeoutMs: FOUND_WITHIN_MS,
          },
          async (): Promise<true | null> => ((await ok()) ? true : null),
        ),
      );
      assertStep(step, found === true, `not within ${Date.now() - started} ms`);
    };

    await write("docs/zoo.md", "# Zoo\n\nThe zebras graze at noon.\n");
    await write("other/zoo.md", "zebras outside the indexed folder\n");
    await waitFor(
      "a file in an indexed folder is found by its words",
      async () => (await paths("zebras")).includes("docs/zoo.md:1"),
    );
    assertStep(
      "a file outside the indexed folders is not",
      !(await paths("zebras")).some((hit) => hit.startsWith("other/")),
      JSON.stringify(await paths("zebras")),
    );

    await write("docs/zoo.md", "# Zoo\n\nThe giraffes graze at noon.\n");
    await waitFor("a changed file is found by its new words", async () =>
      (await paths("giraffes")).includes("docs/zoo.md:1"),
    );
    assertStep(
      "and no longer by its old ones",
      (await paths("zebras")).length === 0,
      JSON.stringify(await paths("zebras")),
    );

    const cli = await broodsCli(context, [
      "workspace",
      "search",
      workspaceId,
      "giraffes",
      "--output",
      "text",
    ]);
    const tools = await broodsMcpTools(context);
    try {
      const mcp = await tools.call("workspace-files", {
        action: "search",
        workspaceId: workspaceId,
        query: "giraffes",
      });
      assertStep(
        "the CLI and MCP search the same index",
        cli.stdout.includes("docs/zoo.md:3") &&
          mcp.text.includes("docs/zoo.md"),
        `${cli.stdout} ${cli.stderr} ${mcp.text}`,
      );
    } finally {
      await tools.close();
    }

    const off = await account
      .searchWorkspace(plain.workspaceId, "giraffes")
      .catch((error: unknown) => error);
    assertStep(
      "a workspace without config.search answers 409",
      off instanceof BroodsAccountApiError && off.status === 409,
      String(off),
    );

    context.convex(["env", "set", "BROODS_EMBEDDING_URL", embeddings.url]);
    context.convex(["env", "set", "BROODS_EMBEDDING_MODEL", "fake-meaning"]);
    await account.updateWorkspace(workspaceId, {
      config: {
        storage: { provider: "s3" },
        search: { folders: ["docs"], vectors: true },
      },
    });
    await write("docs/garage.md", "Notes\nMy car needs new tires.\n");
    await waitFor(
      "a file is found by meaning, words it never spells",
      async () =>
        (await paths("automobile", "vector").catch(() => []))[0] ===
        "docs/garage.md:1",
    );
    assertStep(
      "a text search for the same word finds nothing",
      (await paths("automobile")).length === 0,
      JSON.stringify(await paths("automobile")),
    );
    assertStep(
      "the model was called only with the deployment's model",
      embeddings.models.size === 1 && embeddings.models.has("fake-meaning"),
      JSON.stringify([...embeddings.models]),
    );

    await agentSearches(context, workspaceId);

    await account.deleteWorkspaceFiles(workspaceId, ["docs/garage.md"]);
    await waitFor(
      "a deleted file leaves the index",
      async () => (await paths("tires")).length === 0,
    );

    await quietIndex(context, workspaceId, plain.workspaceId);
    await write("docs/late.md", "The okapis arrived late.\n");
    await waitFor(
      "after a quiet spell, a search that finds the index behind catches it up at once",
      async () => (await paths("okapis")).includes("docs/late.md:1"),
    );
  } finally {
    context.convex(["env", "remove", "BROODS_EMBEDDING_URL"]);
    context.convex(["env", "remove", "BROODS_EMBEDDING_MODEL"]);
    await embeddings.stop();
    await account.deleteWorkspace(workspaceId, { purge: true });
    await account.deleteWorkspace(plain.workspaceId, { purge: true });
  }
}

// The workspace_search tool answers the run the same path:line, by meaning.
async function agentSearches(
  context: VerifyContext,
  workspaceId: string,
): Promise<void> {
  if (!context.hasModelKey) {
    console.log(`  skip the workspace_search tool call (${MODEL_KEY_HINT})`);

    return;
  }
  const key = `search-tool-${context.runId}`;
  const { agentId } = await context.account.createAgent({
    name: key,
    config: {
      ...context.model,
      agent: {
        system:
          "When asked, call workspace_search with mode vector and the query you are given. Each result line reads path:line: text. Reply with only the path:line of the first result, such as dir/file.md:3, and nothing else.",
      },
      workspaces: [{ name: "notes", workspaceId: workspaceId, sandbox: null }],
    },
  });
  const status = await context.measure("workspace_search tool run", () =>
    runToTerminal(context, {
      agentId: agentId,
      conversationKey: key,
      eventId: key,
      text: "Search for: automobile",
    }),
  );
  const reply = JSON.stringify(status.response ?? "");
  assertStep(
    "an agent's workspace_search call finds the file by meaning as path:line",
    status.status === "completed" && reply.includes("docs/garage.md:1"),
    reply,
  );
  await context.account.deleteAgent(agentId);
}

// With nothing changing the chain backs off; a workspace without search has no chain at all.
async function quietIndex(
  context: VerifyContext,
  workspaceId: string,
  plainId: string,
): Promise<void> {
  const state = (id: string): { tick?: string } | null =>
    convexResult(
      context,
      "workspace/search:state",
      { workspaceId: id },
      "read the search state",
    );
  const idleMs = (): number => {
    const tick = state(workspaceId)?.tick;
    const row = context
      .convex([
        "data",
        "_scheduled_functions",
        "--limit",
        "200",
        "--format",
        "jsonl",
      ])
      .output.split("\n")
      .find((line) => tick !== undefined && line.includes(tick));
    const args = row
      ? (JSON.parse(row) as { args: { idleMs?: number }[] }).args[0]
      : undefined;

    return args?.idleMs ?? 0;
  };
  const backedOff = await context.measure("the idle index backs off", () =>
    pollUntil(
      { initialIntervalMs: 2_000, maxIntervalMs: 4_000, timeoutMs: 60_000 },
      async (): Promise<true | null> =>
        idleMs() >= BACKED_OFF_MS ? true : null,
    ),
  );
  assertStep(
    "an idle index checks less and less often, and a workspace without search is never checked",
    backedOff === true && state(plainId) === null,
    `idleMs ${idleMs()}`,
  );
}

// An OpenAI-compatible `/embeddings` the backend reaches at host.docker.internal. The host lets
// the backend reach only the stack's port block: this borrows the SSO case's idle port.
function embeddingServer(port: number): {
  url: string;
  models: Set<string>;
  stop: () => Promise<void>;
} {
  const models = new Set<string>();
  const server = Bun.serve({
    port: port,
    hostname: "0.0.0.0",
    fetch: async (request: Request): Promise<Response> => {
      const body = (await request.json()) as { model: string; input: string[] };
      models.add(body.model);

      return Response.json({
        data: body.input.map((text, index) => ({
          index: index,
          embedding: meaning(text),
        })),
      });
    },
  });

  return {
    url: `http://host.docker.internal:${server.port}`,
    models: models,
    stop: async (): Promise<void> => {
      await server.stop(true);
    },
  };
}

function meaning(text: string): number[] {
  const vector = Array.from({ length: DIMENSIONS }, () => 0);
  for (const word of text.toLowerCase().match(/[a-z]+/g) ?? []) {
    const group = MEANINGS.findIndex((words) => words.includes(word));
    const dimension =
      group >= 0
        ? group
        : MEANINGS.length +
          ((word.length * 31 + word.charCodeAt(0)) %
            (DIMENSIONS - MEANINGS.length));
    vector[dimension]! += 1;
  }
  const norm = Math.hypot(...vector) || 1;

  return vector.map((value) => value / norm);
}
