import type { NatsConnection } from "nats";

export const CHECK_TIMEOUT_MS = 2_000;

export type CheckState = "down" | "ok";

export type Checks = Record<string, CheckState>;

export interface Readiness {
  checks: Checks;
  status: "degraded" | "ok";
}

// `/readyz`: 503 unless every check is ok. `/healthz` stays the bare liveness probe.
export function readinessResponse(checks: Checks): Response {
  const ok = Object.values(checks).every((state): boolean => state === "ok");
  const body: Readiness = { checks: checks, status: ok ? "ok" : "degraded" };

  return Response.json(body, { status: ok ? 200 : 503 });
}

// A flush is a server round trip, so a connection stuck reconnecting reads as down.
export function checkNats(
  connection: Promise<Pick<NatsConnection, "flush">>,
): Promise<CheckState> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<CheckState>((resolve): void => {
    timer = setTimeout((): void => resolve("down"), CHECK_TIMEOUT_MS);
  });
  const flushed = connection
    .then((open): Promise<void> => open.flush())
    .then(
      (): CheckState => "ok",
      (): CheckState => "down",
    );

  return Promise.race([flushed, timedOut]).finally((): void =>
    clearTimeout(timer),
  );
}

export function checkUrl(url: string): Promise<CheckState> {
  return fetch(url, { signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) }).then(
    async (response): Promise<CheckState> => {
      await response.body?.cancel();

      return response.ok ? "ok" : "down";
    },
    (): CheckState => "down",
  );
}
