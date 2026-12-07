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

// Ok when `run` answers within the timeout. A throw, a rejection or a stall reads as down.
export function checkAnswer(run: () => Promise<unknown>): Promise<CheckState> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<CheckState>((resolve): void => {
    timer = setTimeout((): void => resolve("down"), CHECK_TIMEOUT_MS);
  });
  const answered = Promise.resolve()
    .then(run)
    .then(
      (): CheckState => "ok",
      (): CheckState => "down",
    );

  return Promise.race([answered, timedOut]).finally((): void =>
    clearTimeout(timer),
  );
}

// Asks JetStream for account info: core streams and gateway KV need JetStream, not just a socket.
export function checkNats(
  connection: Promise<{
    jetstreamManager(opts: { timeout: number }): Promise<unknown>;
  }>,
): Promise<CheckState> {
  return checkAnswer(async (): Promise<unknown> =>
    (await connection).jetstreamManager({ timeout: CHECK_TIMEOUT_MS }),
  );
}
