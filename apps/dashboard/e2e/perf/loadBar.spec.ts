import { expect, test, type Browser } from "@playwright/test";
import {
  checkPerfBaseline,
  withinBaseline,
  type PerfReading,
} from "../lib/perfBaseline";
import {
  hasProbe,
  MISSING_PROBE,
  probeAccount,
  readProjectId,
  SIGNED_IN_CONTEXT,
} from "../lib/session";

interface LoadPage {
  name: string;
  path: string;
  /** The page opens the observability socket, so a load that never opens it fails. */
  live?: true;
}

interface Socket {
  url: string;
  open?: number;
  frames: number[];
}

interface Visit {
  ready: number;
  convexResult: number;
  liveOpen: number | undefined;
  devServer: boolean;
}

declare global {
  interface Window {
    loadBarReady?: number;
  }
}

// The bar a cold load is held to on the stack: its content on screen, its Convex data in and
// its live socket open. A deployment adds the runner's round trips, so it is only reported.
const LOAD_BAR_MS = 500;
const COLD_VISITS = 2;
// A deployment takes seconds where the stack takes a few hundred ms.
const READY_TIMEOUT_MS = 30_000;
// Held after the page looks done: one that falls back to loading restarts its clock.
const SETTLE_MS = 1_000;
// The admin key signs in to the stack only, as in `checkPerfBaseline`.
const ON_STACK = Boolean(probeAccount.adminKey);

const PROJECT_PAGES: LoadPage[] = [
  { name: "Architecture", path: "" },
  { name: "Monitoring", path: "/dashboard?tab=monitoring", live: true },
  { name: "Tracing", path: "/dashboard?tab=tracing", live: true },
  { name: "Usage", path: "/dashboard?tab=usage", live: true },
  { name: "Billing", path: "/dashboard?tab=billing" },
  { name: "RuntimeKey", path: "/dashboard?tab=api-key" },
  { name: "Scheduler", path: "/scheduler" },
  { name: "Sandbox", path: "/sandbox" },
  { name: "Snapshots", path: "/sandbox?tab=snapshots" },
  { name: "SandboxSecurity", path: "/sandbox?tab=security" },
  { name: "SandboxNetworking", path: "/sandbox?tab=networking" },
  { name: "Settings", path: "/settings" },
  { name: "SettingsGit", path: "/settings?tab=git" },
  { name: "SettingsVariables", path: "/settings?tab=variables" },
  { name: "SettingsKeys", path: "/settings?tab=keys" },
  { name: "SettingsWebhooks", path: "/settings?tab=webhooks" },
  { name: "SettingsPolicies", path: "/settings?tab=policies" },
  { name: "SettingsDanger", path: "/settings?tab=danger" },
];
const ACCOUNT_PAGES: LoadPage[] = [
  { name: "Projects", path: "/projects" },
  { name: "Org", path: "/settings/org" },
  { name: "OrgUsage", path: "/settings/org?tab=usage" },
  { name: "OrgBilling", path: "/settings/org?tab=billing" },
  { name: "OrgMembers", path: "/settings/org?tab=members" },
  { name: "OrgRoles", path: "/settings/org?tab=roles" },
  { name: "OrgPolicies", path: "/settings/org?tab=policies" },
  { name: "OrgPermissions", path: "/settings/org?tab=permissions" },
  { name: "OrgApiAccess", path: "/settings/org?tab=api-access" },
  { name: "OrgDanger", path: "/settings/org?tab=danger" },
  { name: "Account", path: "/settings/account" },
  { name: "AccountDanger", path: "/settings/account?tab=danger" },
];

test.skip(!hasProbe(), MISSING_PROBE);

