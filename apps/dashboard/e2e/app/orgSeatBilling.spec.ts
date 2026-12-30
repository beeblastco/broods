// The stack has no Stripe: never press a button that would reach it.
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  activeOrg,
  addUser,
  convex,
  fileSubscription,
  idOf,
  type OrgRow,
  removeUser,
  run,
  STACK_ADMIN,
  type StackUser,
} from "../lib/localStack";
import { probeAccount, readProjectId } from "../lib/session";

test.skip(
  !probeAccount.adminKey,
  "Stages billing through a self-hosted stack's Convex CLI; set E2E_ADMIN_KEY",
);
test.describe.configure({ mode: "serial" });

const SIDEBAR_READY = '[data-slot="sidebar-container"][data-hydrated="true"]';
const RUN_ID = Date.now().toString(36);
const OWNER = { name: "Ada Lovelace", org: "Acme Robotics" };
const LAB = "Trial Lab";

let adminOrg: OrgRow;
let owner: StackUser;
const developers: StackUser[] = [];
let acmeId: string;
let acmeProjectId: string;
let labId: string | undefined;
// BROODS_MANAGED_SERVICE before the spec: null when unset, undefined until read.
let managedBefore: string | null | undefined;

test.beforeAll(async () => {
  test.setTimeout(180_000);
  adminOrg = activeOrg();
  owner = addUser(
    `e2e-owner-${RUN_ID}`,
    `ada-${RUN_ID}@broods.local`,
    OWNER.name,
  );
  acmeId = idOf(run(owner, "org/orgs:create", { name: OWNER.org }));
  convex([
    "run",
    "--identity",
    owner.identity,
    "org/lifecycle:provision",
    JSON.stringify({ orgId: acmeId }),
  ]);
  const invitationId = idOf(
    run(owner, "org/invitations:create", {
      orgId: acmeId,
      email: STACK_ADMIN.email,
      role: "admin",
    }),
  );
  run(STACK_ADMIN, "org/invitations:accept", { invitationId: invitationId });
  run(STACK_ADMIN, "org/orgs:setActive", { orgId: acmeId });
  acmeProjectId = idOf(run(STACK_ADMIN, "project:create", { name: "robots" }));
  run(STACK_ADMIN, "org/orgs:setActive", { orgId: adminOrg._id });
  for (const name of ["Grace Hopper", "Alan Turing"]) {
    const slug = name.split(" ")[0].toLowerCase();
    developers.push(
      addUser(`e2e-${slug}-${RUN_ID}`, `${slug}-${RUN_ID}@broods.local`, name),
    );
  }
  managedBefore =
    convex(["env", "list"]).match(/^BROODS_MANAGED_SERVICE=(.*)$/m)?.[1] ??
    null;
  convex(["env", "set", "BROODS_MANAGED_SERVICE", "true"]);
});

test.afterAll(async () => {
  test.setTimeout(120_000);
  // Every step runs even after a failure. Subscriptions end and the env is as it was
  // before any org or user goes, so no removal calls Stripe.
  const steps: Array<() => unknown> = [
    () => fileSubscription(STACK_ADMIN, subId("admin"), 1, "canceled"),
    () => owner && fileSubscription(owner, subId("acme"), 1, "canceled"),
    () =>
      managedBefore !== undefined &&
      convex(
        managedBefore === null
          ? ["env", "remove", "BROODS_MANAGED_SERVICE"]
          : ["env", "set", "BROODS_MANAGED_SERVICE", managedBefore],
      ),
    () =>
      adminOrg &&
      run(STACK_ADMIN, "org/orgs:setActive", { orgId: adminOrg._id }),
    () => acmeId && run(owner, "org/orgs:remove", { orgId: acmeId }),
    () => labId && run(STACK_ADMIN, "org/orgs:remove", { orgId: labId }),
    ...[owner, ...developers].map((user) => () => user && removeUser(user)),
  ];
  const failures = steps.flatMap((step) => {
    try {
      step();

      return [];
    } catch (error) {
      return [error];
    }
  });
  if (failures.length > 0) throw failures[0];
});

