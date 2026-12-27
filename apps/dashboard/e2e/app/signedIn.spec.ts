import { expect, test, type Request } from "@playwright/test";
import {
  CANVAS_READY,
  hasProbe,
  MISSING_PROBE,
  PROJECT_PATH,
  probeAccount,
  readProjectId,
} from "../lib/session";

test.skip(!hasProbe(), MISSING_PROBE);

// Any project counts: home opens the most recently updated one.
test("the home route opens the caller's project @rollout", async ({ page }) => {
  const settingsFetches: string[] = [];
  page.on("request", (request: Request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/settings/")) settingsFetches.push(pathname);
  });

  await page.goto("/");
  await page.waitForURL((url) => PROJECT_PATH.test(url.pathname));
  await expect(page.locator(CANVAS_READY)).toBeVisible();
  expect(settingsFetches, "home prefetches no account page").toEqual([]);
});

// @rollout: the canvas reads agent.config.canvasBadges, which dev has only after the merge.
test("a cold project load is one document, no server action, no logo fetch @rollout", async ({
  page,
}) => {
  const requests: Request[] = [];
  page.on("request", (request: Request) => requests.push(request));

  await page.goto(`/${readProjectId()}`);
  await page.locator(CANVAS_READY).waitFor();
  // A history write on load would discard a header click made meanwhile.
  await expect(page.getByRole("button", { name: "Development" })).toBeVisible();
  expect(page.url()).not.toContain("stage=");

  const urls = (keep: (request: Request) => boolean): string[] =>
    requests.filter(keep).map((request) => request.url());
  expect(
    urls((request) => request.resourceType() === "document"),
    "one document per cold load",
  ).toHaveLength(1);
  expect(
    urls((request) => "next-action" in request.headers()),
    "the session resolves on the server",
  ).toEqual([]);
  // A full prefetch has no prefetch header, but the page's own route is never prefetched.
  const ownPath = new URL(page.url()).pathname;
  expect(
    urls(
      (request) =>
        request.headers()["rsc"] === "1" &&
        !request.headers()["next-router-prefetch"] &&
        new URL(request.url()).pathname === ownPath,
    ),
    "the stage param must not refetch the route",
  ).toEqual([]);
  expect(
    urls((request) => request.url().includes("/assets/logo/")),
    "the logo is inline",
  ).toEqual([]);
});

test("a sidebar link between project pages and tabs asks the server for no route", async ({
  page,
}) => {
  const projectId = readProjectId();
  await page.goto(`/${projectId}`);
  await page.locator(CANVAS_READY).waitFor();
  const sidebar = page.locator('[data-hydrated="true"]').first();
  await sidebar.waitFor();
  const routeFetches: string[] = [];
  page.on("request", (request: Request) => {
    // The project switcher warms other projects; only this project's routes count.
    const ownRoute = new URL(request.url()).pathname.startsWith(
      `/${projectId}`,
    );
    if (ownRoute && request.headers()["rsc"] === "1")
      routeFetches.push(request.url());
  });

  await sidebar.getByRole("link", { name: "Settings" }).click();
  await expect(page).toHaveURL(new RegExp(`/${projectId}/settings`));
  await expect(
    page.getByRole("heading", { level: 1, name: "General" }),
  ).toBeAttached();
  await sidebar.getByRole("link", { name: "Keys" }).click();
  await expect(page).toHaveURL(/tab=keys/);
  await expect(
    page.getByRole("heading", { level: 1, name: "Keys" }),
  ).toBeAttached();
  await sidebar.getByRole("link", { name: "Settings" }).click();
  await expect(
    page.getByRole("heading", { level: 1, name: "General" }),
  ).toBeAttached();
  await page.goBack();
  await expect(
    page.getByRole("heading", { level: 1, name: "Keys" }),
  ).toBeAttached();
  await sidebar.getByRole("link", { name: "Architecture" }).click();
  await page.locator(CANVAS_READY).waitFor();

  expect(routeFetches, "the browser switches the page itself").toEqual([]);
});

// @rollout: the stage name reads dashboardReads.stages, which dev has only after the merge.
test("a page off the canvas subscribes to no palette data until the palette is wanted @rollout", async ({
  page,
}) => {
  const sent: string[] = [];
  page.on("websocket", (socket) => {
    if (!/\/api\/[^/]+\/sync$/.test(new URL(socket.url()).pathname)) return;
    socket.on("framesent", (frame) => sent.push(String(frame.payload)));
  });
  const subscribed = (udfPath: string): boolean =>
    sent.some((payload) => payload.includes(`"udfPath":"${udfPath}"`));

  await page.goto(`/${readProjectId()}/settings`);
  // The stage name is a query result: by now every query the shell mounts with has gone out.
  await expect(page.getByRole("button", { name: "Development" })).toBeVisible();
  expect(
    subscribed("canvas:getByProject"),
    "the canvas layout waits for the palette",
  ).toBe(false);
  expect(
    subscribed("agent/crons:listForProject"),
    "the crons wait for the palette",
  ).toBe(false);

  // React can still hold the streamed copy of the header in a hidden div.
  await page.locator("[data-palette-trigger] >> visible=true").click();
  await expect(page.getByRole("dialog")).toContainText("Go to");
  await expect
    .poll(() => subscribed("canvas:getByProject"), {
      message: "opening the palette subscribes its rows",
    })
    .toBe(true);
});

test("a segment that is no project id is the not-found page", async ({
  page,
}) => {
  await page.goto("/not-a-project");
  await expect(
    page.getByRole("heading", { name: "Page not found" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Back to projects" }),
  ).toBeVisible();
});

test("the API access panel shows the gateway it reaches as the base URL @rollout", async ({
  page,
}) => {
  await page.goto("/settings/org?tab=api-access&sel=account");
  await expect(
    page.getByRole("button", { name: /^Base URL\s*https?:\/\/\S+$/ }),
  ).toBeVisible();
  await expect(page.getByText(/Set NEXT_PUBLIC_BROODS_BASE_URL/)).toHaveCount(
    0,
  );
});

// A stack's admin only: a rename of the shared dev probe would race other runs.
test("a saved display name shows in the sidebar user menu @rollout", async ({
  page,
}) => {
  test.skip(
    !probeAccount.adminKey,
    "Renames the stack's admin; set E2E_ADMIN_KEY",
  );
  await page.goto("/settings/account");
  const nameInput = page.getByLabel("Display name");
  const before = await nameInput.inputValue();
  const renamed = `Renamed ${Date.now().toString(36)}`;
  const userMenu = page.locator(
    '[data-slot="sidebar-container"][data-hydrated="true"] [data-slot="sidebar-footer"]',
  );

  try {
    await nameInput.fill(renamed);
    await nameInput.press("Escape");
    await expect(nameInput).toHaveValue(before);
    await expect(nameInput).toBeFocused();

    await nameInput.fill(renamed);
    await nameInput.press("Enter");
    await expect(userMenu).toContainText(renamed);
  } finally {
    await nameInput.fill(before);
    await nameInput.press("Enter");
    await expect(userMenu).toContainText(before);
  }
});
