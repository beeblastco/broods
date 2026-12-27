import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PLAN_LIMITS } from "../../../packages/convex/model/planLimits.ts";
import {
  SELF_HOST_ADMIN,
  SELF_HOST_ISSUER,
} from "../../../packages/convex/model/selfHostAuth.ts";
import { assertStep, type VerifyContext } from "../harness.ts";

interface CliResult {
  ok: boolean;
  output: string;
}

// No Stripe here: subscriptions are filed as the webhook files one it read back from Stripe;
// Stripe's side is in the Convex tests.
export async function orgSeatBilling(context: VerifyContext): Promise<void> {
  const identity = JSON.stringify({
    subject: SELF_HOST_ADMIN.subject,
    issuer: SELF_HOST_ISSUER,
    tokenIdentifier: `${SELF_HOST_ISSUER}|${SELF_HOST_ADMIN.subject}`,
    email: SELF_HOST_ADMIN.email,
  });
  const asAdmin = (fn: string, args: Record<string, string>): CliResult =>
    context.convex(["run", "--identity", identity, fn, JSON.stringify(args)]);
  const invitee = (name: string): string =>
    `seat-${name}-${context.runId}@broods.local`;

  must(asAdmin("user:ensureSynced", {}), "the admin's user is synced");
  importUsers(context, [invitee("first"), invitee("second"), invitee("third")]);
  // Made before the rule is on, so an org left by an earlier run cannot stop it.
  const orgId = String(
    result(
      must(
        asAdmin("org/orgs:create", { name: `seats-${context.runId}` }),
        "create the free org",
      ),
    ),
  );
  let secondOrgId: string | undefined;

  const managedBefore = must(
    context.convex(["env", "list"]),
    "read the stack's env",
  ).match(/^BROODS_MANAGED_SERVICE=(.*)$/m)?.[1];
  must(
    context.convex(["env", "set", "BROODS_MANAGED_SERVICE", "true"]),
    "turn the managed service on",
  );
  try {
    await context.measure("Hobby keeps one org and no seats", async () => {
      const second = asAdmin("org/orgs:create", {
        name: `seats-${context.runId}-second`,
      });
      assertStep(
        "a Hobby owner cannot create another org",
        !second.ok &&
          second.output.includes("Creating another organization needs Pro"),
        second.output.slice(-300),
      );
      const free = asAdmin("org/invitations:create", {
        orgId: orgId,
        email: invitee("first"),
      });
      assertStep(
        "a Hobby owner has no developer seat to invite into",
        !free.ok && free.output.includes("which has no developer seats"),
        free.output.slice(-300),
      );
    });

    await context.measure("Pro shares its seats across orgs", async () => {
      must(fileSubscription(context, "active"), "file the paid subscription");
      const org = must(asAdmin("dashboardReads:activeOrg", {}), "read the org");
      assertStep(
        "a paid subscription puts the owner's org on Pro",
        org.includes('"plan": "pro"'),
        org,
      );
      const billing = must(
        asAdmin("stripe:getBillingInfo", {}),
        "read the owner's billing",
      );
      const info = result(billing);
      assertStep(
        "billing shows the owner Pro's 2 developer seats, and no Stripe ids",
        typeof info === "object" &&
          info !== null &&
          Object.keys(info).sort().join() ===
            "developers,kind,seats,subscription" &&
          "seats" in info &&
          info.seats === 2,
        billing,
      );

      secondOrgId = String(
        result(
          must(
            asAdmin("org/orgs:create", {
              name: `seats-${context.runId}-second`,
            }),
            "a Pro owner creates another org",
          ),
        ),
      );
      const owned = must(
        asAdmin("stripe:listOwnedOrgs", {}),
        "list the owner's orgs",
      );
      const rows = result(owned);
      assertStep(
        "Account settings lists both orgs on Pro",
        Array.isArray(rows) &&
          [orgId, secondOrgId].every((id) =>
            rows.some(
              (row: unknown) =>
                typeof row === "object" &&
                row !== null &&
                "orgId" in row &&
                row.orgId === id &&
                "plan" in row &&
                row.plan === "pro",
            ),
          ),
        owned,
      );

      const invitations = ["first", "second"].map((name) =>
        String(
          result(
            must(
              asAdmin("org/invitations:create", {
                orgId: orgId,
                email: invitee(name),
              }),
              `the ${name} invitation reserves a seat included with Pro`,
            ),
          ),
        ),
      );
      must(
        asAdmin("org/invitations:create", {
          orgId: secondOrgId,
          email: invitee("first"),
        }),
        "a developer already seated joins the second org free",
      );
      const holders = must(
        asAdmin("stripe:listSeatHolders", {}),
        "list the seat holders",
      );
      const seated = result(holders);
      assertStep(
        "the developer in both orgs holds one seat, listed with both",
        Array.isArray(seated) &&
          seated.length === 2 &&
          seated.some(
            (row: unknown) =>
              typeof row === "object" &&
              row !== null &&
              "orgs" in row &&
              Array.isArray(row.orgs) &&
              row.orgs.length === 2,
          ),
        holders,
      );
      const full = asAdmin("org/invitations:create", {
        orgId: secondOrgId,
        email: invitee("third"),
      });
      assertStep(
        "a new developer past the pool is refused",
        !full.ok && full.output.includes("Every developer seat"),
        full.output.slice(-300),
      );
      must(
        asAdmin("org/invitations:revoke", { invitationId: invitations[1]! }),
        "revoke the second invitation",
      );
      must(
        asAdmin("org/invitations:create", {
          orgId: secondOrgId,
          email: invitee("third"),
        }),
        "the revoked invitation's seat goes to the next developer",
      );
    });

    await context.measure("one owner has their own sandbox hours", async () => {
      must(
        asAdmin("org/lifecycle:provision", { orgId: String(secondOrgId) }),
        "give the active org its account",
      );
      const hoursFor = (owner: string): unknown => {
        must(
          context.convex([
            "env",
            "set",
            "BROODS_SANDBOX_HOURS",
            `${owner}=100`,
          ]),
          `give ${owner} 100 sandbox hours`,
        );
        const usage = result(
          must(
            asAdmin("account/budget:getForActiveOrg", {}),
            "read the owner's usage",
          ),
        ) as { caps: { sandboxHours: number } | null } | null;

        return usage?.caps?.sandboxHours;
      };
      try {
        const own = hoursFor(SELF_HOST_ADMIN.subject);
        assertStep("the named owner has 100 hours", own === 100, String(own));
        const plan = hoursFor("another-owner");
        assertStep(
          "naming another owner leaves this one the plan's hours",
          plan === PLAN_LIMITS.pro.caps.sandboxHours,
          String(plan),
        );
      } finally {
        must(
          context.convex(["env", "remove", "BROODS_SANDBOX_HOURS"]),
          "remove BROODS_SANDBOX_HOURS",
        );
      }
    });
  } finally {
    // Cancel first so the admin is not billed as Pro; remove orgs once self-hosted again so
    // their removal calls no Stripe. Every step runs even if one fails.
    const cleanup: Array<[string, () => CliResult]> = [
      ["cancel the subscription", () => fileSubscription(context, "canceled")],
      [
        "restore BROODS_MANAGED_SERVICE",
        () =>
          context.convex(
            managedBefore === undefined
              ? ["env", "remove", "BROODS_MANAGED_SERVICE"]
              : ["env", "set", "BROODS_MANAGED_SERVICE", managedBefore],
          ),
      ],
      ...[orgId, secondOrgId].flatMap((id): Array<[string, () => CliResult]> =>
        id
          ? [[`remove ${id}`, () => asAdmin("org/orgs:remove", { orgId: id })]]
          : [],
      ),
    ];
    const failed = cleanup.flatMap(([step, cli]) => {
      const done = cli();

      return done.ok ? [] : [`${step}: ${done.output.slice(-300)}`];
    });
    assertStep("clean up", failed.length === 0, failed.join("\n"));
  }
}

