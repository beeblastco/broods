import type { Page, WebSocketRoute } from "@playwright/test";
import type {
  ObservabilityLogEntry,
  ObservabilityClientMessage,
  ObservabilitySpanRow,
} from "../../../../packages/broods/src/observability-contracts";

export const TRACE_NOT_FOUND = "Trace not found in this stage.";
export const NOW_MS = Date.parse("2026-09-15T10:00:00Z");

const LOOKUP_MS = 300;

export async function answerObservabilitySocket(
  page: Page,
  streams: {
    logs?: ObservabilityLogEntry[];
    traces?: ObservabilitySpanRow[];
    /** Outside the listed history: only a fetch by trace id answers with them. */
    byId?: ObservabilitySpanRow[];
    /** Runs still going: only the live relay carries them. */
    live?: ObservabilitySpanRow[];
    /** The page after the listed history. */
    older?: ObservabilitySpanRow[];
    /** The first lookup by id gets no answer. */
    stallLookup?: boolean;
  },
): Promise<(entry: ObservabilityLogEntry | ObservabilitySpanRow) => void> {
  const sockets: WebSocketRoute[] = [];
  let stalled = streams.stallLookup ?? false;
  await page.clock.setFixedTime(NOW_MS);
  await page.routeWebSocket(/\/observability\/ws$/, (socket) => {
    sockets.push(socket);
    socket.onMessage((raw) => {
      const message = JSON.parse(String(raw)) as ObservabilityClientMessage;
      if (message.type === "fetchTrace") {
        if (stalled) {
          stalled = false;

          return;
        }
        const spans = streams.byId?.filter(
          (span) => span.traceId === message.traceId,
        );
        // As slow as Tempo: the panel renders while it waits.
        setTimeout((): void => {
          socket.send(
            JSON.stringify({
              type: "backfill",
              stream: "traces",
              entries: spans ?? [],
              ...(spans?.length ? {} : { error: TRACE_NOT_FOUND }),
            }),
          );
        }, LOOKUP_MS);
      }
      if (message.type !== "subscribe") return;
      if (message.historyOnly) {
        socket.send(
          JSON.stringify({
            type: "backfill",
            stream: message.stream,
            range: message.range,
            entries: streams.older ?? [],
          }),
        );

        return;
      }
      socket.send(JSON.stringify({ type: "ready" }));
      if (message.stream === "traces") {
        for (const entry of streams.live ?? []) {
          socket.send(JSON.stringify({ type: "span", entry: entry }));
        }
      }
      socket.send(
        JSON.stringify({
          type: "backfill",
          stream: message.stream,
          range: message.range,
          ...(streams.older && message.range
            ? { nextTo: message.range.to - 1 }
            : {}),
          entries:
            (message.stream === "logs" ? streams.logs : streams.traces) ?? [],
        }),
      );
    });
  });

  // Sends one live row to every open socket.
  return (entry): void => {
    const type = "spanId" in entry ? "span" : "log";
    for (const socket of sockets) {
      socket.send(JSON.stringify({ type: type, entry: entry }));
    }
  };
}
