import { expect, test, type Page } from "@playwright/test";
import type { ObservabilitySpanRow } from "../../../../packages/broods/src/observability-contracts";
import { answerObservabilitySocket, NOW_MS } from "../lib/observabilitySocket";

const TRACE_ID = "1".padStart(32, "0");
const OUTPUT = "balance 4242.17";
const FAILURE = "No such customer: jane@example.com";
const QUESTION = "Which account?";
const REQUEST = "what is my balance";
const ANSWER = "Your balance is 4242.17";
// What core seals an empty text to: an IV and a tag around nothing.
const SEALED_EMPTY = `aes-256-gcm:${"i".repeat(16)}.${"t".repeat(22)}`;
const TEXTS: Record<string, string> = {
  error: FAILURE,
  "model.response": ANSWER,
  "task.input": REQUEST,
  "task.questions": QUESTION,
  "tool.input": "account 7",
  "tool.output": OUTPUT,
};

interface RevealReply {
  status: number;
  texts?: Record<string, string>;
}

interface OpenedTrace {
  // The fields each reveal call asked for, filled in as the page makes them.
  asked: string[][];
  // The status of each reply the page got, so a test can wait for a failed one.
  answered: number[];
  send: (span: ObservabilitySpanRow) => void;
}

test("a linked run and an opened step show their text, one logged call each", async ({
  page,
}) => {
  const { asked } = await openSensitiveStep(page, { status: 200 });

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
});

