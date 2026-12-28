import { expect, test, type Locator } from "@playwright/test";
import type {
  ObservabilityLogEntry,
  ObservabilitySpanRow,
} from "../../../../packages/broods/src/observability-contracts";
import { answerObservabilitySocket, NOW_MS } from "../lib/observabilitySocket";

const LISTS = [
  {
    name: "Tracing",
    path: "/ui-gallery?tab=tracing&range=30d",
    pageSize: 50,
    row: (id: number, text = `row ${id}`): ObservabilitySpanRow => ({
      traceId: id.toString(16).padStart(32, "0"),
      spanId: "0000000000000001",
      name: "agent.task",
      kind: "task",
      startTimeMs: NOW_MS - 100_000 + id * 250,
      endTimeMs: NOW_MS - 99_500 + id * 250,
      durationMs: 500,
      status: "ok",
      attributes: { "task.id": text, "task.input": text },
    }),
    pane: "[data-scroll-pane]",
  },
  {
    name: "Logs",
    path: "/ui-gallery?tab=monitoring",
    pageSize: 100,
    row: (id: number, text = `row ${id}`): ObservabilityLogEntry => ({
      ts: NOW_MS - 100_000 + id * 250,
      level: "INFO",
      eventType: "agent.run",
      message: text,
      service: "core",
    }),
    pane: '[data-slot="resizable-panel"]',
  },
];

