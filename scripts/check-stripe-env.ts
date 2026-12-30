// Read-only audit of a deployment's Stripe keys, prices, webhooks and reachability.

import {
  STRIPE_WEBHOOK_EVENTS,
  STRIPE_WEBHOOK_PATH,
} from "../packages/convex/model/stripeWebhookEvents.ts";

const STRIPE_API_BASE = "https://api.stripe.com/v1";
const PRICE_ENV_NAMES = [
  "STRIPE_PRO_PRICE_ID",
  "STRIPE_SEAT_PRICE_ID",
] as const;

export interface StripePriceCheck {
  envName: (typeof PRICE_ENV_NAMES)[number];
  id: string;
  found: boolean;
  active: boolean;
  error?: string;
}

export interface StripeWebhookEndpointSummary {
  id: string;
  url: string;
  status: string;
  enabledEvents: readonly string[];
}

export interface WebhookProbeResult {
  status: number;
  allow: string | null;
  error?: string;
}

export interface StripeAuditInput {
  accountId: string;
  mode: "live" | "test";
  secretKeyPresent: boolean;
  secretKeyHasWhitespace: boolean;
  webhookSecretPrefix: string;
  webhookSecretPresent: boolean;
  webhookSecretHasWhitespace: boolean;
  siteUrl: string;
  prices: readonly StripePriceCheck[];
  webhooks: readonly StripeWebhookEndpointSummary[];
  probe?: WebhookProbeResult;
}

export interface StripeAuditFinding {
  severity: "error" | "warn";
  message: string;
}

export interface StripeAuditReport {
  ok: boolean;
  findings: StripeAuditFinding[];
  lines: string[];
}

interface StripeApiError {
  error?: { message?: string; code?: string };
}

interface StripeAccountResponse extends StripeApiError {
  id?: string;
}

interface StripePriceResponse extends StripeApiError {
  id?: string;
  active?: boolean;
}

interface StripeWebhookListResponse extends StripeApiError {
  data?: Array<{
    id: string;
    url: string;
    status: string;
    enabled_events: string[];
  }>;
}

interface ConvexEnvQueryResponse {
  status: string;
  value?: Array<{ name: string; value: string }>;
  errorMessage?: string;
}

/** Checks Stripe account, price, webhook and probe snapshots for drift or misconfiguration. */
export function auditStripeConfig(input: StripeAuditInput): StripeAuditReport {
  const expectedUrl = expectedWebhookUrl(input.siteUrl);
  const webhooks = checkWebhooks(input.webhooks, expectedUrl);
  const findings: StripeAuditFinding[] = [
    ...checkCredentials(input),
    ...(expectedUrl
      ? []
      : [
          errorFinding(
            `CONVEX_SITE_URL must be an https:// URL (got "${input.siteUrl}")`,
          ),
        ]),
    ...checkPrices(input.prices, input.accountId),
    ...webhooks.findings,
    ...(input.probe && expectedUrl ? checkProbe(input.probe, expectedUrl) : []),
  ];

  const errorCount = findings.filter(
    (finding) => finding.severity === "error",
  ).length;
  const lines = [
    `Stripe account: ${input.accountId} (${input.mode})`,
    `Expected webhook: ${expectedUrl ?? "(invalid CONVEX_SITE_URL)"}`,
    `Enabled webhooks: ${webhooks.enabledCount} (${webhooks.matchingCount} matching, ${webhooks.otherCount} other)`,
    ...findings.map(
      (finding) => `  [${finding.severity.toUpperCase()}] ${finding.message}`,
    ),
    errorCount === 0
      ? "Stripe configuration looks clean."
      : `Found ${errorCount} error(s).`,
  ];

  return { ok: errorCount === 0, findings: findings, lines: lines };
}

function checkCredentials(input: StripeAuditInput): StripeAuditFinding[] {
  const findings: StripeAuditFinding[] = [];
  if (!input.secretKeyPresent) {
    findings.push(errorFinding("STRIPE_SECRET_KEY is not set"));
  } else if (input.secretKeyHasWhitespace) {
    findings.push(errorFinding("STRIPE_SECRET_KEY contains whitespace"));
  }

  if (!input.webhookSecretPresent) {
    findings.push(errorFinding("STRIPE_WEBHOOK_SECRET is not set"));

    return findings;
  }
  if (!input.webhookSecretPrefix.startsWith("whsec_")) {
    findings.push(
      errorFinding("STRIPE_WEBHOOK_SECRET does not start with whsec_"),
    );
  }
  if (input.webhookSecretHasWhitespace) {
    findings.push(errorFinding("STRIPE_WEBHOOK_SECRET contains whitespace"));
  }

  return findings;
}

function checkPrices(
  prices: readonly StripePriceCheck[],
  accountId: string,
): StripeAuditFinding[] {
  const findings: StripeAuditFinding[] = [];
  for (const price of prices) {
    if (!price.id) {
      findings.push(errorFinding(`${price.envName} is not set`));
    } else if (!price.found) {
      findings.push(
        errorFinding(
          `${price.envName} (${price.id}) was not found in account ${accountId}: ${price.error ?? "missing"}`,
        ),
      );
    } else if (!price.active) {
      findings.push(
        errorFinding(
          `${price.envName} (${price.id}) is archived/inactive in account ${accountId}`,
        ),
      );
    }
  }

  return findings;
}

