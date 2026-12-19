import { createServer } from "node:net";
import { forwardSandboxPort } from "../../../packages/broods/src/account.ts";
import {
  assertStep,
  connectMachine,
  convexResult,
  pollUntil,
  type VerifyContext,
} from "../harness.ts";
import { broodsMcpTools } from "../mcp-client.ts";

const TOKEN_HEADER = "X-Broods-Port-Token";

// A web server on a persistent reservation behind its port: private with tokens, revoked,
// woken from suspended, public on request, forwarded to localhost, and on MCP.
export async function sandboxPorts(context: VerifyContext): Promise<void> {
  const name = `ports-${context.runId}`;
  const machine = await connectMachine(context, {
    computer: false,
    name: name,
  });
  const account = context.account;
  const sandboxId = machine.sandboxId;
  const reservationKey = `ports-${context.runId}`;
  const port = await freePort();
  const root = `/tmp/broods-ports-${context.runId}`;
  let processId: string | undefined;
  try {
    const { accountId } = await account.getAccount();
    const reserved = {
      accountId: accountId,
      provider: "machine",
      reservationKey: reservationKey,
      externalId: sandboxId,
    };
    convexResult(
      context,
      "runtime:claimSandboxReservation",
      reserved,
      "the reservation is claimed",
    );
    convexResult(
      context,
      "sandbox/instances:upsert",
      {
        ...reserved,
        name: name,
        sandboxConfigId: sandboxId,
        specs: { vcpu: 1, memoryMb: 1024 },
      },
      "the instance row is written",
    );

    await account.execSandbox(
      sandboxId,
      reservationKey,
      `mkdir -p ${root} && printf served > ${root}/hello.txt`,
    );
    ({ processId } = await context.measure("start python http.server", () =>
      account.startSandboxProcess(
        sandboxId,
        reservationKey,
        `python3 -m http.server ${port} --bind 127.0.0.1 --directory ${root}`,
      ),
    ));
    const exposed = await context.measure("expose the port", () =>
      account.exposeSandboxPort(sandboxId, reservationKey, port),
    );
    const file = `${exposed.url}hello.txt`;
    const anonymous = await get(file);
    const grant = await account.createSandboxPortToken(
      sandboxId,
      reservationKey,
      port,
      { ttlSeconds: 600 },
    );
    const served = await context.measure("a request with a port token", () =>
      pollUntil(
        { initialIntervalMs: 100, maxIntervalMs: 500, timeoutMs: 15_000 },
        async () => {
          const answer = await get(file, grant.token);

          return answer.status === 200 ? answer : null;
        },
      ),
    );
    assertStep(
      "an exposed port is private: 401 without a token, 200 with one",
      exposed.public === false &&
        anonymous.status === 401 &&
        served?.body === "served",
      JSON.stringify({
        exposed: exposed,
        anonymous: anonymous,
        served: served,
      }),
    );

    const revoked = await account.revokeSandboxPortToken(
      sandboxId,
      reservationKey,
      port,
      grant.tokenId,
    );
    const afterRevoke = await get(file, grant.token);
    assertStep(
      "a new request with a revoked token is refused",
      revoked && afterRevoke.status === 401,
      JSON.stringify(afterRevoke),
    );

    convexResult(
      context,
      "sandbox/instances:setStatus",
      {
        accountId: accountId,
        reservationKey: reservationKey,
        status: "suspended",
      },
      "the instance is marked suspended",
    );
    const fresh = await account.createSandboxPortToken(
      sandboxId,
      reservationKey,
      port,
    );
    const woken = await context.measure("a request wakes the instance", () =>
      get(file, fresh.token),
    );
    const [instance] = await account.listSandboxInstances({
      sandboxId: sandboxId,
    });
    assertStep(
      "a request to a suspended instance resumes it and answers",
      woken.status === 200 &&
        woken.body === "served" &&
        instance?.status === "running",
      JSON.stringify({ woken: woken, instance: instance }),
    );

    const forward = await forwardSandboxPort(
      account,
      sandboxId,
      reservationKey,
      port,
    );
    const local = await get(`${forward.url}hello.txt`).finally(() =>
      forward.close(),
    );
    assertStep(
      "forwardSandboxPort serves the private port on localhost",
      local.status === 200 && local.body === "served",
      JSON.stringify(local),
    );

    const opened = await account.exposeSandboxPort(
      sandboxId,
      reservationKey,
      port,
      { public: true },
    );
    const open = await get(file);
    await account.unexposeSandboxPort(sandboxId, reservationKey, port);
    const closed = await get(file, fresh.token);
    assertStep(
      "public: true opens the port to anyone, unexpose closes it and its tokens",
      opened.public && open.status === 200 && closed.status === 401,
      JSON.stringify({ open: open, closed: closed }),
    );

    await mcpPorts(context, sandboxId, reservationKey, port);
  } finally {
    if (processId)
      await account
        .killSandboxProcess(sandboxId, reservationKey, processId)
        .catch((): undefined => undefined);
    await machine.stop();
  }
}

async function mcpPorts(
  context: VerifyContext,
  sandboxId: string,
  reservationKey: string,
  port: number,
): Promise<void> {
  const tools = await broodsMcpTools(context);
  const target = { sandboxId: sandboxId, reservationKey: reservationKey };
  try {
    const exposed = await tools.call("sandbox-action", {
      ...target,
      action: "port-expose",
      port: port,
    });
    const minted = await tools.call("sandbox-action", {
      ...target,
      action: "port-token-create",
      port: port,
    });
    const grant = JSON.parse(minted.text) as { token: string; url: string };
    const answer = await get(`${grant.url}hello.txt`, grant.token);
    const listed = await tools.call("sandbox-action", {
      ...target,
      action: "port-list",
    });
    assertStep(
      "MCP exposes the port, mints a token that opens it, and lists it",
      !exposed.isError &&
        answer.status === 200 &&
        listed.text.includes(`"port":${port}`),
      `${exposed.text} ${answer.status} ${listed.text}`,
    );
  } finally {
    await tools.close();
  }
}

async function get(
  url: string,
  token?: string,
): Promise<{ status: number; body: string }> {
  const response = await fetch(url, {
    headers: token ? { [TOKEN_HEADER]: token } : {},
    signal: AbortSignal.timeout(30_000),
  });

  return { status: response.status, body: await response.text() };
}

// A port nothing listens on now, so the case never meets another stack's server.
async function freePort(): Promise<number> {
  return await new Promise((resolve, reject): void => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", (): void => {
      const address = server.address();
      server.close((): void =>
        resolve(typeof address === "object" && address ? address.port : 0),
      );
    });
  });
}
