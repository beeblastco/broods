import type { NatsConnection } from "nats";

export const CHECK_TIMEOUT_MS = 2_000;

export type CheckState = "down" | "ok" | "unknown";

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
  connect: () => Promise<NatsConnection>,
): Promise<CheckState> {
  return withinTimeout(
    Promise.resolve()
      .then(connect)
      .then((connection): Promise<void> => connection.flush()),
  );
}

export function checkUrl(url: string): Promise<CheckState> {
  return withinTimeout(
    fetch(url, { signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) }).then(
      (response): void => {
        if (!response.ok) throw new Error(`${url} answered ${response.status}`);
      },
    ),
  );
}

function withinTimeout(work: Promise<unknown>): Promise<CheckState> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<CheckState>((resolve): void => {
    timer = setTimeout((): void => resolve("down"), CHECK_TIMEOUT_MS);
  });
  const settled = work.then(
    (): CheckState => "ok",
    (): CheckState => "down",
  );

  return Promise.race([settled, timedOut]).finally((): void =>
    clearTimeout(timer),
  );
}
