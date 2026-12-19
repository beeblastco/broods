import { createServer } from "node:net";
import {
  assertStep,
  connectMachine,
  convexResult,
  pollUntil,
  type VerifyContext,
} from "../harness.ts";
import { broodsMcpTools } from "../mcp-client.ts";

const TOKEN_HEADER = "X-Broods-Port-Token";
const FLAPPY = "sh -c 'echo up; exit 1'";

// config.services on a machine: a crash-looping service restarts with a count, an ingress
// service answers on its port, and both run again after a suspend that lost their processes.
export async function sandboxServices(context: VerifyContext): Promise<void> {
  const name = `services-${context.runId}`;
  const account = context.account;
  const port = await freePort();
  const { sandboxId } = await account.createSandbox({
    name: name,
    config: {
      provider: "machine",
      permissionMode: "bypass",
      network: { mode: "allow-all" },
      services: [
        { name: "flappy", command: FLAPPY },
        {
          name: "web",
          command: `exec python3 -m http.server ${port} --bind 127.0.0.1`,
          cwd: "/tmp",
          port: port,
          ingress: true,
        },
      ],
    },
  });
  const machine = await connectMachine(context, {
    computer: false,
    name: name,
    sandboxId: sandboxId,
  });
  const reservationKey = `services-${context.runId}`;
  const dir = `/tmp/broods-services/${sandboxId}`;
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
    // What core's control plane writes for a sandbox whose services have ingress.
    convexResult(
      context,
      "sandbox/instances:upsert",
      {
        ...reserved,
        name: name,
        sandboxConfigId: sandboxId,
        specs: { vcpu: 1, memoryMb: 1024 },
        ingressPorts: [port],
      },
      "the instance row is written with the ingress port",
    );

    await context.measure("a command starts the services", () =>
      account.execSandbox(sandboxId, reservationKey, "true"),
    );
    await Bun.sleep(5_000);
    const first = await account.getSandboxServices(sandboxId, reservationKey);
    const flappy = first.find((service) => service.name === "flappy");
    console.log(`  services after 5 s: ${JSON.stringify(first)}`);
    assertStep(
      "after 5 s the exiting service shows a restart count above 0",
      (flappy?.restarts ?? 0) > 0 &&
        first.some((s) => s.name === "web" && s.state === "running"),
      JSON.stringify(first),
    );

    const ports = await account.listSandboxPorts(sandboxId, reservationKey);
    const exposed = ports.find((entry) => entry.port === port);
    const grant = await account.createSandboxPortToken(
      sandboxId,
      reservationKey,
      port,
    );
    const anonymous = exposed ? await get(exposed.url) : null;
    const served = exposed
      ? await untilOk(() => get(exposed.url, grant.token))
      : null;
    assertStep(
      "the ingress service's port is exposed privately and answers with a port token",
      exposed?.public === false && anonymous?.status === 401 && served === 200,
      JSON.stringify({ ports: ports, anonymous: anonymous, served: served }),
    );

    // A suspend that drops processes, as a stop or a cold boot does.
    const killed = await account.execSandbox(
      sandboxId,
      reservationKey,
      [
        `for f in ${dir}/*.sup; do read -r p b h < "$f"; kill -KILL -"$p"; done`,
        "sleep 0.3",
        `for f in ${dir}/*.sup; do read -r p b h < "$f"; kill -0 "$p" 2>/dev/null && echo alive; done`,
        "echo killed",
      ].join("\n"),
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
    assertStep(
      "suspending drops every supervisor",
      killed.stdout.includes("killed") && !killed.stdout.includes("alive"),
      JSON.stringify(killed),
    );

    const woken = exposed
      ? await context.measure("a port request resumes the instance", () =>
          untilOk(() => get(exposed.url, grant.token)),
        )
      : null;
    await Bun.sleep(2_500);
    const after = await account.getSandboxServices(sandboxId, reservationKey);
    const [instance] = await account.listSandboxInstances({
      sandboxId: sandboxId,
    });
    console.log(`  services after resume: ${JSON.stringify(after)}`);
    assertStep(
      "after resume both services run again and the exiting one restarts",
      woken === 200 &&
        instance?.status === "running" &&
        after.every((service) => service.state !== "stopped") &&
        (after.find((s) => s.name === "flappy")?.restarts ?? 0) > 0,
      JSON.stringify({ woken: woken, instance: instance, after: after }),
    );

    const tools = await broodsMcpTools(context);
    try {
      const listed = await tools.call("sandbox-action", {
        action: "services",
        sandboxId: sandboxId,
        reservationKey: reservationKey,
      });
      assertStep(
        "MCP sandbox-action services lists both services",
        !listed.isError &&
          listed.text.includes('"name":"flappy"') &&
          listed.text.includes('"name":"web"'),
        listed.text,
      );
    } finally {
      await tools.close();
    }
  } finally {
    // The supervisors run on this host: stop them with the case.
    await account
      .execSandbox(
        sandboxId,
        reservationKey,
        `for f in ${dir}/*.sup; do read -r p b h < "$f"; kill -KILL -"$p"; done; rm -rf ${dir}`,
      )
      .catch((): undefined => undefined);
    await machine.stop();
  }
}

async function untilOk(
  request: () => Promise<{ status: number }>,
): Promise<number | null> {
  return await pollUntil(
    { initialIntervalMs: 100, maxIntervalMs: 500, timeoutMs: 15_000 },
    async (): Promise<number | null> => {
      const answer = await request();

      return answer.status === 200 ? 200 : null;
    },
  );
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
