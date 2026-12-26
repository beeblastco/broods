import { expect, test, type Page } from "@playwright/test";
import type { FunctionReturnType } from "convex/server";
import type { api } from "../../../../packages/convex/_generated/api";
import {
  activeOrg,
  addUser,
  convex,
  idOf,
  type OrgRow,
  removeUser,
  run,
  STACK_ADMIN,
  type StackUser,
} from "../lib/localStack";
import { CANVAS_READY, probeAccount } from "../lib/session";

test.skip(
  !probeAccount.adminKey,
  "Seeds its own org and agent, so it needs a self-hosted stack's E2E_ADMIN_KEY",
);

const KEYS_READY = '[data-slot="sidebar-container"][data-hydrated="true"]';
const RUN_ID = Date.now().toString(36);
const PROJECT = `lost-input-${RUN_ID}`;

const REFUSED = '{ "session": { "compaction": "not an object" } }';

let adminOrg: OrgRow;
let configId: string;
let owner: StackUser;
let projectId: string;
let stageId: string;

test.beforeAll(() => {
  adminOrg = activeOrg();
  projectId = idOf(run(STACK_ADMIN, "project:create", { name: PROJECT }));
  const stages = run(STACK_ADMIN, "dashboardReads:stages", {
    projectId: projectId,
  }) as FunctionReturnType<typeof api.dashboardReads.stages>;
  stageId = idOf(stages.find((stage) => stage.isDefault)?._id);
  configId = idOf(
    run(STACK_ADMIN, "agent/config:create", {
      projectId: projectId,
      stageId: stageId,
      name: "config-probe",
      position: { x: 0, y: 0 },
    }),
  );
});

test.afterAll(() => {
  if (projectId) run(STACK_ADMIN, "project:remove", { projectId: projectId });
});

test("a refused Config save keeps the typed JSON and says why @rollout", async ({
  page,
}) => {
  await openConfig(page);
  const editor = page.getByRole("textbox", { name: "Config" });
  const saved = await editor.inputValue();

  await editor.fill(REFUSED);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(
    page.getByRole("alert").filter({ hasText: "compaction" }),
  ).toBeVisible();
  await expect(editor).toHaveValue(REFUSED);

  await editor.fill(
    JSON.stringify({ ...JSON.parse(saved), session: { maxTurns: 7 } }),
  );
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Save", exact: true }),
  ).toBeDisabled();
});

test("a draft someone else's save replaced does not come back @rollout", async ({
  page,
}) => {
  saveElsewhere(2);
  await openConfig(page);
  const editor = page.getByRole("textbox", { name: "Config" });
  await expect(editor).toHaveValue(/"maxTurns": 2/);
  const saved = await editor.inputValue();
  await editor.fill(REFUSED);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const refusal = page.getByRole("alert").filter({ hasText: "compaction" });
  await expect(refusal).toBeVisible();

  saveElsewhere(3);
  await expect(editor).toHaveValue(/"maxTurns": 3/);
  saveElsewhere(2);

  await expect(editor).toHaveValue(saved);
  await expect(refusal).toBeHidden();
  await expect(
    page.getByRole("button", { name: "Save", exact: true }),
  ).toBeDisabled();
});

test("a save refused while someone else's lands keeps the typed JSON @rollout", async ({
  page,
}) => {
  saveElsewhere(2);
  const held: (() => void)[] = [];
  let holding = false;
  let landed = false;
  await page.routeWebSocket(/\/sync$/, (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      if (holding) held.push((): void => server.send(message));
      else server.send(message);
    });
    server.onMessage((message) => {
      landed ||= holding && /maxTurns\D+41/.test(String(message));
      socket.send(message);
    });
  });
  await openConfig(page);
  const editor = page.getByRole("textbox", { name: "Config" });
  await expect(editor).toHaveValue(/"maxTurns": 2/);
  await editor.fill(REFUSED);

  holding = true;
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => held.length).toBeGreaterThan(0);
  saveElsewhere(41);
  await expect.poll(() => landed).toBe(true);
  holding = false;
  for (const send of held) send();

  await expect(
    page.getByRole("alert").filter({ hasText: "compaction" }),
  ).toBeVisible();
  await expect(editor).toHaveValue(REFUSED);
});