test("an owner on Hobby sees their plan next to what Pro raises, and no developer seats", async ({
  page,
}) => {
  await openBilling(page, readProjectId());

  await expect(page.getByRole("heading", { name: "Your plan" })).toBeVisible();
  const plan = sectionNamed(page, "Your plan");
  await expect(
    plan.getByRole("columnheader", { name: /^Hobby/ }),
  ).toContainText("Current");
  await expect(plan.getByRole("columnheader", { name: /^Pro/ })).toContainText(
    "€20/month",
  );
  await expect(limitCells(page, "Sandbox time")).toHaveText([
    /^Sandbox time/,
    "9 h",
    "50 h",
  ]);
  await expect(limitCells(page, "Developer seats")).toHaveText([
    /^Developer seats/,
    "None",
    "2 included",
  ]);
  await expect(
    page.getByText(/^Resets .+\. Just you in this organization\.$/),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Upgrade to Pro", exact: true }),
  ).toBeEnabled();
  await page.setViewportSize({ width: 390, height: 900 });
  const pro = plan.getByRole("heading", { name: /^Pro/ }).locator("..");
  await expect(pro.getByText("50 h", { exact: true })).toBeInViewport();
  await expect(
    page.getByRole("heading", { name: "Developer seats" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: "What you pay each month" }),
  ).toHaveCount(0);
});

test("a Hobby owner's invite with no free seat offers the upgrade instead", async ({
  page,
}) => {
  await openMembers(page);
  await expect(page.getByText(/developer seats used/)).toHaveCount(0);

  const dialog = await openInvite(page);
  await expect(
    dialog.getByText("You are on Hobby, which has no developer seats."),
  ).toBeVisible();
  await expect(dialog.getByLabel("Role")).toHaveCount(0);
  await expect(
    dialog.getByRole("button", { name: "Upgrade · €20/month" }),
  ).toBeEnabled();
});

test("creating an org needs Pro, and Upgrade opens the Hobby org's Billing", async ({
  page,
}) => {
  await openBilling(page, readProjectId());
  await page.getByRole("button", { name: adminOrg.name }).click();
  await page.getByRole("menuitem", { name: "New organization" }).click();
  const dialog = page.getByRole("dialog", { name: "New organization" });
  await dialog.getByLabel("Name").fill("Side Project");
  await dialog.getByRole("button", { name: "Create", exact: true }).click();

  await expect(
    dialog.getByText(
      "Creating another organization needs Pro. Upgrade to Pro first.",
      { exact: true },
    ),
  ).toBeVisible();
  await expect(
    dialog.getByText(
      "You can still join an organization when its owner invites you.",
    ),
  ).toBeVisible();
  await expect(
    dialog.getByRole("button", { name: "Create", exact: true }),
  ).toBeDisabled();
  await dialog.getByRole("button", { name: "Upgrade to Pro" }).click();
  await page.waitForURL(/\/settings\/org\?tab=billing$/);
  await expect(page.getByRole("heading", { name: "Your plan" })).toBeVisible();
  run(STACK_ADMIN, "org/orgs:setActive", { orgId: adminOrg._id });
});