for (const { name, pageSize, pane, path, row } of LISTS) {
  test(`${name}: new rows join the top by themselves and never move the row being read`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 700 });
    const history = Array.from({ length: 40 }, (_, index) => row(index));
    const send = await answerObservabilitySocket(page, {
      logs: history.filter((entry) => "ts" in entry),
      traces: history.filter((entry) => "spanId" in entry),
    });
    await page.goto(path);
    const list = page.locator(pane).first();
    const rows = list.locator("[data-row-key]");
    await expect(rows).toHaveCount(40);

    send(row(40));
    await expect(rows.first()).toContainText("row 40");
    expect(await scrollTop(list)).toBe(0);

    await list.evaluate((box) => box.scrollTo(0, 300));
    const read = rows.nth(15);
    await expectStill(read, async () => {
      send(row(41));
      send(row(42));
      await expect(rows).toHaveCount(43);
    });

    await list.evaluate((box) => box.scrollTo(0, 0));
    const picked = rows.nth(2);
    await picked.getByText("row 40").click();
    await expectStill(picked, async () => {
      send(row(43));
      await expect(rows).toHaveCount(44);
    });
    expect(await scrollTop(list)).toBeGreaterThan(0);
  });

  test(`${name}: rows between two whole pixels high do not push the read row away bit by bit`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 700 });
    const history = Array.from({ length: 40 }, (_, index) => row(index));
    const send = await answerObservabilitySocket(page, {
      logs: history.filter((entry) => "ts" in entry),
      traces: history.filter((entry) => "spanId" in entry),
    });
    await page.goto(path);
    const list = page.locator(pane).first();
    const rows = list.locator("[data-row-key]");
    await expect(rows).toHaveCount(40);
    await page.addStyleTag({
      content: "[data-row-key] { height: 36.563px !important; }",
    });
    await list.evaluate((box) => box.scrollTo(0, 300));
    const key = await rows.nth(15).getAttribute("data-row-key");
    const read = list.locator(`[data-row-key="${key}"]`);
    const before = await read.boundingBox();
    expect((before?.height ?? 0) % 1).toBeGreaterThan(0);

    for (let id = 40; id < 60; id += 1) {
      send(row(id));
      await expect(rows).toHaveCount(id + 1);
    }
    const after = await read.boundingBox();
    expect(Math.abs((after?.y ?? 0) - (before?.y ?? 0))).toBeLessThan(1);
  });

  test(`${name}: late rows right above the row being read do not push it away`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 700 });
    const history = Array.from({ length: 40 }, (_, index) => row(index));
    const send = await answerObservabilitySocket(page, {
      logs: history.filter((entry) => "ts" in entry),
      traces: history.filter((entry) => "spanId" in entry),
    });
    await page.goto(path);
    const list = page.locator(pane).first();
    const rows = list.locator("[data-row-key]");
    await expect(rows).toHaveCount(40);
    await list.evaluate((box) => box.scrollTo(0, 300));
    // The first row that shows below the sticky header, not the one behind it.
    const read = await rows.evaluateAll((all) =>
      all.findIndex((one) => {
        const { bottom, left } = one.getBoundingClientRect();

        return one.contains(document.elementFromPoint(left + 5, bottom - 2));
      }),
    );
    expect(read).toBeGreaterThan(0);
    await expectStill(rows.nth(read), async () => {
      for (let late = 0; late < 5; late += 1) {
        const at = NOW_MS - 100_000 + (39 - read) * 250 + 1 + late;
        const entry = row(100 + late);
        send(
          "ts" in entry
            ? { ...entry, ts: at }
            : { ...entry, startTimeMs: at, endTimeMs: at },
        );
      }
      await expect(rows).toHaveCount(45);
    });
  });

  test(`${name}: scrolling up through rows that are not drawn yet shows them one after another`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 700 });
    const history = Array.from({ length: 40 }, (_, index) => row(index));
    const send = await answerObservabilitySocket(page, {
      logs: history.filter((entry) => "ts" in entry),
      traces: history.filter((entry) => "spanId" in entry),
    });
    await page.goto(path);
    const list = page.locator(pane).first();
    const rows = list.locator("[data-row-key]");
    await expect(rows).toHaveCount(40);
    await list.evaluate((box) => box.scrollTo(0, 600));
    const read = rows.nth(20);
    await expectStill(read, async () => {
      for (let id = 40; id < 340; id += 1) send(row(id));
      await expect(rows).not.toHaveCount(40);
    });
    await expect(rows.filter({ hasText: "row 339" })).toHaveCount(0);

    for (let step = 0; step < 100 && (await scrollTop(list)) > 0; step += 1) {
      expect(Math.abs(await jumpOnScrollUp(list, 300))).toBeLessThan(1);
    }
    await expect(rows.first()).toContainText("row 339");
    // The pages drawn on the way are gone again.
    await expect(rows).toHaveCount(pageSize);
  });

  test(`${name}: Home reaches the newest row in one press`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 700 });
    const history = Array.from({ length: 40 }, (_, index) => row(index));
    const send = await answerObservabilitySocket(page, {
      logs: history.filter((entry) => "ts" in entry),
      traces: history.filter((entry) => "spanId" in entry),
    });
    await page.goto(path);
    const list = page.locator(pane).first();
    const rows = list.locator("[data-row-key]");
    await expect(rows).toHaveCount(40);
    await list.evaluate((box) => box.scrollTo(0, 600));
    await rows.filter({ hasText: "row 19" }).getByText("row 19").click();
    for (let id = 40; id < 340; id += 1) send(row(id));
    await expect(rows).not.toHaveCount(40);
    await expect(rows.filter({ hasText: "row 339" })).toHaveCount(0);
    expect(await scrollTop(list)).toBeGreaterThan(0);

    await page.keyboard.press("Home");
    await expect(rows.first()).toContainText("row 339");
    await expect.poll(async () => scrollTop(list)).toBe(0);
  });

  test(`${name}: Home in the search field leaves the row being read in place`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 700 });
    const history = Array.from({ length: 40 }, (_, index) => row(index));
    const send = await answerObservabilitySocket(page, {
      logs: history.filter((entry) => "ts" in entry),
      traces: history.filter((entry) => "spanId" in entry),
    });
    await page.goto(path);
    const list = page.locator(pane).first();
    const rows = list.locator("[data-row-key]");
    await expect(rows).toHaveCount(40);
    await list.evaluate((box) => box.scrollTo(0, 300));
    await page.getByPlaceholder(/^Search (tasks|logs) ·/).click();
    await expectStill(rows.nth(15), async () => {
      await page.keyboard.press("Home");
      send(row(40));
      send(row(41));
      await expect(rows).toHaveCount(42);
    });
  });

  test(`${name}: the very top goes on showing the newest rows while a row further down is open`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 700 });
    const history = Array.from({ length: 40 }, (_, index) => row(index));
    const send = await answerObservabilitySocket(page, {
      logs: history.filter((entry) => "ts" in entry),
      traces: history.filter((entry) => "spanId" in entry),
    });
    await page.goto(path);
    const list = page.locator(pane).first();
    const rows = list.locator("[data-row-key]");
    await expect(rows).toHaveCount(40);
    await rows.nth(35).getByText("row 4").click();
    await list.evaluate((box) => box.scrollTo(0, 0));

    // More than two pages of either list.
    for (let id = 40; id < 300; id += 1) send(row(id));
    await expect(rows.first()).toContainText("row 299");
    expect(await scrollTop(list)).toBe(0);
  });

  test(`${name}: rows landing over an open row at the very top are drawn right above it`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 700 });
    const history = Array.from({ length: 300 }, (_, index) => row(index));
    const send = await answerObservabilitySocket(page, {
      logs: history.filter((entry) => "ts" in entry),
      traces: history.filter((entry) => "spanId" in entry),
    });
    await page.goto(path);
    const list = page.locator(pane).first();
    const rows = list.locator("[data-row-key]");
    await expect(rows.first()).toContainText("row 299");
    // Draws a second page, so the next row to land finds the list as long as it gets.
    await list.evaluate((box) => box.scrollTo(0, box.scrollHeight));
    await expect(rows.nth(2 * pageSize - 1)).toBeAttached();
    await list.evaluate((box) => box.scrollTo(0, 0));
    await expect(rows.first()).toContainText("row 299");
    const open = rows.nth(2);
    await open.getByText("row 297").click();
    await expectStill(open, async () => {
      for (const id of [300, 301, 302]) {
        send(row(id));
        await expect(rows.first()).toContainText(`row ${id}`);
      }
    });
  });

  test(`${name}: a full list does not drop the rows being read`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 700 });
    const history = Array.from({ length: 40 }, (_, index) => row(index));
    const send = await answerObservabilitySocket(page, {
      logs: history.filter((entry) => "ts" in entry),
      traces: history.filter((entry) => "spanId" in entry),
    });
    await page.goto(path);
    const list = page.locator(pane).first();
    const rows = list.locator("[data-row-key]");
    await expect(rows).toHaveCount(40);
    await list.evaluate((box) => box.scrollTo(0, 300));
    // Nothing leaves a list in the second after a page of history.
    await page.clock.setFixedTime(NOW_MS + 5_000);

    // One list full of newer rows, and more than the two pages it draws: those stay.
    await expectStill(rows.nth(15), async () => {
      for (let index = 0; index < 5_400; index += 1) {
        const at = NOW_MS - 80_000 + index * 10;
        const entry = row(40 + index);
        send(
          "ts" in entry
            ? { ...entry, ts: at }
            : { ...entry, startTimeMs: at, endTimeMs: at },
        );
      }
      await expect(list).toContainText("Choose a time range to see older rows");
    });
    await expect(rows.last()).toContainText("row 0");
  });

  test(`${name}: a full list does not drop the rows a filter shows for the ones it hides`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 700 });
    const history = Array.from({ length: 40 }, (_, index) =>
      row(index, index < 5 ? `quiet ${index}` : undefined),
    );
    const send = await answerObservabilitySocket(page, {
      logs: history.filter((entry) => "ts" in entry),
      traces: history.filter((entry) => "spanId" in entry),
    });
    await page.goto(`${path}&q=quiet`);
    const list = page.locator(pane).first();
    const rows = list.locator("[data-row-key]");
    await expect(rows).toHaveCount(5);
    // Nothing leaves a list in the second after a page of history.
    await page.clock.setFixedTime(NOW_MS + 5_000);

    for (let index = 0; index < 5_200; index += 1) {
      const at = NOW_MS - 80_000 + index * 10;
      const entry = row(40 + index);
      send(
        "ts" in entry
          ? { ...entry, ts: at }
          : { ...entry, startTimeMs: at, endTimeMs: at },
      );
    }
    await expect(list).toContainText("Choose a time range to see older rows");
    await expect(rows).toHaveCount(5);
  });
}

