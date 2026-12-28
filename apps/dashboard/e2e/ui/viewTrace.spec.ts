import { expect, test, type Page } from "@playwright/test";
import type {
  ObservabilityLogEntry,
  ObservabilitySpanRow,
} from "../../../../packages/broods/src/observability-contracts";
import {
  answerObservabilitySocket,
  NOW_MS,
  TRACE_NOT_FOUND,
} from "../lib/observabilitySocket";

// Tracing's first page holds 50: the target is its last row.
const TASKS = 60;
const TARGET_TASK = 50;
const OLD_TASK = 200;
const LIVE_TASK = 300;

test.beforeEach(async ({ page }) => {
  await answerObservabilitySocket(page, {
    logs: logEntries(),
    traces: spanRows(),
    byId: [spanRow(OLD_TASK, NOW_MS - 3 * 86_400_000)],
  });
});

test("View trace opens Tracing on the task without sliding the page", async ({
  page,
}) => {
  await page.goto("/ui-gallery?tab=monitoring");

  const targetLog = page.getByRole("cell", { name: `run ${TARGET_TASK}` });
  await targetLog.waitFor();
  await page.getByRole("searchbox", { name: "Search" }).fill("run");
  await expect(page).toHaveURL(/q=run/);
  await targetLog.click();
  expect(await shiftedOutsidePanels(page)).toEqual([]);

  await page.getByRole("button", { name: "View trace" }).click();

  await expect(page).toHaveURL(
    new RegExp(`\\?tab=tracing&trace=${traceId(TARGET_TASK)}`),
  );
  expect(page.url()).not.toContain("q=");
  await expect(page.locator(`#task-${traceId(TARGET_TASK)}`)).toBeInViewport();
  expect(await shiftedOutsidePanels(page)).toEqual([]);
});

