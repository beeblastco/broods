// Edge-safe like `account.ts`: plain fetch, no Node built-ins.

const DEFAULT_RETRIES = 2;
const DEFAULT_TIMEOUT_MS = 60_000;
const BASE_DELAY_MS = 250;
const MAX_DELAY_MS = 8_000;
const MAX_RETRY_AFTER_MS = 30_000;
// The server refused before doing anything, so any method may go again.
const UNPROCESSED = new Set([429, 503]);
// A proxy lost the answer; only a method that repeats safely goes again.
const LOST = new Set([502, 504]);
const IDEMPOTENT = new Set(["GET", "HEAD", "PUT", "DELETE", "OPTIONS"]);

export interface TransportOptions {
  /** Further tries after the first, with exponential backoff and jitter. Default 2. */
  retries?: number;
  /** Until the response's headers arrive; a stream may then run past it. Default 60 s. */
  timeoutMs?: number;
}

export class BroodsTimeoutError extends Error {
  constructor(method: string, url: string, timeoutMs: number) {
    super(`${method} ${url} sent no answer within ${timeoutMs} ms`);
    this.name = "BroodsTimeoutError";
  }
}

/**
 * One request with the client's retry and timeout policy. 429 and 503 retry any method,
 * honouring `Retry-After`; 502, 504 and network failures retry only idempotent methods. A
 * streamed body is never retried, as it cannot be sent twice.
 */
export async function sendWithRetry(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  options: TransportOptions,
): Promise<Response> {
  const method = (init.method ?? "GET").toUpperCase();
  const retries =
    init.body instanceof ReadableStream
      ? 0
      : (options.retries ?? DEFAULT_RETRIES);
  for (let attempt = 0; ; attempt++) {
    const last = attempt >= retries;
    let response: Response;
    try {
      response = await withTimeout(
        fetchImpl,
        url,
        init,
        method,
        options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      );
    } catch (error) {
      if (last || init.signal?.aborted || !IDEMPOTENT.has(method)) throw error;
      await pause(backoff(attempt), init.signal);
      continue;
    }
    const again =
      UNPROCESSED.has(response.status) ||
      (LOST.has(response.status) && IDEMPOTENT.has(method));
    if (last || !again) return response;
    await response.body?.cancel();
    await pause(
      retryAfter(response.headers.get("retry-after")) ?? backoff(attempt),
      init.signal,
    );
  }
}

function backoff(attempt: number): number {
  const ceiling = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** attempt);

  return ceiling / 2 + Math.random() * (ceiling / 2);
}

function pause(
  ms: number,
  signal: AbortSignal | null | undefined,
): Promise<void> {
  return new Promise((resolve, reject): void => {
    if (signal?.aborted) {
      reject(signal.reason);

      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      (): void => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}

function retryAfter(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds)
    ? seconds * 1000
    : Date.parse(value) - Date.now();

  return Number.isFinite(ms)
    ? Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS)
    : null;
}

async function withTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  method: string,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(
    (): void =>
      controller.abort(new BroodsTimeoutError(method, url, timeoutMs)),
    timeoutMs,
  );
  const signal = init.signal
    ? AbortSignal.any([init.signal, controller.signal])
    : controller.signal;
  try {
    return await fetchImpl(url, { ...init, signal: signal });
  } catch (error) {
    if (controller.signal.aborted && !init.signal?.aborted)
      throw controller.signal.reason;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