test("a Pro owner shares 2 developer seats across their orgs, and adds one once they are taken", async ({
  page,
}) => {
  fileSubscription(STACK_ADMIN, subId("admin"), 1, "active");
  for (const developer of developers) {
    run(STACK_ADMIN, "org/invitations:create", {
      orgId: adminOrg._id,
      email: developer.email,
      role: "member",
    });
  }
  labId = idOf(run(STACK_ADMIN, "org/orgs:create", { name: LAB }));
  run(STACK_ADMIN, "org/orgs:setActive", { orgId: adminOrg._id });
  run(STACK_ADMIN, "org/invitations:create", {
    orgId: labId,
    email: developers[0].email,
    role: "member",
  });
  expect(() =>
    run(STACK_ADMIN, "org/invitations:create", {
      orgId: labId,
      email: owner.email,
      role: "member",
    }),
  ).toThrow(/Every developer seat is taken/);

  await openBilling(page, readProjectId());
  await expect(page.getByText(/^Renews /)).toBeVisible();
  await expect(
    page.getByText("Limits are shared across 2 organizations."),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Manage subscription", exact: true }),
  ).toBeVisible();
  const statement = page.getByRole("region", { name: "Statement" });
  await expect(statement.getByRole("columnheader")).toHaveText([
    /^[A-Z][a-z]+$/,
    "",
    "Used",
    "Cost",
  ]);
  await expect(statementCells(page, "Sandbox time")).toHaveText([
    /^Sandbox time/,
    "",
    "0 h of 50 h",
    "",
  ]);
  await expect(
    page.getByText(
      "Also in Pro: 5,000 runs per minute, no limit on scheduled jobs, 10 organizations.",
    ),
  ).toBeVisible();
  await page.getByRole("button", { name: "Compare plans" }).click();
  const compare = page.getByRole("dialog", { name: "Compare plans" });
  await expect(
    compare.getByRole("columnheader", { name: /^Pro/ }),
  ).toContainText("Current");
  await expect(
    compare
      .getByRole("row")
      .filter({ hasText: "Sandbox time" })
      .getByRole("cell"),
  ).toHaveText([/^Sandbox time/, "9 h", "50 h"]);
  await page.keyboard.press("Escape");
  await expect(compare).toHaveCount(0);

  await expect(
    page.getByText("2 of 2 developer seats used across your organizations"),
  ).toBeVisible();
  await expect(page.getByText(/2 included with Pro\.$/)).toBeVisible();
  const seats = sectionNamed(page, "Developer seats");
  await expect(
    seatRow(page, developers[0].name).getByText(`${adminOrg.name}, ${LAB}`, {
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    seatRow(page, developers[1].name).getByText(adminOrg.name, {
      exact: true,
    }),
  ).toBeVisible();
  await expect(seats.getByRole("row")).toHaveCount(3);
  await expectStatement(page, 0, "€20.00");

  await page.getByRole("button", { name: "Add seat for €20/month" }).click();
  const confirm = page.getByRole("dialog", { name: "Add a developer seat" });
  await expect(
    confirm.getByText(
      "Add 1 seat for €20/month, to use in any of your organizations. You are charged now for the rest of this period.",
    ),
  ).toBeVisible();
  await confirm.getByRole("button", { name: "Cancel", exact: true }).click();

  await openMembers(page);
  await expect(page.getByText("2 of 2 developer seats used")).toBeVisible();
  const dialog = await openInvite(page);
  await expect(
    dialog.getByText("Every developer seat is taken."),
  ).toBeVisible();
  await expect(dialog.getByText("€20/month")).toBeVisible();
  // The invite is checked first, so a refused one charges nothing.
  await dialog.getByLabel("Email").fill(developers[0].email);
  await dialog.getByRole("button", { name: "Pay for seat and invite" }).click();
  await expect(
    dialog.getByText("That email already has an invitation", { exact: true }),
  ).toBeVisible();
});

test("an extra seat shows on the seat count and the statement", async ({
  page,
}) => {
  fileSubscription(STACK_ADMIN, subId("admin"), 2, "active");
  try {
    await openBilling(page, readProjectId());
    await expect(
      page.getByText("2 of 3 developer seats used across your organizations"),
    ).toBeVisible();
    await expect(
      page.getByText(/2 included with Pro and 1 extra\.$/),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: /^Add seat/ })).toHaveCount(
      0,
    );
    await expectStatement(page, 1, "€40.00");
  } finally {
    fileSubscription(STACK_ADMIN, subId("admin"), 1, "active");
  }
});

test("with extra usage on, a Pro owner's statement adds the price past each limit and its cost so far", async ({
  page,
}) => {
  convex(["env", "set", "BROODS_EXTRA_USAGE_FIRST_MONTH", "2026-01"]);
  try {
    await openBilling(page, readProjectId());
    const statement = page.getByRole("region", { name: "Statement" });
    await expect(statement.getByRole("columnheader")).toHaveText([
      /^[A-Z][a-z]+$/,
      "",
      "Used",
      "Past included",
      "Cost",
    ]);
    await expect(statementCells(page, "Egress")).toHaveText([
      /^Egress/,
      "",
      "0 GB of 40 GB",
      "€0.06/GB",
      "–",
    ]);
    await expect(statement.getByText(/^Extra usage/)).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 900 });
    await expect(page.getByText("Past included €0.06/GB")).toBeInViewport();
    await expect(
      page
        .getByRole("listitem")
        .filter({ hasText: "Each month" })
        .getByText("€20.00"),
    ).toBeInViewport();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
  } finally {
    convex(["env", "remove", "BROODS_EXTRA_USAGE_FIRST_MONTH"]);
  }
});