test("an agent asked for on a past deploy is refused, not applied @rollout", async ({
  page,
}) => {
  run(null, "stageDeploys:record", {
    stageId: stageId,
    origin: "cli",
    title: "first deploy",
    changes: [],
  });
  await page.goto(`/${projectId}?deploys=1`);
  await expect(page.locator(KEYS_READY)).toBeVisible();
  await page.getByRole("cell", { name: "first deploy" }).click();
  await expect(page.getByText(/^As deployed/)).toBeVisible();

  await page.keyboard.press("ControlOrMeta+j");
  const dock = page.getByRole("complementary");
  await dock.getByRole("textbox").fill("add an agent");
  await page.keyboard.press("Enter");
  // The deploy's view covers the bar, so only a key reaches it.
  await page
    .locator("[data-apply-bar]")
    .getByRole("button", { name: "Apply" })
    .press("Enter");

  await expect(dock.locator("[data-apply-status]")).toContainText(
    "A past deploy is read only.",
  );
});

test("Switch project lists the projects on a page outside any project @rollout", async ({
  page,
}) => {
  await page.goto("/settings/account");
  await expect(page.locator(KEYS_READY)).toBeVisible();

  await page.keyboard.press("ControlOrMeta+p");
  await page.getByRole("option", { name: PROJECT }).click();
  await page.waitForURL(`**/${projectId}`);
});

test.describe("a member", () => {
  let orgId: string;
  let memberProjectId: string;

  test.beforeAll(() => {
    owner = addUser(
      `e2e-lost-owner-${RUN_ID}`,
      `lost-owner-${RUN_ID}@broods.local`,
      "Ada Lovelace",
    );
    orgId = idOf(run(owner, "org/orgs:create", { name: "Member Lab" }));
    convex([
      "run",
      "--identity",
      owner.identity,
      "org/lifecycle:provision",
      JSON.stringify({ orgId: orgId }),
    ]);
    memberProjectId = idOf(run(owner, "project:create", { name: "read-only" }));
    const invitationId = idOf(
      run(owner, "org/invitations:create", {
        orgId: orgId,
        email: STACK_ADMIN.email,
        role: "member",
      }),
    );
    run(STACK_ADMIN, "org/invitations:accept", { invitationId: invitationId });
    run(STACK_ADMIN, "org/orgs:setActive", { orgId: orgId });
  });

  test.afterAll(() => {
    run(STACK_ADMIN, "org/orgs:setActive", { orgId: adminOrg._id });
    if (orgId) run(owner, "org/orgs:remove", { orgId: orgId });
    if (owner) removeUser(owner);
  });

  test("is told the canvas is read only, not that the change was applied @rollout", async ({
    page,
  }) => {
    await page.goto(`/${memberProjectId}`);
    await expect(page.locator(CANVAS_READY)).toBeVisible();
    await expect(page.locator(KEYS_READY)).toBeVisible();
    await page.keyboard.press("ControlOrMeta+j");
    const dock = page.getByRole("complementary");
    await dock.getByRole("textbox").fill("add an agent");
    await page.keyboard.press("Enter");
    await page
      .locator("[data-apply-bar]")
      .getByRole("button", { name: "Apply" })
      .click();

    await expect(dock.locator("[data-apply-status]")).toContainText(
      "Members read the canvas but cannot change it.",
    );
  });
});

async function openConfig(page: Page): Promise<void> {
  await page.goto(`/${projectId}`);
  await page.locator(".react-flow__node-agent").click();
  await page.getByRole("tab", { name: "Config" }).click();
}

function saveElsewhere(maxTurns: number): void {
  run(STACK_ADMIN, "agent/config:update", {
    configId: configId,
    extraConfig: { session: { maxTurns: maxTurns } },
  });
}
