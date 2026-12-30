import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  STRIPE_WEBHOOK_EVENTS,
  STRIPE_WEBHOOK_PATH,
} from "../packages/convex/model/stripeWebhookEvents.ts";
import {
  auditStripeConfig,
  type StripeAuditInput,
} from "./check-stripe-env.ts";

function cleanInput(
  overrides: Partial<StripeAuditInput> = {},
): StripeAuditInput {
  return {
    accountId: "acct_sandbox",
    mode: "test",
    secretKeyPresent: true,
    secretKeyHasWhitespace: false,
    webhookSecretPrefix: "whsec_",
    webhookSecretPresent: true,
    webhookSecretHasWhitespace: false,
    siteUrl: "https://convex-dev-site.broods.app",
    prices: [
      {
        envName: "STRIPE_PRO_PRICE_ID",
        id: "price_pro",
        found: true,
        active: true,
      },
      {
        envName: "STRIPE_SEAT_PRICE_ID",
        id: "price_seat",
        found: true,
        active: true,
      },
    ],
    webhooks: [
      {
        id: "we_active",
        url: `https://convex-dev-site.broods.app${STRIPE_WEBHOOK_PATH}`,
        status: "enabled",
        enabledEvents: STRIPE_WEBHOOK_EVENTS,
      },
    ],
    probe: { status: 405, allow: "POST" },
    ...overrides,
  };
}

describe("auditStripeConfig", () => {
  test("passes a unified, healthy Stripe setup", () => {
    const report = auditStripeConfig(cleanInput());

    expect(report.ok).toBe(true);
    expect(report.findings).toEqual([]);
  });

  test("accepts wildcard webhook subscriptions", () => {
    const report = auditStripeConfig(
      cleanInput({
        webhooks: [
          {
            id: "we_all",
            url: "https://convex-dev-site.broods.app/stripe/webhook",
            status: "enabled",
            enabledEvents: ["*"],
          },
        ],
      }),
    );

    expect(report.ok).toBe(true);
  });

  test("fails when a required event such as invoice.voided is missing", () => {
    const report = auditStripeConfig(
      cleanInput({
        webhooks: [
          {
            id: "we_partial",
            url: "https://convex-dev-site.broods.app/stripe/webhook",
            status: "enabled",
            enabledEvents: STRIPE_WEBHOOK_EVENTS.filter(
              (event) => event !== "invoice.voided",
            ),
          },
        ],
      }),
    );

    expect(report.ok).toBe(false);
    expect(
      report.findings.some((finding) =>
        finding.message.includes("invoice.voided"),
      ),
    ).toBe(true);
  });

  test("fails when an extra enabled webhook points at a stale host", () => {
    const report = auditStripeConfig(
      cleanInput({
        webhooks: [
          ...cleanInput().webhooks,
          {
            id: "we_stale",
            url: "https://old-deployment.eu-west-1.convex.site/stripe/webhook",
            status: "enabled",
            enabledEvents: ["invoice.paid"],
          },
        ],
      }),
    );

    expect(report.ok).toBe(false);
    expect(
      report.findings.some(
        (finding) =>
          finding.severity === "error" && finding.message.includes("we_stale"),
      ),
    ).toBe(true);
  });

  test("fails when a price belongs to another account or is archived", () => {
    const report = auditStripeConfig(
      cleanInput({
        prices: [
          {
            envName: "STRIPE_PRO_PRICE_ID",
            id: "price_other",
            found: false,
            active: false,
            error: "No such price",
          },
          {
            envName: "STRIPE_SEAT_PRICE_ID",
            id: "price_archived",
            found: true,
            active: false,
          },
        ],
      }),
    );

    expect(report.ok).toBe(false);
    expect(report.findings).toHaveLength(2);
  });

  test("fails on bad webhook secret format or non-https site URL", () => {
    const report = auditStripeConfig(
      cleanInput({
        webhookSecretPrefix: "bad___",
        webhookSecretHasWhitespace: true,
        siteUrl: "http://convex-dev-site.broods.app",
      }),
    );

    expect(report.ok).toBe(false);
    expect(report.findings.length).toBeGreaterThanOrEqual(3);
  });

  test("fails when the live probe does not return 405 with Allow: POST", () => {
    const report = auditStripeConfig(
      cleanInput({
        probe: { status: 404, allow: null },
      }),
    );

    expect(report.ok).toBe(false);
    expect(
      report.findings.some((finding) => finding.message.includes("HTTP 404")),
    ).toBe(true);
  });
});

describe("STRIPE_WEBHOOK_EVENTS", () => {
  test("covers every event handled by @convex-dev/stripe, http.ts and extraUsageBilling.ts", () => {
    const root = resolve(import.meta.dir, "..");
    const componentPath = resolve(
      root,
      "packages/convex/node_modules/@convex-dev/stripe/dist/client/index.js",
    );
    const componentSource = readFileSync(componentPath, "utf8");
    const componentEvents = [
      ...componentSource.matchAll(/case "([a-z_]+(?:\.[a-z_]+)+)":/g),
    ].flatMap((match) => (match[1] ? [match[1]] : []));

    const extraUsageSource = readFileSync(
      resolve(root, "packages/convex/extraUsageBilling.ts"),
      "utf8",
    );
    const extraUsageEvents = [
      ...extraUsageSource.matchAll(/"(invoice\.[a-z_]+)":/g),
    ].flatMap((match) => (match[1] ? [match[1]] : []));

    const required = new Set([...componentEvents, ...extraUsageEvents]);
    const listed = new Set<string>(STRIPE_WEBHOOK_EVENTS);
    const missing = [...required].filter((event) => !listed.has(event));

    expect(required.size).toBeGreaterThan(15);
    expect(missing).toEqual([]);
  });
});
