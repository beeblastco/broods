import { createHmac } from "node:crypto";
import { guardedFetch } from "../harness/isolate/runner/pinned-fetch.mjs";
import { assertPublicHttpsUrl, type PinnedFetchTransport } from "./http.ts";

export interface WebhookConfig {
  url: string;
  secret: string;
}

// `allowPrivate` is the operator's ALLOW_PRIVATE_WEBHOOK_URLS: a receiver on its own network.
export async function fireWebhook(
  config: WebhookConfig,
  payload: unknown,
  transport?: PinnedFetchTransport,
  options: { headers?: Record<string, string>; allowPrivate?: boolean } = {},
): Promise<void> {
  // guardedFetch pins checked public addresses but accepts http; https and no redirects keep
  // the signed payload on TLS.
  if (!options.allowPrivate) assertPublicHttpsUrl(config.url, "webhook url");
  const body = JSON.stringify(payload);
  const init = {
    method: "POST",
    headers: {
      ...options.headers,
      "Content-Type": "application/json",
      "X-Webhook-Signature": createWebhookSignature(config.secret, body),
    },
    body: body,
  };
  const status = options.allowPrivate
    ? await fetch(config.url, { ...init, redirect: "manual" }).then(
        async (response): Promise<number> => {
          await response.body?.cancel();

          return response.status;
        },
      )
    : (await guardedFetch(config.url, init, { ...transport, redirectLimit: 0 }))
        .status;

  if (status < 200 || status >= 300) {
    throw new Error(`Webhook delivery failed with HTTP ${status}`);
  }
}

function createWebhookSignature(secret: string, body: string): string {
  const digest = createHmac("sha256", secret).update(body).digest("hex");

  return `sha256=${digest}`;
}