function checkProbe(
  probe: WebhookProbeResult,
  expectedUrl: string,
): StripeAuditFinding[] {
  if (probe.error) {
    return [
      errorFinding(
        `Reachability probe for ${expectedUrl} failed: ${probe.error}`,
      ),
    ];
  }
  if (probe.status !== 405) {
    return [
      errorFinding(
        `GET ${expectedUrl} returned HTTP ${probe.status} (expected 405 Method Not Allowed)`,
      ),
    ];
  }
  if (!probe.allow?.toUpperCase().includes("POST")) {
    return [
      errorFinding(
        `GET ${expectedUrl} returned 405 without Allow: POST (got "${probe.allow ?? ""}")`,
      ),
    ];
  }

  return [];
}

function checkWebhooks(
  webhooks: readonly StripeWebhookEndpointSummary[],
  expectedUrl: string | null,
): {
  enabledCount: number;
  matchingCount: number;
  otherCount: number;
  findings: StripeAuditFinding[];
} {
  const findings: StripeAuditFinding[] = [];
  const enabledHooks = webhooks.filter((hook) => hook.status === "enabled");
  const matchingHooks = expectedUrl
    ? enabledHooks.filter((hook) => hook.url === expectedUrl)
    : [];
  const otherEnabledHooks = expectedUrl
    ? enabledHooks.filter((hook) => hook.url !== expectedUrl)
    : enabledHooks;

  if (expectedUrl && matchingHooks.length === 0) {
    findings.push(
      errorFinding(`No enabled Stripe webhook points to ${expectedUrl}`),
    );
  } else if (matchingHooks.length > 1) {
    findings.push(
      errorFinding(
        `Multiple enabled webhooks point to ${expectedUrl}: ${matchingHooks.map((hook) => hook.id).join(", ")}`,
      ),
    );
  }

  for (const hook of otherEnabledHooks) {
    findings.push(
      errorFinding(
        `Unexpected enabled webhook ${hook.id} points to ${hook.url}`,
      ),
    );
  }
  for (const hook of webhooks.filter((entry) => entry.status !== "enabled")) {
    findings.push({
      severity: "warn",
      message: `Disabled leftover webhook ${hook.id} (${hook.url})`,
    });
  }
  for (const hook of matchingHooks) {
    findings.push(...missingEventFindings(hook));
  }

  return {
    enabledCount: enabledHooks.length,
    matchingCount: matchingHooks.length,
    otherCount: otherEnabledHooks.length,
    findings: findings,
  };
}

function errorFinding(message: string): StripeAuditFinding {
  return { severity: "error", message: message };
}

function expectedWebhookUrl(siteUrl: string): string | null {
  try {
    const parsed = new URL(siteUrl.trim());
    if (parsed.protocol !== "https:") return null;

    return `${parsed.origin}${STRIPE_WEBHOOK_PATH}`;
  } catch {
    return null;
  }
}

