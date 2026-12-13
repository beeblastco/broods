import { expect, test, type Locator } from "@playwright/test";
import type { ObservabilitySpanRow } from "../../../../packages/broods/src/observability-contracts";
import { answerObservabilitySocket, NOW_MS } from "../lib/observabilitySocket";

const TASKS = 40;

for (const reducedMotion of ["no-preference", "reduce"] as const) {
  test(`the task list fades rows only at an edge that has more to scroll to (motion: ${reducedMotion})`, async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: reducedMotion });
    await page.setViewportSize({ width: 1440, height: 900 });
    await answerObservabilitySocket(page, { traces: tasks() });
    await page.goto("/ui-gallery?tab=tracing&range=30d");
    const list = page.locator("[data-scroll-pane]").first();
    await expect(
      list.getByText("mail-intake 1", { exact: true }),
    ).toBeVisible();

    await expect.poll(() => fades(list)).toEqual({ start: "0px", end: "24px" });

    await list.evaluate((pane) => pane.scrollTo(0, 200));
    await expect
      .poll(() => fades(list))
      .toEqual({ start: "24px", end: "24px" });

    await list.evaluate((pane) => pane.scrollTo(0, pane.scrollHeight));
    await expect.poll(() => fades(list)).toEqual({ start: "24px", end: "0px" });
  });
}

async function fades(list: Locator): Promise<{ start: string; end: string }> {
  return list.evaluate((pane) => {
    const style = getComputedStyle(pane);

    return {
      start: style.getPropertyValue("--fade-start"),
      end: style.getPropertyValue("--fade-end"),
    };
  });
}

function tasks(): ObservabilitySpanRow[] {
  return Array.from({ length: TASKS }, (_, index) => {
    const start = NOW_MS - (index + 1) * 3_600_000;

    return {
      traceId: (index + 1).toString(16).padStart(32, "0"),
      spanId: "0000000000000001",
      name: "agent.task",
      kind: "task",
      startTimeMs: start,
      endTimeMs: start + 4_500,
      durationMs: 4_500,
      status: "ok",
      attributes: { "task.input": `mail-intake ${index + 1}` },
    };
  });
}
