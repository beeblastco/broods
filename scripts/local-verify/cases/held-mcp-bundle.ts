import { createHash } from "node:crypto";
import type { CliManifest } from "../../../packages/broods/src/contracts.ts";
import { BroodsSyncClient } from "../../../packages/broods/src/sync.ts";
import { assertStep, convexResult, type VerifyContext } from "../harness.ts";

const BUNDLE = `export default () => new Response("${"x".repeat(200_000)}")`;

// The stack has no bundles bucket, so the row is given its bundle as `putMcpBundle` leaves it.
export async function heldMcpBundle(context: VerifyContext): Promise<void> {
  const project = `held-mcp-${context.runId}`;
  const puts: Array<{ bytes: number; status: number }> = [];
  const client = new BroodsSyncClient({
    baseUrl: context.edgeUrl,
    token: context.accountSecret,
    fetch: Object.assign(
      async (
        input: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1],
      ): Promise<Response> => {
        const response = await fetch(input, init);
        if (init?.method === "PUT") {
          puts.push({
            bytes: (init.body as string).length,
            status: response.status,
          });
        }

        return response;
      },
      { preconnect: fetch.preconnect },
    ),
  });
  const manifest = (config: Record<string, unknown>): CliManifest => ({
    version: 1,
    project: project,
    stage: "development",
    resources: [{ kind: "mcp", name: "search", config: config }],
  });
  const { accountId } = convexResult<{ accountId: string }>(
    context,
    "cli/sync:resolveCliAuth",
    {
      tokenHash: sha(context.accountSecret),
      keyKind: "account",
      project: project,
      stage: "development",
    },
    "the account behind the secret is read",
  );
  const synced = await client.putManifest(
    manifest({ url: "https://example.com/mcp" }),
    true,
  );
  const serverId = synced.ids.mcp.search ?? "";
  convexResult(
    context,
    "account/mcp:update",
    {
      accountId: accountId,
      serverId: serverId,
      transport: "hosted",
      bundleStorageKey: `account-mcp/${accountId}/bundles/${sha(BUNDLE)}.mjs`,
      sha256: sha(BUNDLE),
      workersCompatible: true,
    },
    "the row holds a bundle",
  );
  puts.length = 0;

  await context.measure("sync an unchanged hosted MCP server", () =>
    client.putManifest(manifest({ bundle: BUNDLE, sha256: sha(BUNDLE) }), true),
  );
  assertStep(
    "a bundle the stage holds is not sent again",
    puts.length === 1 && puts[0]!.status === 200 && puts[0]!.bytes < 1_000,
    JSON.stringify(puts),
  );

  const unheld = await client
    .putManifest(manifest({ sha256: sha("another bundle") }), true)
    .then(
      (): string => "synced",
      (error: unknown): string => String(error),
    );
  const row = await context.account.getMcp(serverId);
  assertStep(
    "a sync naming a bundle the stage does not hold is refused and changes nothing",
    unheld.includes("409") && row?.sha256 === sha(BUNDLE),
    `${unheld}; ${JSON.stringify(row)}`,
  );
}

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