test("an owner whose payment failed sees Pro on hold, and is sent to Manage billing, not to Upgrade", async ({
  page,
}) => {
  fileSubscription(STACK_ADMIN, subId("admin"), 1, "past_due");
  try {
    await openBilling(page, readProjectId());
    const plan = sectionNamed(page, "Your plan");
    await expect(
      plan.getByRole("columnheader", { name: /^Pro/ }),
    ).toContainText("Payment due");
    await expect(plan.getByText("Current", { exact: true })).toHaveCount(0);
    await expect(
      plan.getByText("On hold until Stripe has the payment."),
    ).toBeVisible();
    const seats = sectionNamed(page, "Developer seats");
    await expect(seats.getByText("Seats on hold")).toBeVisible();
    await expect(seats.getByRole("row")).toHaveCount(3);
    await expect(seats.getByText(/kept from before seats counted/)).toHaveCount(
      0,
    );
    await expect(
      page.getByRole("heading", { name: "What you pay each month" }),
    ).toHaveCount(0);

    await openMembers(page);
    await expect(
      page.getByText("Seats on hold until Stripe has the payment"),
    ).toBeVisible();
    await expect(page.getByText(/developer seats used/)).toHaveCount(0);
    const dialog = await openInvite(page);
    await expect(
      dialog.getByText("Your last payment did not go through."),
    ).toBeVisible();
    await expect(
      dialog.getByRole("button", { name: "Manage billing", exact: true }),
    ).toBeEnabled();
    await expect(dialog.getByRole("button", { name: /^Upgrade/ })).toHaveCount(
      0,
    );
  } finally {
    fileSubscription(STACK_ADMIN, subId("admin"), 1, "active");
  }
});

test("Account settings lists every org you own on your plan", async ({
  page,
}) => {
  await page.goto("/settings/account");
  await page.locator(SIDEBAR_READY).waitFor();

  const billing = sectionNamed(page, "Billing", true);
  await expect(
    billing.getByText(/^Your plan covers every organization you own\./),
  ).toBeVisible();
  for (const name of [adminOrg.name, LAB]) {
    const row = billing.getByText(name, { exact: true }).locator("..");
    await expect(row.getByText("Pro", { exact: true })).toBeVisible();
    await expect(
      row.getByRole("button", { name: "Billing", exact: true }),
    ).toBeVisible();
  }
  await expect(billing.getByText(OWNER.org, { exact: true })).toHaveCount(0);

  // The lab has no project, so its billing must not need one.
  try {
    await billing
      .getByText(LAB, { exact: true })
      .locator("..")
      .getByRole("button", { name: "Billing", exact: true })
      .click();
    await page.waitForURL(/\/settings\/org\?tab=billing$/);
    await expect(page.getByRole("button", { name: LAB })).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Your plan" }),
    ).toBeVisible();
  } finally {
    run(STACK_ADMIN, "org/orgs:setActive", { orgId: adminOrg._id });
  }
});