// How far off the first row in view is after a scroll up that should move it by `px`.
async function jumpOnScrollUp(list: Locator, px: number): Promise<number> {
  return list.evaluate(async (box, wanted): Promise<number> => {
    const { top } = box.getBoundingClientRect();
    const seen = [...box.querySelectorAll("[data-row-key]")].find(
      (row) => row.getBoundingClientRect().top >= top,
    );
    if (!seen) throw new Error("no row in view");
    const before = seen.getBoundingClientRect().top;
    const moved = Math.min(wanted, box.scrollTop);
    box.scrollBy(0, -wanted);
    for (let frame = 0; frame < 3; frame += 1)
      await new Promise(requestAnimationFrame);

    return seen.getBoundingClientRect().top - before - moved;
  }, px);
}

// `locator` finds its row by position, so the row itself is held by its key while others land.
async function expectStill(
  locator: Locator,
  land: () => Promise<void>,
): Promise<void> {
  const key = await locator.getAttribute("data-row-key");
  const row = locator.page().locator(`[data-row-key="${key}"]`);
  const before = await row.boundingBox();
  await land();
  await expect.poll(async () => (await row.boundingBox())?.y).toBe(before?.y);
}

async function scrollTop(list: Locator): Promise<number> {
  return list.evaluate((box) => box.scrollTop);
}