test("every page has its content and its connections inside the load bar, cold", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const projectId = readProjectId();
  const pages = [
    ...PROJECT_PAGES.map((page) => ({
      ...page,
      path: `/${projectId}${page.path}`,
    })),
    ...ACCOUNT_PAGES,
  ];
  const readings: Record<string, PerfReading> = {};
  let slowestConvex = 0;
  const timing = (value: number): PerfReading => ({
    value: Math.round(value),
    gate: "informational",
    maxRegressionPct: 30,
    slack: 60,
    ceiling: ON_STACK ? LOAD_BAR_MS : undefined,
  });

  const passes = (name: string, visit: Visit): boolean =>
    withinBaseline(`load.ready.${name}`, timing(visit.ready)) &&
    withinBaseline("load.convex.slowest", timing(visit.convexResult)) &&
    (visit.liveOpen === undefined ||
      withinBaseline(`load.live.${name}`, timing(visit.liveOpen)));

  for (const page of pages) {
    // The faster of two cold visits counts: a shared runner swings by hundreds of ms. A visit
    // still loading after the settle wait reads 0 and is no candidate. A first visit that
    // already passes needs no second, since the faster one could only pass too.
    let best: Visit | undefined;
    for (let visit = 0; visit < COLD_VISITS; visit++) {
      const seen = await coldVisit(browser, page);
      test.skip(seen.devServer, "next dev compiles on demand; run on a build");
      if (seen.ready > 0 && (!best || seen.ready < best.ready)) best = seen;
      if (best && passes(page.name, best)) break;
    }
    expect(best, `${page.name}: content never settled`).toBeDefined();
    if (!best) continue;
    readings[`load.ready.${page.name}`] = timing(best.ready);
    slowestConvex = Math.max(slowestConvex, best.convexResult);
    if (best.liveOpen !== undefined)
      readings[`load.live.${page.name}`] = timing(best.liveOpen);
  }
  readings["load.convex.slowest"] = timing(slowestConvex);

  console.log(
    Object.entries(readings)
      .map(([name, reading]) => `${name.padEnd(34)} ${reading.value} ms`)
      .join("\n"),
  );
  checkPerfBaseline("load bar", readings);
});

async function coldVisit(browser: Browser, target: LoadPage): Promise<Visit> {
  const context = await browser.newContext(SIGNED_IN_CONTEXT);
  const page = await context.newPage();
  const client = await context.newCDPSession(page);
  await client.send("Network.enable");
  let origin: number | undefined;
  const sockets = new Map<string, Socket>();
  client.on("Network.requestWillBeSent", (event): void => {
    if (event.type === "Document") origin ??= event.timestamp;
  });
  client.on("Network.webSocketCreated", (event): void => {
    sockets.set(event.requestId, { url: event.url, frames: [] });
  });
  client.on("Network.webSocketHandshakeResponseReceived", (event): void => {
    const socket = sockets.get(event.requestId);
    if (socket) socket.open = event.timestamp;
  });
  client.on("Network.webSocketFrameReceived", (event): void => {
    sockets.get(event.requestId)?.frames.push(event.timestamp);
  });
  await page.addInitScript(watchContentReady);
  await page.goto(target.path, { waitUntil: "commit" });
  const readyAt = (): Promise<number> =>
    page.evaluate((): number => window.loadBarReady ?? 0);
  const convex = (): Socket | undefined =>
    [...sockets.values()].find((socket) => socket.url.includes("/sync"));
  const live = (): Socket | undefined =>
    [...sockets.values()].find((socket) =>
      socket.url.includes("/observability/ws"),
    );
  // The first Convex frame only acknowledges the connect; the second carries query results.
  const missing = async (): Promise<string> =>
    [
      (await readyAt()) > 0 ? null : "content",
      convex()?.frames[1] === undefined ? "a Convex result" : null,
      target.live && live()?.open === undefined ? "the live socket" : null,
    ]
      .filter(Boolean)
      .join(", ");
  await expect
    .poll(missing, {
      message: `${target.name} never had all it loads`,
      timeout: READY_TIMEOUT_MS,
    })
    .toBe("");
  await page.waitForTimeout(SETTLE_MS);
  const ready = await readyAt();
  await context.close();

  const since = (timestamp: number | undefined): number =>
    ((timestamp ?? 0) - (origin ?? 0)) * 1000;
  const liveOpen = live()?.open;

  return {
    ready: ready,
    convexResult: since(convex()?.frames[1]),
    liveOpen: liveOpen === undefined ? undefined : since(liveOpen),
    devServer: [...sockets.values()].some((socket) =>
      socket.url.includes("/_next/hmr"),
    ),
  };
}

// Runs in the page. Ready is the last time the page went from waiting to shown: a heading
// or the canvas is up, with no skeleton and no "Loading …" line left.
function watchContentReady(): void {
  let queued = false;
  const check = (): void => {
    queued = false;
    const shown =
      document.querySelector("h1, .react-flow__viewport") !== null &&
      document.querySelector('[data-slot="skeleton"]') === null &&
      !/Loading[^\n…]{0,60}(…|\.\.\.)/.test(document.body?.innerText ?? "");
    if (!shown) window.loadBarReady = undefined;
    else window.loadBarReady ??= performance.now();
  };
  new MutationObserver((): void => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(check);
  }).observe(document, {
    childList: true,
    subtree: true,
    characterData: true,
  });
}
