import { assertStep, probeHttp, type VerifyContext } from "../harness.ts";

interface Answer {
  status: number;
  body: string;
}

export async function trailingSlash(context: VerifyContext): Promise<void> {
  const send = async (method: string, path: string): Promise<Answer> => {
    const response = await fetch(`${context.edgeUrl}${path}`, {
      method: method,
      headers: { Authorization: `Bearer ${context.accountSecret}` },
      signal: AbortSignal.timeout(10_000),
    });

    return { status: response.status, body: await response.text() };
  };

  const bare = await send("GET", "/v1/agents");
  const slashed = await context.measure("trailing slash", (): Promise<Answer> =>
    send("GET", "/v1/agents/"),
  );
  assertStep(
    "a config path with a trailing slash answers like the bare one",
    bare.status === 200 && slashed.status === 200 && slashed.body === bare.body,
    `${bare.status} ${detail(slashed)}`,
  );

  const health = await probeHttp(`${context.edgeUrl}/healthz/`);
  assertStep("/healthz/ is the health check", health === 200, String(health));

  // The local stack runs no NATS, so the gateway and core report it nowhere.
  const ready = await fetch(`${context.edgeUrl}/readyz`, {
    signal: AbortSignal.timeout(10_000),
  });
  const readyBody = await ready.text();
  assertStep(
    "/readyz reaches the gateway, core and Convex through the edge",
    ready.status === 200 &&
      readyBody ===
        JSON.stringify({
          checks: { gateway: "ok", core: "ok", "core.convex": "ok" },
          status: "ok",
        }),
    `${ready.status} ${readyBody}`,
  );

  // Only the in-cluster service token may call it, and never through the edge.
  const internal = await send("POST", "/v1/cron-runs//");
  assertStep(
    "an internal core path stays refused with trailing slashes",
    internal.status === 401,
    detail(internal),
  );
}

function detail(answer: Answer): string {
  return `${answer.status} ${answer.body.slice(0, 200)}`;
}
