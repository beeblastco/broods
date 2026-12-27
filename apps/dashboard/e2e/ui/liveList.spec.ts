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
    row: (id: number): ObservabilitySpanRow => ({
      traceId: id.toString(16).padStart(32, "0"),
      spanId: "0000000000000001",
      name: "agent.task",
      kind: "task",
      startTimeMs: NOW_MS - 100_000 + id * 1_000,
      endTimeMs: NOW_MS - 99_500 + id * 1_000,
      durationMs: 500,
      status: "ok",
      attributes: { "task.id": `row ${id}`, "task.input": `row ${id}` },
    }),
    pane: "[data-scroll-pane]",
  },
  {
    name: "Logs",
    path: "/ui-gallery?tab=monitoring",
    row: (id: number): ObservabilityLogEntry => ({
      ts: NOW_MS - 100_000 + id * 1_000,
      level: "INFO",
      eventType: "agent.run",
      message: `row ${id}`,
      service: "core",
    }),
    pane: '[data-slot="resizable-panel"]',
  },
];

for (const { name, pane, path, row } of LISTS) {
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
