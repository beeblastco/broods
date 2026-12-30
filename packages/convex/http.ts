import { processEvent } from "@convex-dev/stripe";
import { httpRouter, ROUTABLE_HTTP_METHODS } from "convex/server";
import Stripe from "stripe";
import { components } from "./_generated/api";
import { httpAction, type ActionCtx } from "./_generated/server";
import { authKit } from "./auth";
import {
  exchange as cliAuthExchange,
  revoke as cliAuthRevoke,
} from "./cli/auth";
import { handle as cliHttp } from "./cli/http";
import {
  httpHandle as cliProjectsHttp,
  httpOnboarding as cliOnboardingHttp,
} from "./cli/projects";
import {
  httpHandle as cliStagesHttp,
  observabilitySessionHttpHandle as cliObservabilitySessionHttp,
  sessionHttpHandle as cliStageSessionHttp,
} from "./cli/stages";
import { handle as configHttp } from "./config/http";
import { applyInvoiceEvent } from "./extraUsageBilling";
import { cli as githubCli, webhook as githubWebhook } from "./github";
import { methodNotAllowed } from "./model/httpJson";
import { resolveRequestId, withRequestId } from "./model/requestId";
import { authProvider } from "./model/selfHostAuth";
import { STRIPE_WEBHOOK_PATH } from "./model/stripeWebhookEvents";
import { reconcileSubscription } from "./stripe";

const http = httpRouter();

// Self-hosted AuthKit holds a placeholder webhook secret anyone could sign with.
if (authProvider() === "workos") authKit.registerRoutes(http);

http.route({
  path: STRIPE_WEBHOOK_PATH,
  method: "POST",
  handler: httpAction(handleStripeWebhook),
});

http.route({
  path: "/github/webhook",
  method: "POST",
  handler: githubWebhook,
});

// A path ending in "/" is a prefix; the loop below mounts every other method on it.
for (const [path, methods, handler] of [
  ["/v1/account/github", ["GET"], githubCli],
  ["/v1/account/github/repos", ["GET"], githubCli],
  ["/v1/account/github/link", ["POST", "DELETE"], githubCli],
  ["/v1/account/github/connect", ["POST"], githubCli],
  ["/v1/account/projects/", ["POST"], cliHttp],
  ["/v1/account/auth/exchange", ["POST"], cliAuthExchange],
  ["/v1/account/auth/token", ["DELETE"], cliAuthRevoke],
  ["/v1/account/onboarding", ["GET", "POST"], cliOnboardingHttp],
  ["/v1/account/projects", ["GET", "POST", "DELETE"], cliProjectsHttp],
  ["/v1/account/stages", ["GET", "POST", "DELETE"], cliStagesHttp],
  ["/v1/account/stage-session", ["POST"], cliStageSessionHttp],
  ["/v1/account/observability-session", ["POST"], cliObservabilitySessionHttp],
  ["/v1/account", ["GET", "PATCH"], configHttp],
  ["/v1/account/connections", ["GET"], configHttp],
  ["/v1/account/connections/", ["GET"], configHttp],
  ["/v1/account/rotate-secret", ["POST"], configHttp],
  ["/v1/account/keys", ["POST"], configHttp],
  ["/v1/account/storage-trust", ["GET"], configHttp],
  ["/v1/account/assume-role", ["POST"], configHttp],
  ["/v1/roles", ["GET", "POST"], configHttp],
  ["/v1/roles/", ["GET"], configHttp],
  ["/v1/accounts", ["GET"], configHttp],
  ["/v1/accounts/", ["GET"], configHttp],
  ["/v1/agents", ["GET", "POST"], configHttp],
  ["/v1/agents/", ["GET"], configHttp],
  ["/v1/channels", ["GET", "POST"], configHttp],
  ["/v1/channels/", ["GET"], configHttp],
  ["/v1/env", ["GET"], configHttp],
  ["/v1/env/", ["PUT"], configHttp],
  ["/v1/skills", ["GET", "POST"], configHttp],
  ["/v1/skills/", ["GET"], configHttp],
  ["/v1/mcp", ["GET", "POST"], configHttp],
  ["/v1/mcp/", ["POST"], configHttp],
  ["/v1/hooks", ["GET", "POST"], configHttp],
  ["/v1/hooks/", ["GET"], configHttp],
  ["/v1/workspaces", ["GET", "POST"], configHttp],
  ["/v1/workspaces/", ["GET"], configHttp],
  // Unauthenticated by design: the path token is the credential. Convex serves HEAD here too.
  ["/v1/downloads/", ["GET"], configHttp],
  ["/v1/sandboxes", ["GET", "POST"], configHttp],
  ["/v1/sandboxes/", ["GET"], configHttp],
  ["/v1/machines", ["GET"], configHttp],
  ["/v1/machines/", ["PUT"], configHttp],
  ["/v1/policies", ["GET", "POST"], configHttp],
  ["/v1/policies/", ["GET"], configHttp],
  ["/v1/crons", ["GET", "POST"], configHttp],
  ["/v1/crons/", ["GET"], configHttp],
  ["/v1/audit", ["GET"], configHttp],
  ["/v1/usage", ["GET"], configHttp],
  ["/v1/audit/", ["GET"], configHttp],
] as const) {
  for (const method of methods) {
    if (path.endsWith("/"))
      http.route({ pathPrefix: path, method: method, handler: handler });
    else http.route({ path: path, method: method, handler: handler });
  }
}

