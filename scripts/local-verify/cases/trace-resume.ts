import type {
  ObservabilityServerMessage,
  ObservabilitySpanRow,
  ObservabilitySubscribeMessage,
} from "../../../packages/broods/src/observability-contracts.ts";
import { BroodsSyncClient } from "../../../packages/broods/src/sync.ts";
import { webSocketSubprotocols } from "../../../packages/broods/src/websocket.ts";
import { sealStageSessionTicket } from "../../../packages/convex/model/stageSessionTicket.ts";
import { assertStep, type VerifyContext } from "../harness.ts";

const GATEWAY = new URL(
  "../../../apps/gateway/tests/helpers/fake-stream-gateway.ts",
  import.meta.url,
).pathname;
const HISTORY_TRACE = "a".repeat(32);
const LIVE_TRACES = ["live-1", "live-2", "live-3", "live-4", "live-5"];
const READ_TIMEOUT_MS = 10_000;

interface Reading {
  history: string[];
  live: { cursor: string | undefined; traceId: string }[];
}

// A list reopened in the dashboard sends `afterSeq` with `backfill`. The stack has no NATS or
// Tempo, and a new NATS stream honors no cursor for 30 minutes, so this gateway has stand-ins.
export async function traceResume(context: VerifyContext): Promise<void> {
  const project = `resume-${context.runId}`;
  const { deployment } = await context.measure("deploy stage", () =>
    new BroodsSyncClient({
      baseUrl: context.edgeUrl,
      token: context.accountSecret,
    }).putManifest(
      {
        version: 1,
        project: project,
        stage: "development",
        resources: [
          {
            kind: "agent",
            name: "chat",
            config: { model: context.model.model, agent: { system: "OK" } },
          },
        ],
      },
      true,
    ),
  );
  assertStep(
    "the deploy returned its endpoint",
    deployment != null,
    "no deployment",
  );
  const ticket = await sealStageSessionTicket(
    {
      accountId: deployment.accountId,
      endpointId: deployment.endpointId,
      projectId: project,
      projectSlug: deployment.projectSlug,
      stageId: deployment.stageSlug,
      stageSlug: deployment.stageSlug,
      expiresAt: Date.now() + 15 * 60_000,
    },
    context.stageTicketSecret,
  );

  const gateway = Bun.spawn(["bun", GATEWAY, HISTORY_TRACE, ...LIVE_TRACES], {
    env: {
      ...process.env,
      BROODS_CORE_URL: context.edgeUrl,
      DEPLOYMENT_ENVIRONMENT: "verify",
      TERMINAL_TICKET_SECRET: "x".repeat(32),
    },
    stdout: "pipe",
    stderr: "inherit",
  });
  try {
    const { value } = await gateway.stdout.getReader().read();
    const port = new TextDecoder().decode(value).trim();
    const url = `ws://127.0.0.1:${port}/v1/projects/${deployment.projectSlug}/stages/${deployment.stageSlug}/observability/ws`;
    const first = await context.measure("open a trace list", () =>
      readTraces(url, ticket),
    );
    assertStep(
      "a first open gets history and every live row",
      first.history.join() === HISTORY_TRACE &&
        first.live.map((row) => row.traceId).join() === LIVE_TRACES.join(),
      JSON.stringify(first),
    );
    const reopened = await context.measure("reopen the trace list", () =>
      readTraces(url, ticket, first.live[2]?.cursor),
    );
    assertStep(
      "a reopen after the third row gets history and only the rows after it",
      reopened.history.join() === HISTORY_TRACE &&
        reopened.live.map((row) => row.traceId).join() === "live-4,live-5",
      JSON.stringify(reopened),
    );
  } finally {
    gateway.kill();
    await gateway.exited;
  }
}

// Reads until history ended and the last live row came: rows come in order, so a replay shows.
function readTraces(
  url: string,
  ticket: string,
  afterSeq?: string,
): Promise<Reading> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, webSocketSubprotocols(ticket));
    const reading: Reading = { history: [], live: [] };
    let historyEnded = false;
    const fail = (reason: string): void => {
      clearTimeout(timer);
      socket.close();
      reject(new Error(`${reason}: ${JSON.stringify(reading)}`));
    };
    const timer = setTimeout(
      (): void => fail("the trace list did not finish loading"),
      READ_TIMEOUT_MS,
    );
    socket.onopen = (): void => {
      const subscribe: ObservabilitySubscribeMessage = {
        type: "subscribe",
        stream: "traces",
        backfill: 5,
        ...(afterSeq ? { afterSeq: afterSeq } : {}),
      };
      socket.send(JSON.stringify(subscribe));
    };
    socket.onerror = (): void => fail("the gateway refused the socket");
    socket.onmessage = (event: MessageEvent): void => {
      const message = JSON.parse(
        String(event.data),
      ) as ObservabilityServerMessage;
      if (message.type === "error") return fail(message.error);
      if (message.type === "backfill") {
        if (message.error) return fail(message.error);
        for (const row of message.entries as ObservabilitySpanRow[])
          reading.history.push(row.traceId);
        historyEnded = !message.more;
      }
      if (message.type === "span")
        reading.live.push({
          cursor: message.seq,
          traceId: message.entry.traceId,
        });
      if (!historyEnded || reading.live.at(-1)?.traceId !== LIVE_TRACES.at(-1))
        return;
      clearTimeout(timer);
      socket.close();
      resolve(reading);
    };
  });
}
