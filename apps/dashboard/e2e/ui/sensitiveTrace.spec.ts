import { expect, test, type Page } from "@playwright/test";
import type { ObservabilitySpanRow } from "../../../../packages/broods/src/observability-contracts";
import { answerObservabilitySocket, NOW_MS } from "../lib/observabilitySocket";

const TRACE_ID = "1".padStart(32, "0");
const OUTPUT = "balance 4242.17";
const FAILURE = "No such customer: jane@example.com";
const REQUEST = "what is my balance";
const TEXTS: Record<string, string> = {
  error: FAILURE,
  "task.input": REQUEST,
  "tool.input": "account 7",
  "tool.output": OUTPUT,
};

test("a linked run and an opened step show their text, one logged call each", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (value: string): Promise<void> => {
          document.documentElement.dataset.clipboardValue = value;
        },
      },
    });
  });
  const { asked } = await openSensitiveStep(page, 200);

  // In the step's detail pane, and in its row of the waterfall.
  await expect(page.getByText(OUTPUT)).toBeVisible();
  await expect(page.getByText(FAILURE)).toHaveCount(2);
  await page
    .getByRole("button", { name: "bank__get_balance", exact: true })
    .click();
  await expect(page.getByText(OUTPUT)).toHaveCount(2);
  await expect(page.getByText(REQUEST).first()).toBeVisible();
  await expect(page.getByText("hmac-sha256")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Reveal / })).toHaveCount(0);
  expect(asked).toEqual([["task.input"], ["error", "tool.output"]]);

  await page.getByRole("button", { name: "Copy prompt for agent" }).click();
  await expect(page.locator("html")).toHaveAttribute(
    "data-clipboard-value",
    /broods trace/,
  );
  await expect(page.locator("html")).not.toHaveAttribute(
    "data-clipboard-value",
    /jane@example\.com/,
  );
});

test("a step opened while it runs shows its output once it ends", async ({
  page,
}) => {
  const [root, step] = spanRows();
  const running: ObservabilitySpanRow = {
    ...step,
    status: "running",
    error: undefined,
    attributes: {
      "tool.name": "bank__get_balance",
      "tool.input": "hmac-sha256:02",
      "tool.input.sealed": "aes-256-gcm:input",
    },
  };
  const { asked, send } = await openSensitiveStep(page, 200, [root, running]);
  await expect(page.getByText("account 7").first()).toBeAttached();

  send({
    ...running,
    status: "ok",
    attributes: {
      ...running.attributes,
      "tool.output": "hmac-sha256:01",
      "tool.output.sealed": "aes-256-gcm:output",
    },
  });

  await expect(page.getByText(OUTPUT).first()).toBeVisible();
  expect(asked).toEqual([["task.input"], ["tool.input"], ["tool.output"]]);
});

test("a refused step keeps its text hidden behind a click", async ({
  page,
}) => {
  await openSensitiveStep(page, 503);

  await expect(
    page.getByRole("button", { name: "Reveal error (logged)" }),
  ).toBeVisible();
  await expect(page.getByText(OUTPUT)).toHaveCount(0);
});

test("streamer mode asks for a field only once it is clicked", async ({
  page,
}) => {
  await page
    .context()
    .addCookies([
      { name: "broods-streamer", value: "1", domain: "localhost", path: "/" },
    ]);
  const { asked } = await openSensitiveStep(page, 200);

  const hidden = page.getByRole("button", { name: "Reveal error (logged)" });
  await expect(hidden).toBeVisible();
  expect(asked).toEqual([]);
  await hidden.click();
  await expect(page.getByText(FAILURE)).toBeVisible();
  expect(asked).toEqual([["error"]]);
});

// Returns the fields each reveal call asked for, filled in as the page makes them.
async function openSensitiveStep(
  page: Page,
  status: number,
  traces = spanRows(),
): Promise<{
  asked: string[][];
  send: (span: ObservabilitySpanRow) => void;
}> {
  const asked: string[][] = [];
  const send = await answerObservabilitySocket(page, { traces: traces });
  await page.route(`**/v1/traces/${TRACE_ID}/reveal`, async (route) => {
    const { spanId, sealed } = route.request().postDataJSON() as {
      spanId: string;
      sealed: Record<string, string>;
    };
    const fields = Object.keys(sealed).toSorted();
    asked.push(fields);
    await route.fulfill({
      status: status,
      headers: { "Access-Control-Allow-Origin": "*" },
      json: {
        traceId: TRACE_ID,
        spanId: spanId,
        revealed: Object.fromEntries(fields.map((key) => [key, TEXTS[key]])),
      },
    });
  });
  await page.goto(`/ui-gallery?tab=tracing&trace=${TRACE_ID}`);
  await page.getByRole("cell", { name: "2.0s" }).nth(1).click();

  return { asked: asked, send: send };
}

function spanRows(): ObservabilitySpanRow[] {
  const start = NOW_MS - 60_000;
  const times = {
    startTimeMs: start,
    endTimeMs: start + 2_000,
    durationMs: 2_000,
  };

  return [
    {
      ...times,
      traceId: TRACE_ID,
      spanId: "a".repeat(16),
      name: "agent.task",
      kind: "task",
      status: "ok",
      attributes: {
        "task.input": "hmac-sha256:03",
        "task.input.sealed": "aes-256-gcm:request",
      },
    },
    {
      ...times,
      traceId: TRACE_ID,
      spanId: "b".repeat(16),
      parentSpanId: "a".repeat(16),
      name: "tool.call",
      kind: "tool.call",
      status: "error",
      error: "resource_missing: hmac-sha256:00",
      attributes: {
        "tool.name": "bank__get_balance",
        "tool.output": "hmac-sha256:01",
        "tool.output.sealed": "aes-256-gcm:output",
        "error.sealed": "aes-256-gcm:error",
      },
    },
  ];
}