test("a running step shows its output while it is open, and asks for nothing once left", async ({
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
  const { asked, send } = await openSensitiveStep(page, { status: 200 }, [
    root,
    running,
  ]);
  await expect(page.getByText("account 7").first()).toBeAttached();

  send({
    ...running,
    attributes: {
      ...running.attributes,
      "tool.output": "hmac-sha256:01",
      "tool.output.sealed": "aes-256-gcm:output",
    },
  });

  await expect(page.getByText(OUTPUT).first()).toBeVisible();
  expect(asked).toEqual([["task.input"], ["tool.input"], ["tool.output"]]);

  await page.getByRole("cell", { name: "2.0s" }).nth(1).click();
  send({
    ...running,
    status: "error",
    durationMs: 9_000,
    error: "resource_missing: hmac-sha256:00",
    attributes: { ...running.attributes, "error.sealed": "aes-256-gcm:error" },
  });
  await expect(page.getByRole("cell", { name: "9.0s" })).toBeVisible();
  expect(asked).toHaveLength(3);
});

test("a tool row hidden by its collapsed step asks for nothing until it shows again", async ({
  page,
}) => {
  const [root, tool] = spanRows();
  const step: ObservabilitySpanRow = {
    ...root,
    spanId: "d".repeat(16),
    parentSpanId: root.spanId,
    name: "model.step",
    kind: "model.step",
    attributes: { "model.id": "gallery-model" },
  };
  const running: ObservabilitySpanRow = {
    ...tool,
    parentSpanId: step.spanId,
    status: "running",
    error: undefined,
    attributes: { "tool.name": "bank__get_balance" },
  };
  const { asked, send } = await openTrace(page, { status: 200 }, [
    { ...root, status: "running" },
    step,
    running,
  ]);
  const toolRow = page.getByRole("button", {
    name: "bank__get_balance",
    exact: true,
  });
  const stepToggle = page
    .locator(`[data-span-key$="${step.spanId}"]`)
    .getByRole("button")
    .first();
  await expect.poll(() => asked.length).toBe(1);
  await toolRow.click();
  await stepToggle.click();
  await expect(toolRow).toHaveCount(0);

  send({ ...tool, parentSpanId: step.spanId });
  await expect(page.getByText("1 failed")).toBeVisible();
  expect(asked).toHaveLength(1);

  await stepToggle.click();
  await expect(page.getByText(OUTPUT)).toBeVisible();
});

test("a step core did not answer for is asked again when reopened", async ({
  page,
}) => {
  const reply = { status: 503 };
  const { answered } = await openSensitiveStep(page, reply);
  await expect(
    page.getByRole("button", { name: "Reveal error (logged)" }),
  ).toBeVisible();
  await expect(page.getByText(OUTPUT)).toHaveCount(0);

  await expect.poll(() => answered).toEqual([503, 503]);
  reply.status = 200;
  const row = page.getByRole("cell", { name: "2.0s" }).nth(1);
  await row.click();
  await row.click();

  await expect(page.getByText(OUTPUT)).toBeVisible();
});

test("a resumed request opens every run, and all of them again after a failed call", async ({
  page,
}) => {
  const [root] = spanRows();
  const resumed: ObservabilitySpanRow = {
    ...root,
    traceId: "2".padStart(32, "0"),
    spanId: "c".repeat(16),
    status: "waiting",
    startTimeMs: root.endTimeMs + 1_000,
    endTimeMs: root.endTimeMs + 3_000,
    attributes: {
      "task.id": "request-1",
      "task.waiting_on": "answer",
      "task.questions": "hmac-sha256:04",
      "task.questions.sealed": "aes-256-gcm:questions",
    },
  };
  const reply = { status: 503 };
  const { asked, answered } = await openTrace(
    page,
    reply,
    [
      {
        ...root,
        status: "waiting",
        attributes: { ...root.attributes, "task.id": "request-1" },
      },
      resumed,
    ],
    resumed.traceId,
  );

  await expect
    .poll(() => asked.flat().toSorted())
    .toEqual(["task.input", "task.questions"]);
  await expect.poll(() => answered).toEqual([503, 503]);
  reply.status = 200;
  await page.locator(`#task-${TRACE_ID}`).click();
  await expect(page.getByText(REQUEST).first()).toBeVisible();
  await page.locator(`[data-span-key$="${resumed.spanId}:wait"]`).click();
  await page.getByText("Questions", { exact: true }).click();
  await expect(page.getByText(QUESTION).first()).toBeVisible();
  await expect(page.getByText("Only a hash is available")).toHaveCount(0);
});

test("the waiting row of a run nobody picked shows its question", async ({
  page,
}) => {
  const [root] = spanRows();
  await openTrace(
    page,
    { status: 200 },
    [
      {
        ...root,
        status: "waiting",
        attributes: {
          "task.waiting_on": "answer",
          "task.questions": "hmac-sha256:04",
          "task.questions.sealed": "aes-256-gcm:questions",
        },
      },
    ],
    null,
  );

  await page.locator(`[data-span-key$="${root.spanId}:wait"]`).click();
  await page.getByText("Questions", { exact: true }).click();
  await expect(page.getByText(QUESTION).first()).toBeVisible();
});

test("only a step that answered shows an answer, before and after it is opened", async ({
  page,
}) => {
  const [root, tool] = spanRows();
  const step: ObservabilitySpanRow = {
    ...root,
    spanId: "d".repeat(16),
    parentSpanId: root.spanId,
    name: "model.step",
    kind: "model.step",
    attributes: {
      "agent.step_number": 0,
      "model.response": "hmac-sha256:05",
      "model.response.sealed": SEALED_EMPTY,
      "model.reasoning": "hmac-sha256:05",
      "model.reasoning.sealed": SEALED_EMPTY,
    },
  };
  const answered: ObservabilitySpanRow = {
    ...step,
    spanId: "e".repeat(16),
    attributes: {
      ...step.attributes,
      "agent.step_number": 1,
      "model.response": "hmac-sha256:06",
      "model.response.sealed": "aes-256-gcm:response",
    },
  };
  const { asked } = await openTrace(page, { status: 200 }, [
    root,
    step,
    { ...tool, parentSpanId: step.spanId },
    answered,
  ]);
  const notes = page.getByRole("button", { name: /^(answer|thought)$/ });
  await expect.poll(() => asked).toEqual([["task.input"]]);
  await expect(notes).toHaveText(["answer"]);

  await page.locator(`[data-span-key$="${step.spanId}"]`).click();
  await expect(
    page.getByRole("button", { name: "Close details" }),
  ).toBeVisible();
  await expect(notes).toHaveText(["answer"]);
  await page.locator(`[data-span-key$="${answered.spanId}"]`).click();
  await expect(page.getByText(ANSWER)).toBeVisible();
  await expect(notes).toHaveText(["answer"]);
  expect(asked).toEqual([["task.input"], ["model.response"]]);
});

test("text sealed again without changing stays open and is not asked for twice", async ({
  page,
}) => {
  const [, step] = spanRows();
  const { asked, send } = await openSensitiveStep(page, { status: 200 });
  await expect(page.getByText(OUTPUT)).toBeVisible();

  send({
    ...step,
    attributes: {
      ...step.attributes,
      "tool.output.sealed": "aes-256-gcm:output-again",
      "tool.input": "hmac-sha256:02",
      "tool.input.sealed": "aes-256-gcm:input",
    },
  });

  await expect(page.getByText("account 7").first()).toBeVisible();
  await expect(page.getByText(OUTPUT).first()).toBeVisible();
  expect(asked).toEqual([
    ["task.input"],
    ["error", "tool.output"],
    ["tool.input"],
  ]);
});

test("an opened failure is counted once, stays in its error filter and out of the prompt", async ({
  page,
}) => {
  const [root, step] = spanRows();
  const failed: ObservabilitySpanRow = {
    ...root,
    status: "error",
    error: step.error,
    attributes: { ...root.attributes, "error.sealed": "aes-256-gcm:root" },
  };
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (value: string): Promise<void> => {
          document.documentElement.dataset.clipboardValue = value;
        },
      },
    });
  });
  await openTrace(page, { status: 200 }, [failed, step]);

  await expect(page.getByText(FAILURE).first()).toBeVisible();
  await expect(page.getByText("1 failed")).toBeVisible();
  await page.getByRole("button", { name: "Copy prompt for agent" }).click();
  await expect(page.locator("html")).toHaveAttribute(
    "data-clipboard-value",
    /^(?![\s\S]*jane@example)[\s\S]*resource_missing: hmac-sha256:00/,
  );
  await page.getByRole("cell", { name: "2.0s" }).nth(1).click();
  await expect(page.getByText(OUTPUT)).toBeVisible();
  await page.getByPlaceholder(/^Search tasks/).fill("error:resource_missing ");
  await expect(page).toHaveURL(/resource_missing/);
  await expect(page.locator(`#task-${TRACE_ID}`)).toBeVisible();
});

