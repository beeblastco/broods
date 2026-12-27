// Run by scripts/local-verify/cases/trace-resume.ts: the gateway from its environment, with
// stand-ins for NATS and Tempo. Prints its port.
import type { ObservabilitySpanRow } from "../../../../packages/broods/src/observability-contracts.ts";
import type { NatsConnection } from "../../../core/src/shared/nats.ts";
import {
  createGateway,
  gatewayConfigFromEnv,
  type GatewayData,
} from "../../src/main.ts";

const [historyTrace, ...liveTraces] = process.argv.slice(2);
const startedAt = Date.now();
let scopeTags: string[][] = [];

const tempo = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (request): Response => {
    const tags = new URL(request.url).searchParams.get("tags");
    const summary = {
      traceID: historyTrace,
      startTimeUnixNano: `${startedAt}000000`,
    };
    if (tags === null) return Response.json(tempoTrace(summary));
    scopeTags = tags.split(" ").map((tag) => tag.split("="));

    return Response.json({ traces: [summary] });
  },
});
process.env.TEMPO_URL = `http://127.0.0.1:${tempo.port}`;

const gateway = createGateway({
  ...gatewayConfigFromEnv(),
  natsConnection: async (): Promise<NatsConnection> =>
    fakeNats() as unknown as NatsConnection,
});
const server = Bun.serve<GatewayData>({
  hostname: "127.0.0.1",
  port: 0,
  fetch: gateway.fetch,
  websocket: gateway.websocket,
});
console.log(server.port);

// One stream, old enough that the gateway honors a cursor from it.
function fakeNats(): object {
  const stream = {
    created: new Date(0).toISOString(),
    state: { first_seq: 1, last_seq: liveTraces.length },
  };

  return {
    jetstreamManager: async (): Promise<object> => ({
      streams: {
        info: async (): Promise<object> => stream,
        update: async (): Promise<void> => {},
      },
    }),
    jetstream: (): object => ({
      consumers: {
        get: async (
          _stream: string,
          { opt_start_seq: start = 1 }: { opt_start_seq?: number },
        ): Promise<object> => ({
          consume: async (): Promise<object> => ({
            stop: (): void => {},
            [Symbol.asyncIterator]: () => liveRows(start),
          }),
          info: async (): Promise<object> => ({
            delivered: { stream_seq: start - 1 },
            num_pending: liveTraces.length - (start - 1),
          }),
        }),
      },
    }),
  };
}

async function* liveRows(start: number): AsyncGenerator<{
  data: Uint8Array;
  info: { pending: number };
  seq: number;
}> {
  for (const [index, traceId] of liveTraces.entries()) {
    if (index + 1 < start) continue;
    const row: ObservabilitySpanRow = {
      traceId: traceId,
      spanId: "live-span",
      name: "agent.task",
      kind: "task",
      startTimeMs: startedAt,
      endTimeMs: startedAt,
      durationMs: 0,
      status: "ok",
      attributes: {},
    };
    yield {
      seq: index + 1,
      info: { pending: liveTraces.length - (index + 1) },
      data: new TextEncoder().encode(JSON.stringify(row)),
    };
  }
}

// The gateway drops a span outside the stage it asked for, so this one carries the search's tags.
function tempoTrace(summary: { startTimeUnixNano: string }): object {
  const span = {
    traceId: historyTrace,
    spanId: "history-span",
    name: "agent.task",
    startTimeUnixNano: summary.startTimeUnixNano,
    endTimeUnixNano: summary.startTimeUnixNano,
    attributes: scopeTags.map(([key, value]) => ({
      key: key,
      value: { stringValue: JSON.parse(value) },
    })),
  };

  return { batches: [{ scopeSpans: [{ spans: [span] }] }] };
}