async function fetchConvexEnv(
  url: string,
  adminKey: string,
): Promise<Record<string, string>> {
  const endpoint = `${new URL(url).origin}/api/query`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      authorization: `Convex ${adminKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      path: "_system/cli/queryEnvironmentVariables",
      args: {},
      format: "json",
    }),
  });
  if (!response.ok) {
    throw new Error(`Convex env query failed with HTTP ${response.status}`);
  }
  const payload = (await response.json()) as ConvexEnvQueryResponse;
  if (payload.status !== "success" || !payload.value) {
    throw new Error(
      `Convex env query failed: ${payload.errorMessage ?? payload.status}`,
    );
  }
  const envMap: Record<string, string> = {};
  for (const entry of payload.value) {
    envMap[entry.name] = entry.value;
  }

  return envMap;
}

async function fetchPrices(
  secretKey: string,
  envVars: Record<string, string | undefined>,
): Promise<StripePriceCheck[]> {
  const checks: StripePriceCheck[] = [];
  for (const envName of PRICE_ENV_NAMES) {
    const id = (envVars[envName] ?? "").trim();
    if (!id) {
      checks.push({ envName: envName, id: "", found: false, active: false });
      continue;
    }
    const price = await stripeGet<StripePriceResponse>(
      secretKey,
      `/prices/${encodeURIComponent(id)}`,
    );
    checks.push({
      envName: envName,
      id: id,
      found: Boolean(price.id),
      active: Boolean(price.active),
      error: price.error?.message,
    });
  }

  return checks;
}

async function fetchStripeSnapshot(secretKey: string): Promise<{
  accountId: string;
  webhooks: StripeWebhookEndpointSummary[];
} | null> {
  const [account, hookList] = await Promise.all([
    stripeGet<StripeAccountResponse>(secretKey, "/account"),
    stripeGet<StripeWebhookListResponse>(
      secretKey,
      "/webhook_endpoints?limit=100",
    ),
  ]);
  if (!account.id || !hookList.data) {
    console.error(
      `Stripe API lookup failed: ${account.error?.message ?? hookList.error?.message ?? "unknown error"}`,
    );

    return null;
  }

  return {
    accountId: account.id,
    webhooks: hookList.data.map((hook) => ({
      id: hook.id,
      url: hook.url,
      status: hook.status,
      enabledEvents: hook.enabled_events,
    })),
  };
}

function keyMode(secretKey: string): "live" | "test" | null {
  if (secretKey.startsWith("sk_live_") || secretKey.startsWith("rk_live_")) {
    return "live";
  }
  if (secretKey.startsWith("sk_test_") || secretKey.startsWith("rk_test_")) {
    return "test";
  }

  return null;
}

async function loadEnvVars(
  useConvex: boolean,
): Promise<Record<string, string | undefined> | null> {
  if (!useConvex) return process.env;
  const convexUrl = process.env.CONVEX_SELF_HOSTED_URL?.trim();
  const adminKey = process.env.CONVEX_SELF_HOSTED_ADMIN_KEY?.trim();
  if (!convexUrl || !adminKey) {
    console.error(
      "--convex requires CONVEX_SELF_HOSTED_URL and CONVEX_SELF_HOSTED_ADMIN_KEY",
    );

    return null;
  }

  return await fetchConvexEnv(convexUrl, adminKey);
}

function missingEventFindings(
  hook: StripeWebhookEndpointSummary,
): StripeAuditFinding[] {
  if (hook.enabledEvents.includes("*")) return [];
  const subscribed = new Set(hook.enabledEvents);
  const missing = STRIPE_WEBHOOK_EVENTS.filter(
    (event) => !subscribed.has(event),
  );
  if (missing.length === 0) return [];

  return [
    errorFinding(
      `Webhook ${hook.id} is missing ${missing.length} required event(s): ${missing.join(", ")}`,
    ),
  ];
}

function parseCliArgs(argv: readonly string[]): {
  useConvex: boolean;
  siteUrlOverride?: string;
  skipProbe: boolean;
} {
  let useConvex = false;
  let siteUrlOverride: string | undefined;
  let skipProbe = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--convex") useConvex = true;
    else if (arg === "--skip-probe") skipProbe = true;
    else if (arg === "--site-url") {
      siteUrlOverride = argv[i + 1];
      i++;
    } else {
      throw new Error(
        `Unknown argument: ${arg}. Usage: bun scripts/check-stripe-env.ts [--convex] [--site-url https://...] [--skip-probe]`,
      );
    }
  }

  return {
    useConvex: useConvex,
    siteUrlOverride: siteUrlOverride,
    skipProbe: skipProbe,
  };
}

async function probeEndpoint(url: string): Promise<WebhookProbeResult> {
  try {
    const response = await fetch(url, {
      method: "GET",
      redirect: "manual",
    });

    return {
      status: response.status,
      allow: response.headers.get("allow"),
    };
  } catch (error) {
    return {
      status: 0,
      allow: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function runCli(): Promise<number> {
  const options = parseCliArgs(process.argv.slice(2));
  const envVars = await loadEnvVars(options.useConvex);
  if (!envVars) return 2;

  const secretKey = envVars.STRIPE_SECRET_KEY ?? "";
  const webhookSecret = envVars.STRIPE_WEBHOOK_SECRET ?? "";
  const siteUrl = options.siteUrlOverride ?? envVars.CONVEX_SITE_URL ?? "";
  const trimmedKey = secretKey.trim();
  const mode = keyMode(trimmedKey);
  if (!trimmedKey || !mode) {
    console.error(
      "STRIPE_SECRET_KEY is missing or does not start with sk_test_/rk_test_/sk_live_/rk_live_",
    );

    return 2;
  }

  const snapshot = await fetchStripeSnapshot(trimmedKey);
  if (!snapshot) return 2;

  const expected = expectedWebhookUrl(siteUrl);
  const [prices, probe] = await Promise.all([
    fetchPrices(trimmedKey, envVars),
    !options.skipProbe && expected ? probeEndpoint(expected) : undefined,
  ]);
  const report = auditStripeConfig({
    accountId: snapshot.accountId,
    mode: mode,
    secretKeyPresent: secretKey.length > 0,
    secretKeyHasWhitespace: /\s/.test(secretKey),
    webhookSecretPrefix: webhookSecret.slice(0, 6),
    webhookSecretPresent: webhookSecret.length > 0,
    webhookSecretHasWhitespace: /\s/.test(webhookSecret),
    siteUrl: siteUrl,
    prices: prices,
    webhooks: snapshot.webhooks,
    probe: probe,
  });

  (report.ok ? console.log : console.error)(report.lines.join("\n"));

  return report.ok ? 0 : 1;
}

async function stripeGet<T>(secretKey: string, path: string): Promise<T> {
  const auth = `Basic ${Buffer.from(`${secretKey}:`).toString("base64")}`;
  const response = await fetch(`${STRIPE_API_BASE}${path}`, {
    headers: { authorization: auth },
  });

  return (await response.json()) as T;
}

if (import.meta.main) {
  runCli()
    .then((code) => {
      process.exit(code);
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(2);
    });
}