function fileSubscription(
  context: VerifyContext,
  status: "active" | "canceled",
): CliResult {
  const stripeSubscriptionId = `sub_local_${context.runId}`;
  const ticket = Number(
    result(
      must(
        context.convex([
          "run",
          "stripe:claimSubscriptionSyncInternal",
          JSON.stringify({ stripeSubscriptionId: stripeSubscriptionId }),
        ]),
        "claim a sync ticket",
      ),
    ),
  );
  return context.convex([
    "run",
    "stripe:applySubscriptionInternal",
    JSON.stringify({
      ticket: ticket,
      subscription: {
        stripeSubscriptionId: stripeSubscriptionId,
        stripeCustomerId: `cus_local_${context.runId}`,
        status: status,
        currentPeriodEnd: Math.floor(Date.now() / 1000) + 30 * 86_400,
        cancelAtPeriodEnd: false,
        quantity: 1,
        priceId: "price_local_seat",
        metadata: { userId: SELF_HOST_ADMIN.subject },
      },
    }),
  ]);
}

function importUsers(context: VerifyContext, emails: string[]): void {
  const path = join(tmpdir(), `broods-seat-users-${context.runId}.jsonl`);
  writeFileSync(
    path,
    emails
      .map((email) =>
        JSON.stringify({
          authId: `local-${email}`,
          email: email,
          name: email,
          plan: "free",
        }),
      )
      .join("\n") + "\n",
  );
  try {
    must(
      context.convex(["import", "--append", "--table", "users", path]),
      "import the invitees",
    );
  } finally {
    rmSync(path, { force: true });
  }
}

function must(cli: CliResult, step: string): string {
  assertStep(step, cli.ok, cli.output.slice(-300));

  return cli.output;
}

function result(output: string): unknown {
  return JSON.parse(output.slice(output.search(/^[[{"\d]/m)));
}
