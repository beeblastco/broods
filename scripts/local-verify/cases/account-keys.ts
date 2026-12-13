import { broodsCli } from "../cli.ts";
import { assertStep, pollUntil, type VerifyContext } from "../harness.ts";
import { broodsMcpTools } from "../mcp-client.ts";

// Scoped keys on the agent interfaces: mint over the API, list with hint and last use, revoke.
export async function accountKeys(context: VerifyContext): Promise<void> {
  const status = async (
    method: string,
    path: string,
    bearer: string,
    body?: object,
  ): Promise<number> => {
    const response = await fetch(`${context.edgeUrl}${path}`, {
      method: method,
      headers: {
        Authorization: `Bearer ${bearer}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10_000),
    });
    await response.body?.cancel();

    return response.status;
  };

  const key = await context.account.createKey({
    actions: ["agents:read"],
    expiresInSeconds: 3600,
    name: `reader-${context.runId}`,
  });
  const read = await status("GET", "/v1/agents", key.token);
  assertStep(
    "a key minted over the API reads what its actions allow",
    key.token.startsWith("bask_") && read === 200,
    `status ${read}`,
  );

  const listed = await pollUntil(
    { initialIntervalMs: 200, maxIntervalMs: 1_000, timeoutMs: 15_000 },
    async () =>
      (await context.account.listKeys()).find(
        (row) => row.keyId === key.keyId && row.lastUsedAt !== null,
      ) ?? null,
  );
  assertStep(
    "the list shows the key's hint and when it was last used",
    listed?.keyHint === key.keyHint,
    JSON.stringify(listed),
  );

  const cli = await broodsCli(context, ["keys", "list"]);
  const tools = await broodsMcpTools(context);
  try {
    const mcp = await tools.call("account-key", { action: "list" });
    assertStep(
      "broods keys list and the account-key MCP tool list it too",
      cli.status === 0 &&
        cli.stdout.includes(key.keyId) &&
        !mcp.isError &&
        mcp.text.includes(key.keyId),
      `${cli.stderr} ${mcp.text.slice(0, 200)}`,
    );
  } finally {
    await tools.close();
  }

  const wider = await status("POST", "/v1/account/keys", key.token, {
    actions: ["agents:write"],
    expiresInSeconds: 60,
  });
  assertStep(
    "a scoped key cannot mint another key",
    wider === 403,
    `status ${wider}`,
  );

  const revoked = await context.account.revokeKey(key.keyId);
  const after = await status("GET", "/v1/agents", key.token);
  assertStep(
    "a revoked key gets 401 at once",
    revoked && after === 401,
    `revoked ${revoked}, status ${after}`,
  );
}