test("an admin of someone else's org sees its plan and their own seat, never a pay button", async ({
  page,
}) => {
  run(STACK_ADMIN, "org/orgs:setActive", { orgId: acmeId });
  try {
    await openBilling(page, acmeProjectId);
    await expect(
      page.getByRole("heading", { name: `Plan for ${OWNER.org}` }),
    ).toBeVisible();
    await expect(
      page.getByText(
        `This organization runs on ${OWNER.name}'s Hobby plan. You are not charged.`,
      ),
    ).toBeVisible();
    await expect(page.getByText("Hobby plan", { exact: true })).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Upgrade to Pro", exact: true }),
    ).toBeDisabled();
    await expect(
      page.getByRole("heading", { name: "Your seat" }),
    ).toBeVisible();
    await expect(page.getByText(/ of \d+ developer seats used/)).toHaveCount(0);

    await openMembers(page);
    await expect(page.getByText(/developer seats used/)).toHaveCount(0);
    const dialog = await openInvite(page);
    await expect(dialog.getByTestId("invite-seat-notice")).toHaveCount(0);
    await dialog.getByLabel("Email").fill(developers[0].email);
    await dialog.getByRole("button", { name: "Invite", exact: true }).click();
    await expect(
      dialog.getByText(
        `Ask ${OWNER.name}, the owner, to add a developer seat in Billing. Someone already on one of their seats joins free. You are never charged.`,
      ),
    ).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();

    fileSubscription(owner, subId("acme"), 1, "active");
    await openBilling(page, acmeProjectId);
    await expect(
      page.getByText(
        `This organization runs on ${OWNER.name}'s Pro plan. You are not charged.`,
      ),
    ).toBeVisible();
    await expect(page.getByText("Active", { exact: true })).toHaveCount(0);
    await expect(page.getByText(/^Paid by /)).toHaveCount(0);
    await expect(
      page.getByText(`Developer seat in ${OWNER.org}`),
    ).toBeVisible();
    await expect(
      page.getByText(
        `A developer seat from ${OWNER.name}'s Pro plan. Your own Pro plan is billed separately.`,
      ),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: /^Add seat/ })).toHaveCount(
      0,
    );
    await expect(
      page.getByRole("button", { name: "Manage subscription", exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("heading", { name: "What you pay each month" }),
    ).toHaveCount(0);
  } finally {
    run(STACK_ADMIN, "org/orgs:setActive", { orgId: adminOrg._id });
  }
});

function sectionNamed(page: Page, name: string, exact = false): Locator {
  return page.locator("section").filter({
    has: page.getByRole("heading", { name: name, exact: exact }),
  });
}

async function openBilling(page: Page, projectId: string): Promise<void> {
  await page.goto(`/${projectId}/dashboard?tab=billing`);
  await page.locator(SIDEBAR_READY).waitFor();
  await expect(
    page.getByRole("heading", { name: /^(Your plan|Pro|Plan for .+)$/ }),
  ).toBeVisible();
}

// A Pro owner's statement: the plan, the extra seats when there are any, and their total.
async function expectStatement(
  page: Page,
  extra: number,
  total: string,
): Promise<void> {
  await expect(statementCells(page, "Pro plan")).toHaveText([
    "Pro plan",
    "includes 2 developer seats",
    "€20.00",
  ]);
  await expect(statementCells(page, "Extra seats")).toHaveText(
    extra === 0 ? [] : ["Extra seats", `${extra} × €20`, `€${extra * 20}.00`],
  );
  await expect(statementCells(page, "Each month")).toHaveText([
    "Each month",
    total,
  ]);
  await expect(
    page.getByRole("heading", { name: "What you pay each month" }),
  ).toHaveCount(0);
}

function statementCells(page: Page, label: string): Locator {
  return page
    .getByRole("region", { name: "Statement" })
    .getByRole("row")
    .filter({ hasText: label })
    .getByRole("cell");
}

function seatRow(page: Page, name: string): ReturnType<Page["locator"]> {
  return page
    .getByRole("row")
    .filter({ has: page.getByText(name, { exact: true }) });
}

function limitCells(page: Page, label: string): Locator {
  return sectionNamed(page, "Your plan")
    .getByRole("row")
    .filter({ hasText: label })
    .getByRole("cell");
}

async function openMembers(page: Page): Promise<void> {
  await page.goto("/settings/org?tab=members");
  await page.locator(SIDEBAR_READY).waitFor();
}

async function openInvite(page: Page): Promise<ReturnType<Page["getByRole"]>> {
  await page.getByRole("button", { name: "Invite", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Invite member" });
  await expect(dialog).toBeVisible();

  return dialog;
}

function subId(org: string): string {
  return `sub_e2e_${org}_${RUN_ID}`;
}
