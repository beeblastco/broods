import { expect, test, type Page } from "@playwright/test";
import type {
  ObservabilityClientMessage,
  ObservabilitySpanRow,
} from "../../../../packages/broods/src/observability-contracts";
import { NOW_MS } from "../lib/observabilitySocket";

const TASK_ID = "ws-late-1";
const LATE_TRACE = "a".repeat(32);
const OTHER_TRACE = "b".repeat(32);

test("a task: link lists its run when it arrives after the history loaded", async ({
  page,
}) => {
  const subscribes = await answerTraces(page, (subscribe) =>
    subscribe === 1
      ? { history: [], live: [run(LATE_TRACE, TASK_ID), run(OTHER_TRACE)] }
      : { history: [], live: [] },
  );
  await page.goto(`/ui-gallery?tab=tracing&q=task:${TASK_ID}`);

  await expect(page.locator(`#task-${LATE_TRACE}`)).toBeVisible();
  await expect(page.locator(`#task-${OTHER_TRACE}`)).toHaveCount(0);
  await expect(page.getByRole("button", { name: /new runs/ })).toHaveCount(0);
  expect(subscribes()).toBe(1);
});

test("a task: link asks history again once when its run is not there yet", async ({
  page,
}) => {
  const subscribes = await answerTraces(page, (subscribe) => ({
    history: subscribe === 1 ? [] : [run(LATE_TRACE, TASK_ID)],
    live: [],
  }));
  await page.goto(`/ui-gallery?tab=tracing&q=task:${TASK_ID}`);
  await expect.poll(subscribes).toBe(1);
  await expect(page.locator(`#task-${LATE_TRACE}`)).toHaveCount(0);
  await expect(page.getByText("Looking for this run…")).toBeVisible();

  await expect(page.locator(`#task-${LATE_TRACE}`)).toBeVisible({
    timeout: 15_000,
  });
  expect(subscribes()).toBe(2);
});

// Answers each traces subscribe with its history, then live spans; returns the subscribe count.
async function answerTraces(
  page: Page,
  answer: (subscribe: number) => {
    history: ObservabilitySpanRow[];
    live: ObservabilitySpanRow[];
  },
): Promise<() => number> {
  let subscribes = 0;
  await page.clock.setFixedTime(NOW_MS);
  await page.routeWebSocket(/\/observability\/ws$/, (socket) => {
    socket.onMessage((raw) => {
      const message = JSON.parse(String(raw)) as ObservabilityClientMessage;
      if (message.type !== "subscribe" || message.stream !== "traces") return;
      subscribes += 1;
      const { history, live } = answer(subscribes);
      socket.send(JSON.stringify({ type: "ready" }));
      socket.send(
        JSON.stringify({
          type: "backfill",
          stream: "traces",
          range: message.range,
          entries: history,
        }),
      );
      for (const entry of live) {
        socket.send(JSON.stringify({ type: "span", entry: entry }));
      }
    });
  });

  return (): number => subscribes;
}

function run(traceId: string, taskId = "ws-other"): ObservabilitySpanRow {
  const start = NOW_MS - 5_000;

  return {
    traceId: traceId,
    spanId: traceId.slice(0, 16),
    name: "agent.task",
    kind: "task",
    startTimeMs: start,
    endTimeMs: start + 2_000,
    durationMs: 2_000,
    status: "ok",
    attributes: {
      "task.id": `acct:a:agent:b:api:${taskId}`,
      "task.input": taskId,
    },
  };
}
