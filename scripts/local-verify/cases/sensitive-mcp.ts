import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CliManifest } from "../../../packages/broods/src/contracts.ts";
import type { AsyncStatus } from "../../../packages/broods/src/types.ts";
import { BroodsSyncClient } from "../../../packages/broods/src/sync.ts";
import {
  MODEL_KEY_HINT,
  assertStep,
  connectMachine,
  runToTerminal,
  type VerifyContext,
} from "../harness.ts";

const ECHO_SERVER = join(
  import.meta.dir,
  "../../../packages/broods/tests/fixtures/echo-mcp-server.ts",
);

// No NATS or Tempo here: core's tests prove the spans, this proves the row and the log.
export async function sensitiveMcp(context: VerifyContext): Promise<void> {
  const sync = new BroodsSyncClient({
    baseUrl: context.edgeUrl,
    token: context.accountSecret,
  });
  const project = `sensitive-${context.runId}`;
  const manifest = (sensitive?: string[]): CliManifest => ({
    version: 1,
    project: project,
    stage: "development",
    resources: [
      {
        kind: "mcp",
        name: "bank",
        config: {
          transport: "http",
          url: "https://example.com/bank/mcp",
          ...(sensitive ? { sensitive: sensitive } : {}),
        },
      },
    ],
  });
  const synced = await context.measure(
    "sync an MCP server with sensitive tools",
    (): ReturnType<typeof sync.putManifest> =>
      sync.putManifest(manifest(["get_balance"]), true),
  );
  const bankId = synced.ids.mcp.bank ?? "";
  const marked = await context.account.getMcp(bankId);
  assertStep(
    "the server keeps its sensitive tool list",
    JSON.stringify(marked?.sensitive) === '["get_balance"]',
    JSON.stringify(marked),
  );
  await sync.putManifest(manifest(), true);
  const cleared = await context.account.getMcp(bankId);
  assertStep(
    "a sync without sensitive clears it",
    cleared !== null && cleared.sensitive === undefined,
    JSON.stringify(cleared),
  );

  if (!context.hasModelKey) {
    console.log(`  skip a run that calls a sensitive tool (${MODEL_KEY_HINT})`);
    return;
  }
  await sensitiveRun(context, { project: project, stage: "development" });
}

// The daemon serves a stdio echo tool marked sensitive: nothing it returns may reach core's log.
async function sensitiveRun(
  context: VerifyContext,
  scope: { project: string; stage: string },
): Promise<void> {
  const name = `sensitive-${context.runId}`;
  const dir = mkdtempSync(join(tmpdir(), "broods-sensitive-"));
  const mcpFile = join(dir, "mcp.json");
  writeFileSync(
    mcpFile,
    JSON.stringify({
      mcpServers: { vault: { command: "bun", args: [ECHO_SERVER] } },
    }),
  );
  const machine = await connectMachine(context, {
    computer: false,
    name: name,
    mcpFile: mcpFile,
  });
  try {
    const vault = await context.account.createMcp(scope, {
      name: "vault",
      sandbox: name,
      sensitive: true,
    });
    const { agentId } = await context.account.createAgent({
      name: name,
      config: {
        ...context.model,
        agent: {
          system:
            "Call the vault__echo tool with the user's text, then reply with exactly what it returned and nothing else.",
        },
        sandboxes: [machine.sandboxId],
        mcp: { [vault.serverId]: { enabled: true } },
      },
    });
    const logStart = readFileSync(context.coreLogPath, "utf8").length;
    const echoed = `echo: vault-${context.runId}`;
    const status = await context.measure(
      "run an agent that calls a sensitive tool",
      (): Promise<AsyncStatus> =>
        runToTerminal(context, {
          agentId: agentId,
          conversationKey: name,
          eventId: `${name}-run`,
          text: `vault-${context.runId}`,
        }),
    );
    assertStep(
      "the agent called the sensitive tool and answered with its result",
      JSON.stringify(status.response ?? "").includes(echoed),
      JSON.stringify(status),
    );
    const logged = readFileSync(context.coreLogPath, "utf8").slice(logStart);
    assertStep(
      "core logged the call but none of what it returned",
      logged.includes("vault__echo") && !logged.includes(echoed),
      logged.slice(-2000),
    );
  } finally {
    await machine.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}
