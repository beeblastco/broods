import { expect, test, type Browser } from "@playwright/test";
import { checkPerfBaseline, type PerfReading } from "../lib/perfBaseline";
import {
  BASE_URL,
  hasProbe,
  MISSING_PROBE,
  readProjectId,
  SIGNED_IN_CONTEXT,
} from "../lib/session";

interface LoadPage {
  name: string;
  path: string;
}

interface Visit {
  ready: number;
  convexResult: number | undefined;
  liveOpen: number | undefined;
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
// Past every page's last connection on the stack, with room for a slow runner.
const SETTLE_MS = 1_500;
const ON_STACK = ["localhost", "127.0.0.1"].includes(
  new URL(BASE_URL).hostname,
);

const PROJECT_PAGES: LoadPage[] = [
  { name: "Architecture", path: "" },
  { name: "Monitoring", path: "/dashboard?tab=monitoring" },
  { name: "Tracing", path: "/dashboard?tab=tracing" },
  { name: "Usage", path: "/dashboard?tab=usage" },
  { name: "Billing", path: "/dashboard?tab=billing" },
  { name: "RuntimeKey", path: "/dashboard?tab=api-key" },
  { name: "Scheduler", path: "/scheduler" },
  { name: "Sandbox", path: "/sandbox" },
  { name: "Snapshots", path: "/sandbox?tab=snapshots" },
  { name: "Settings", path: "/settings" },
  { name: "SettingsGit", path: "/settings?tab=git" },
  { name: "SettingsVariables", path: "/settings?tab=variables" },
  { name: "SettingsKeys", path: "/settings?tab=keys" },
  { name: "SettingsWebhooks", path: "/settings?tab=webhooks" },
  { name: "SettingsPolicies", path: "/settings?tab=policies" },
];
const ACCOUNT_PAGES: LoadPage[] = [
  { name: "Projects", path: "/projects" },
  { name: "Org", path: "/settings/org" },
  { name: "OrgUsage", path: "/settings/org?tab=usage" },
  { name: "OrgMembers", path: "/settings/org?tab=members" },
  { name: "OrgRoles", path: "/settings/org?tab=roles" },
  { name: "OrgApiAccess", path: "/settings/org?tab=api-access" },
  { name: "Account", path: "/settings/account" },
];

test.skip(!hasProbe(), MISSING_PROBE);

test("every page has its content and its connections inside the load bar, cold", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const projectId = readProjectId();
  const pages = [
    ...PROJECT_PAGES.map((page) => ({
      name: page.name,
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

  for (const page of pages) {
    // The faster of two cold visits counts: a shared runner swings by hundreds of ms.
    let best: Visit | undefined;
    for (let visit = 0; visit < COLD_VISITS; visit++) {
      const seen = await coldVisit(browser, page.path);
      if (!best || seen.ready < best.ready) best = seen;
    }
    expect(best?.ready, `${page.name}: content never settled`).toBeGreaterThan(
      0,
    );
    if (!best) continue;
    readings[`load.ready.${page.name}`] = timing(best.ready);
    slowestConvex = Math.max(slowestConvex, best.convexResult ?? 0);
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

async function coldVisit(browser: Browser, path: string): Promise<Visit> {
  const context = await browser.newContext(SIGNED_IN_CONTEXT);
  const page = await context.newPage();
  const client = await context.newCDPSession(page);
  await client.send("Network.enable");
  let origin: number | undefined;
  const sockets = new Map<
    string,
    { url: string; open?: number; frames: number[] }
  >();
  client.on("Network.requestWillBeSent", (event) => {
    if (event.type === "Document") origin ??= event.timestamp;
  });
  client.on("Network.webSocketCreated", (event) => {
    sockets.set(event.requestId, { url: event.url, frames: [] });
  });
  client.on("Network.webSocketHandshakeResponseReceived", (event) => {
    const socket = sockets.get(event.requestId);
    if (socket) socket.open = event.timestamp;
  });
  client.on("Network.webSocketFrameReceived", (event) => {
    sockets.get(event.requestId)?.frames.push(event.timestamp);
  });
  await page.addInitScript(watchContentReady);
  await page.goto(path, { waitUntil: "commit" });
  await page.waitForTimeout(SETTLE_MS);
  const ready = await page.evaluate(() => window.loadBarReady ?? 0);
  await context.close();

  const since = (timestamp: number | undefined): number | undefined =>
    timestamp === undefined || origin === undefined
      ? undefined
      : (timestamp - origin) * 1000;
  const all = [...sockets.values()];
  const convex = all.find((socket) => socket.url.includes("/sync"));

  return {
    ready: ready,
    // The first frame only acknowledges the connect; the second carries query results.
    convexResult: since(convex?.frames[1]),
    liveOpen: since(all.find((socket) => socket !== convex)?.open),
  };
}

// Runs in the page. Ready is the last time the page went from waiting to shown: a heading
// or the canvas is up, with no skeleton and no "Loading" line left.
function watchContentReady(): void {
  let queued = false;
  const check = (): void => {
    queued = false;
    const shown =
      document.querySelector("h1, .react-flow__viewport") !== null &&
      document.querySelector('[data-slot="skeleton"]') === null &&
      !/Loading(…|\.\.\.)/.test(document.body?.innerText ?? "");
    if (!shown) window.loadBarReady = undefined;
    else window.loadBarReady ??= performance.now();
  };
  new MutationObserver(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(check);
  }).observe(document, {
    childList: true,
    subtree: true,
    characterData: true,
  });
}
