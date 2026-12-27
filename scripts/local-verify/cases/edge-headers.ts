import { assertStep, type VerifyContext } from "../harness.ts";

export async function edgeHeaders(context: VerifyContext): Promise<void> {
  const { accountId } = await context.account.getAccount();
  const asService = async (baseUrl: string): Promise<number> => {
    const response = await fetch(`${baseUrl}/v1/account`, {
      headers: {
        Authorization: `Bearer ${context.serviceSecret}`,
        "X-Account-Id": accountId,
      },
      signal: AbortSignal.timeout(10_000),
    });
    await response.body?.cancel();

    return response.status;
  };

  // `/v1/account` answers a service token 400, which it reaches only past auth.
  const direct = await asService(context.configPlaneUrl);
  assertStep(
    "the service token authenticates in-cluster",
    direct === 400,
    `status ${direct}`,
  );
  const viaEdge = await context.measure("service token via edge", () =>
    asService(context.edgeUrl),
  );
  assertStep(
    "the service token is refused through the edge",
    viaEdge === 401,
    `status ${viaEdge}`,
  );

  const mcpRpc = await fetch(`${context.edgeUrl}/v1/mcp-service/rpc`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${context.accountSecret}`,
      "Content-Type": "application/json",
    },
    body: "{}",
    signal: AbortSignal.timeout(10_000),
  });
  await mcpRpc.body?.cancel();
  assertStep(
    "an account key cannot call the internal MCP service",
    mcpRpc.status === 403,
    `status ${mcpRpc.status}`,
  );

  const unauthenticated = await fetch(`${context.edgeUrl}/v1/account`, {
    headers: { "X-Request-Id": "verify-edge-1" },
    signal: AbortSignal.timeout(10_000),
  });
  await unauthenticated.body?.cancel();
  assertStep(
    "a config-plane answer keeps the caller's request id",
    unauthenticated.headers.get("x-request-id") === "verify-edge-1",
    String(unauthenticated.headers.get("x-request-id")),
  );

  const wrongMethod = await fetch(`${context.edgeUrl}/v1/account/github`, {
    method: "PUT",
    signal: AbortSignal.timeout(10_000),
  });
  await wrongMethod.body?.cancel();
  assertStep(
    "a wrong method is a 405 naming the allowed ones",
    wrongMethod.status === 405 && wrongMethod.headers.get("allow") === "GET",
    `status ${wrongMethod.status} allow ${wrongMethod.headers.get("allow")}`,
  );

  const preflight = async (origin: string): Promise<string | null> => {
    const response = await fetch(`${context.edgeUrl}/v1/agents`, {
      method: "OPTIONS",
      headers: {
        Origin: origin,
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "authorization",
      },
      signal: AbortSignal.timeout(10_000),
    });
    await response.body?.cancel();

    return response.ok
      ? response.headers.get("Access-Control-Allow-Origin")
      : `status ${response.status}`;
  };
  const allowed = await preflight("http://localhost:3000");
  assertStep(
    "a CORS preflight from an allowed origin is answered",
    allowed === "http://localhost:3000",
    String(allowed),
  );
  const refused = await preflight("https://evil.example");
  assertStep(
    "a CORS preflight from another origin gets no allow header",
    refused === null,
    String(refused),
  );
}