test("a Tracing link opens its search, range and task, and ignores a bad param", async ({
  page,
}) => {
  await page.goto(
    `/ui-gallery?tab=tracing&q=task&range=30d&trace=${traceId(5)}&from=abc`,
  );

  await expect(page.getByRole("searchbox", { name: "Search" })).toHaveValue(
    "task",
  );
  await expect(
    page.getByRole("button", { name: "30d", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(`#task-${traceId(5)}`)).toHaveAttribute(
    "aria-current",
    "true",
  );

  await page.locator(`#task-${traceId(7)}`).click();
  await expect(page).toHaveURL(new RegExp(`trace=${traceId(7)}`));
});

test("a link to a run older than the default hour opens that run", async ({
  page,
}) => {
  await page.goto(`/ui-gallery?tab=tracing&trace=${traceId(OLD_TASK)}`);

  await expect(page.locator(`#task-${traceId(OLD_TASK)}`)).toHaveAttribute(
    "aria-current",
    "true",
  );
  await expect(page.getByText("is not available")).toHaveCount(0);
});

test("a link to a run still going opens it from the live rows", async ({
  page,
}) => {
  await answerObservabilitySocket(page, {
    traces: spanRows(),
    live: [{ ...spanRow(LIVE_TASK, NOW_MS - 5_000), status: "running" }],
  });
  await page.goto(`/ui-gallery?tab=tracing&trace=${traceId(LIVE_TASK)}`);

  await expect(page.locator(`#task-${traceId(LIVE_TASK)}`)).toHaveAttribute(
    "aria-current",
    "true",
  );
  await expect(page.getByText("is not available")).toHaveCount(0);
});

test("a link to a run whose root is not stored yet says so", async ({
  page,
}) => {
  await answerObservabilitySocket(page, {
    traces: spanRows(),
    byId: [
      { ...spanRow(LIVE_TASK, NOW_MS), name: "model.step", kind: "model.step" },
    ],
  });
  await page.goto(`/ui-gallery?tab=tracing&trace=${traceId(LIVE_TASK)}`);

  await expect(
    page.getByText("Its run is still going, or it stopped"),
  ).toBeVisible();
});

test("a linked trace leaves the list loading its older runs", async ({
  page,
}) => {
  await answerObservabilitySocket(page, {
    traces: [spanRow(1, NOW_MS - 60_000)],
    byId: [spanRow(2, NOW_MS - 120_000)],
    older: [spanRow(3, NOW_MS - 180_000)],
  });
  await page.goto(`/ui-gallery?tab=tracing&trace=${traceId(2)}`);

  await expect(page.locator(`#task-${traceId(2)}`)).toBeVisible();
  await expect(page.locator(`#task-${traceId(3)}`)).toBeVisible();
});

for (const isPicked of [false, true]) {
  test(`the ${isPicked ? "picked" : "newest"} run stays open when an older page brings its first run`, async ({
    page,
  }) => {
    const attributes = { "task.root_id": "task-asked" };
    const resumed = { ...spanRow(LIVE_TASK, NOW_MS), attributes: attributes };
    const asked = spanRow(OLD_TASK, NOW_MS - 7_200_000);
    await answerObservabilitySocket(page, {
      traces: [resumed, ...spanRows()],
      older: [{ ...asked, attributes: { "task.id": "task-asked" } }],
    });
    await page.goto("/ui-gallery?tab=tracing&range=30d");
    const newest = page.locator(`#task-${traceId(LIVE_TASK)}`);
    if (isPicked) await newest.click();
    await expect(newest).toHaveAttribute("aria-current", "true");

    const whole = page.locator(`#task-${traceId(OLD_TASK)}`);
    await expect(async () => {
      await page
        .locator("[data-scroll-pane]")
        .first()
        .evaluate((pane) => pane.scrollTo(0, pane.scrollHeight));
      await expect(whole).toHaveAttribute("aria-current", "true", {
        timeout: 500,
      });
    }).toPass();
    await expect(newest).toHaveCount(0);
  });
}

test("j steps on from an open run that is no longer drawn, through its subagents", async ({
  page,
}) => {
  const subagents = [501, 502].map((task): ObservabilitySpanRow => ({
    ...spanRow(task, NOW_MS - 70 * 60_000 + task),
    kind: "subtask",
    attributes: { "parent.trace_id": traceId(70) },
  }));
  await answerObservabilitySocket(page, {
    traces: [
      ...Array.from({ length: 80 }, (_, index) =>
        spanRow(index + 1, NOW_MS - (index + 1) * 60_000),
      ),
      ...subagents,
    ],
  });
  await page.goto("/ui-gallery?tab=tracing&range=30d");
  const list = page.locator("[data-scroll-pane]").first();
  const rows = list.locator("[data-row-key]");
  await expect(rows).toHaveCount(50);
  const open = page.locator(`#task-${traceId(70)}`);
  await expect(async () => {
    await list.evaluate((pane) => pane.scrollTo(0, pane.scrollHeight));
    await expect(open).toBeVisible({ timeout: 500 });
  }).toPass();
  await open.click();
  await expect(open).toHaveAttribute("aria-current", "true");

  for (const task of [501, 502, 71]) {
    await list.evaluate((pane) => pane.scrollTo(0, 0));
    await expect(rows).toHaveCount(50);
    await page.keyboard.press("j");
    const next = page.locator(`#task-${traceId(task)}`);
    await expect(next).toHaveAttribute("aria-current", "true");
    await expect(next).toBeInViewport();
  }
});

test("the next run opens in view, also when 300 newer rows are hidden above", async ({
  page,
}) => {
  const chat = { agentId: "agent-1", conversationKey: "chat" };
  const failed = { ...spanRow(1, NOW_MS - 60_000), ...chat };
  const send = await answerObservabilitySocket(page, {
    traces: [
      { ...failed, status: "error" },
      ...Array.from({ length: 119 }, (_, index) =>
        spanRow(index + 2, NOW_MS - (index + 2) * 60_000),
      ),
    ],
  });
  await page.goto("/ui-gallery?tab=tracing&range=30d");
  const list = page.locator("[data-scroll-pane]").first();
  const rows = list.locator("[data-row-key]");
  await page.locator(`#task-${traceId(1)}`).click();
  await list.evaluate((pane) => pane.scrollTo(0, pane.scrollHeight));
  await expect(rows.nth(99)).toBeAttached();
  await list.evaluate((pane) => pane.scrollTo(0, 1_500));

  for (let index = 1; index <= 300; index += 1)
    send(spanRow(1_000 + index, NOW_MS - 50_000 + index * 100));
  // Sent last, so its button says that all are in. Its place is between the hidden ones.
  send({ ...spanRow(2_000, NOW_MS - 39_950), ...chat });
  await page.getByRole("button", { name: "Next run" }).click();
  const next = page.locator(`#task-${traceId(2_000)}`);
  await expect(next).toHaveAttribute("aria-current", "true");
  await expect(next).toBeInViewport();
  await expect(page.locator(`#task-${traceId(1_300)}`)).toHaveCount(0);
});

test("a link opens an older run in view while another run is open at the top", async ({
  page,
}) => {
  await page.goto("/ui-gallery?tab=tracing&range=30d");
  const rows = page
    .locator("[data-scroll-pane]")
    .first()
    .locator("[data-row-key]");
  const open = page.locator(`#task-${traceId(3)}`);
  await open.click();
  await expect(open).toHaveAttribute("aria-current", "true");
  await expect(rows).toHaveCount(TARGET_TASK);

  await page.evaluate(
    (trace) =>
      window.history.pushState(
        null,
        "",
        `?tab=tracing&range=30d&trace=${trace}`,
      ),
    traceId(TASKS - 2),
  );
  const linked = page.locator(`#task-${traceId(TASKS - 2)}`);
  await expect(linked).toHaveAttribute("aria-current", "true");
  await expect(linked).toBeInViewport();
});

test("refreshing during a lookup by id asks for the trace again", async ({
  page,
}) => {
  await answerObservabilitySocket(page, {
    byId: [spanRow(OLD_TASK, NOW_MS - 3 * 86_400_000)],
    stallLookup: true,
  });
  await page.goto(`/ui-gallery?tab=tracing&trace=${traceId(OLD_TASK)}`);
  // The list itself is loaded, so this wait is the lookup's.
  await expect(page.locator('[data-history-state="loaded"]')).toBeVisible();
  await expect(page.getByText("Loading traces")).toBeVisible();
  await page.getByTitle("Refresh traces").click();

  await expect(page.locator(`#task-${traceId(OLD_TASK)}`)).toHaveAttribute(
    "aria-current",
    "true",
  );
});

for (const [listed, traces] of [
  ["a full", spanRows()],
  ["an empty", []],
] as const) {
  test(`a link to a trace the stage does not have says so once over ${listed} list`, async ({
    page,
  }) => {
    await answerObservabilitySocket(page, { traces: [...traces] });
    await page.goto(`/ui-gallery?tab=tracing&trace=${traceId(999)}`);

    await expect(page.getByText("is not available")).toBeVisible();
    await expect(page.getByText(TRACE_NOT_FOUND)).toHaveCount(1);

    await page.getByRole("button", { name: "Dismiss" }).click();
    await expect(page.getByText(TRACE_NOT_FOUND)).toHaveCount(0);
  });
}

test("a log line the search hides drops its strip marker and panel", async ({
  page,
}) => {
  await page.goto("/ui-gallery?tab=monitoring");
  const marker = page.locator("span.w-px.bg-destructive");

  await page.getByRole("cell", { name: "run 13" }).click();
  await expect(marker).toHaveCount(1);
  await expect(page.getByRole("button", { name: "View trace" })).toBeVisible();

  await page.getByRole("searchbox", { name: "Search" }).fill("level:error ");
  await expect(page.getByRole("cell", { name: "run 13" })).toHaveCount(0);
  await expect(marker).toHaveCount(0);
  await expect(page.getByRole("button", { name: "View trace" })).toHaveCount(0);
});

function logEntries(): ObservabilityLogEntry[] {
  return Array.from({ length: TASKS }, (_, index) => {
    const task = index + 1;
    // Newest, so it is the table's first row and opening it needs no scroll.
    const age = task === TARGET_TASK ? 0 : task;

    return {
      ts: NOW_MS - age * 1_000,
      level: "INFO",
      eventType: "agent.run",
      message: `run ${task}`,
      traceId: traceId(task),
      service: "core",
    };
  });
}

async function shiftedOutsidePanels(page: Page): Promise<string[]> {
  return await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("*")]
      .filter(
        (element) =>
          element.scrollTop > 0 &&
          !element.closest('[data-slot="resizable-panel"], [data-scroll-pane]'),
      )
      .map(
        (element) =>
          `${element.tagName} .${String(element.className)} scrollTop=${element.scrollTop} scrollHeight=${element.scrollHeight} clientHeight=${element.clientHeight}`,
      ),
  );
}

function spanRow(task: number, start: number): ObservabilitySpanRow {
  return {
    traceId: traceId(task),
    spanId: task.toString(16).padStart(16, "0"),
    name: "agent.task",
    kind: "task",
    startTimeMs: start,
    endTimeMs: start + 2_000,
    durationMs: 2_000,
    status: "ok",
    attributes: { "task.input": `task ${task}` },
  };
}

function spanRows(): ObservabilitySpanRow[] {
  return Array.from({ length: TASKS }, (_, index) =>
    spanRow(index + 1, NOW_MS - (index + 1) * 60_000),
  );
}

function traceId(task: number): string {
  return task.toString(16).padStart(32, "0");
}