test("a value core cannot open says so when asked", async ({ page }) => {
  await openSensitiveStep(page, {
    status: 200,
    texts: { "task.input": REQUEST },
  });

  await page.getByRole("button", { name: "Reveal error (logged)" }).click();
  await expect(page.getByText(/Couldn.t reveal error/)).toBeVisible();
});

test("closing a tool row does not ask core again", async ({ page }) => {
  const { asked, answered } = await openTrace(page, { status: 503 });
  const tool = page.getByRole("button", {
    name: "bank__get_balance",
    exact: true,
  });

  await tool.click();
  await expect.poll(() => answered.length).toBe(2);
  await tool.click();
  await expect(tool).toHaveAttribute("aria-expanded", "false");
  expect(asked).toHaveLength(2);
  await tool.click();
  await expect.poll(() => asked.length).toBe(3);
});

test("streamer mode asks for a field only once it is clicked", async ({
  page,
}) => {
  await page
    .context()
    .addCookies([
      { name: "broods-streamer", value: "1", domain: "localhost", path: "/" },
    ]);
  const { asked } = await openSensitiveStep(page, { status: 200 });

  const hidden = page.getByRole("button", { name: "Reveal error (logged)" });
  await expect(hidden).toBeVisible();
  expect(asked).toEqual([]);
  await hidden.click();
  await expect(page.getByText(FAILURE)).toBeVisible();
  expect(asked).toEqual([["error"]]);
});

test("streamer mode shows no answer row for a silent step, and keeps an empty failure", async ({
  page,
}) => {
  await page
    .context()
    .addCookies([
      { name: "broods-streamer", value: "1", domain: "localhost", path: "/" },
    ]);
  const [root, tool] = spanRows();
  const { asked } = await openTrace(page, { status: 200 }, [
    root,
    {
      ...root,
      spanId: "d".repeat(16),
      parentSpanId: root.spanId,
      name: "model.step",
      kind: "model.step",
      attributes: {
        "model.id": "gallery-model",
        "model.response": "hmac-sha256:05",
        "model.response.sealed": SEALED_EMPTY,
      },
    },
    { ...tool, attributes: { "error.sealed": SEALED_EMPTY } },
  ]);

  await expect(page.getByText(/^resource_missing/).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "answer" })).toHaveCount(0);
  expect(asked).toEqual([]);
});

async function openSensitiveStep(
  page: Page,
  reply: RevealReply,
  traces = spanRows(),
): Promise<OpenedTrace> {
  const opened = await openTrace(page, reply, traces);
  await page.getByRole("cell", { name: "2.0s" }).nth(1).click();

  return opened;
}

async function openTrace(
  page: Page,
  reply: RevealReply,
  traces = spanRows(),
  traceId: string | null = TRACE_ID,
): Promise<OpenedTrace> {
  const asked: string[][] = [];
  const answered: number[] = [];
  const send = await answerObservabilitySocket(page, { traces: traces });
  await page.route("**/v1/traces/*/reveal", async (route) => {
    const { spanId, sealed } = route.request().postDataJSON() as {
      spanId: string;
      sealed: Record<string, string>;
    };
    const fields = Object.keys(sealed).toSorted();
    asked.push(fields);
    await route.fulfill({
      status: reply.status,
      headers: { "Access-Control-Allow-Origin": "*" },
      json: {
        traceId: route.request().url().split("/").at(-2),
        spanId: spanId,
        revealed: Object.fromEntries(
          fields.map((key) => [
            key,
            sealed[key] === SEALED_EMPTY
              ? ""
              : ((reply.texts ?? TEXTS)[key] ?? null),
          ]),
        ),
      },
    });
    answered.push(reply.status);
  });
  await page.goto(
    `/ui-gallery?tab=tracing${traceId ? `&trace=${traceId}` : ""}`,
  );

  return { asked: asked, answered: answered, send: send };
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