// The router answers an unmounted method with a plain 404, so mount the rest of each path as a 405.
for (const [path, mounted] of http.exactRoutes) {
  const allowed = [...mounted.keys()];
  const refuse = httpAction(async (_ctx, req) =>
    withRequestId(
      methodNotAllowed(allowed),
      resolveRequestId(req.headers.get("x-request-id")),
    ),
  );
  for (const method of ROUTABLE_HTTP_METHODS) {
    if (!allowed.includes(method))
      http.route({ path: path, method: method, handler: refuse });
  }
}
// A prefix holds several routes, and its handler knows which methods each one takes.
for (const [pathPrefix, handler] of [...http.prefixRoutes.values()].flatMap(
  (prefixes) => [...prefixes],
)) {
  for (const method of ROUTABLE_HTTP_METHODS) {
    if (!http.prefixRoutes.get(method)?.has(pathPrefix))
      http.route({ pathPrefix: pathPrefix, method: method, handler: handler });
  }
}

export default http;

async function handleStripeWebhook(
  ctx: ActionCtx,
  request: Request,
): Promise<Response> {
  const secretKey = process.env.STRIPE_SECRET_KEY;
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secretKey || !webhookSecret) {
    console.error("Stripe webhook environment is not configured");

    return new Response("Webhook not configured", { status: 500 });
  }

  const signature = request.headers.get("stripe-signature");
  if (!signature) {
    return new Response("Missing Stripe signature", { status: 400 });
  }

  const stripe = new Stripe(secretKey);
  let event: Stripe.Event;
  try {
    event = await stripe.webhooks.constructEventAsync(
      await request.text(),
      signature,
      webhookSecret,
    );
  } catch (error) {
    console.error("Stripe webhook signature verification failed", error);

    return new Response("Invalid Stripe signature", { status: 400 });
  }

  if (
    event.data.object.object === "invoice" &&
    event.data.object.customer === null
  ) {
    return Response.json({ received: true });
  }

  // Every branch is idempotent, so redeliveries need no record of handled event ids.
  try {
    await applyInvoiceEvent(ctx, event);
    // A checkout also sends customer.subscription.created, so it needs no case of its own.
    if (
      event.type === "customer.subscription.created" ||
      event.type === "customer.subscription.updated" ||
      event.type === "customer.subscription.deleted"
    ) {
      await reconcileSubscription(ctx, stripe, event.data.object.id);
    } else {
      await processEvent(ctx, components.stripe, event, stripe);
    }
  } catch (error) {
    console.error("Stripe webhook processing failed", error);

    return new Response("Webhook processing failed", { status: 500 });
  }

  return Response.json({ received: true });
}
