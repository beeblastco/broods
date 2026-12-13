import { expect, test, type Page } from "@playwright/test";
import type {
  ObservabilityClientMessage,
  ObservabilitySpanRow,
} from "../../../../packages/broods/src/observability-contracts";
import { NOW_MS } from "../lib/observabilitySocket";

const SUPPORT_TRACE = "a".repeat(32);
const INTAKE_TRACE = "b".repeat(32);

test("picking an agent in Tracing asks for its history and hides the other agent's runs", async ({
  page,
}) => {
  const asked = await answerTraces(page);
  await page.goto("/ui-gallery?tab=tracing");
  await expect(page.locator(`#task-${INTAKE_TRACE}`)).toBeVisible();
  expect(asked()).toEqual([undefined]);

  await page.getByRole("combobox", { name: "Agent" }).click();
  await page.getByRole("option", { name: "support" }).click();

  await expect(page).toHaveURL(/q=agent:support/);
  await expect(page.locator(`#task-${SUPPORT_TRACE}`)).toBeVisible();
  await expect(page.locator(`#task-${INTAKE_TRACE}`)).toHaveCount(0);
  expect(asked().at(-1)).toBe("agent-support");
});

test("a link with an agent's name opens Logs with that agent picked", async ({
  page,
}) => {
  await answerTraces(page);
  await page.goto("/ui-gallery?tab=monitoring&q=agent:intake");

  await expect(page.getByRole("combobox", { name: "Agent" })).toContainText(
    "intake",
  );
});

// Answers every subscribe with both agents' runs; returns the agent each traces subscribe named.
async function answerTraces(
  page: Page,
): Promise<() => Array<string | undefined>> {
  const asked: Array<string | undefined> = [];
  await page.clock.setFixedTime(NOW_MS);
  await page.routeWebSocket(/\/observability\/ws$/, (socket) => {
    socket.onMessage((raw) => {
      const message = JSON.parse(String(raw)) as ObservabilityClientMessage;
      if (message.type !== "subscribe") return;
      if (message.stream === "traces") asked.push(message.agentId);
      socket.send(JSON.stringify({ type: "ready" }));
      socket.send(
        JSON.stringify({
          type: "backfill",
          stream: message.stream,
          range: message.range,
          entries:
            message.stream === "traces"
              ? [
                  run(SUPPORT_TRACE, "agent-support"),
                  run(INTAKE_TRACE, "agent-intake"),
                ]
              : [],
        }),
      );
    });
  });

  return (): Array<string | undefined> => asked;
}

function run(traceId: string, agentId: string): ObservabilitySpanRow {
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
    agentId: agentId,
    attributes: { "task.input": agentId },
  };
}
