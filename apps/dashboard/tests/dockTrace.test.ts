import { describe, expect, test } from "bun:test";
import type { TextStreamPart, ToolSet } from "ai";
import { traceBill } from "@/app/components/copilot/CopilotBillCard";
import { sameOriginPath } from "@/app/lib/navigation";
import {
  answerStep,
  ASK_TOOL,
  navigatePath,
  pageLabel,
  traceStep,
  type DockAnswer,
  type DockTracePart,
} from "../app/lib/dockTrace";

function fold(
  parts: readonly TextStreamPart<ToolSet>[],
): readonly DockTracePart[] {
  return parts.reduce<readonly DockTracePart[]>(
    (trace, part, index) => traceStep(trace, part, index * 100),
    [],
  );
}

describe("the dock's answer", () => {
  const answerOf = (parts: readonly TextStreamPart<ToolSet>[]): DockAnswer =>
    parts.reduce<DockAnswer>((answer, part) => answerStep(answer, part, 1), {
      text: "",
      trace: [],
    });
  const text = (value: string): TextStreamPart<ToolSet> => ({
    id: "t",
    text: value,
    type: "text-delta",
  });
  const call: TextStreamPart<ToolSet> = {
    id: "c1",
    toolName: "dock__broods_api",
    type: "tool-input-start",
  };

  test("text that goes on to a tool call is work in the trace, not the answer", () => {
    const answer = answerOf([
      text("I'll pull the audit log."),
      call,
      text("Done."),
    ]);

    expect(answer.text).toBe("Done.");
    expect(answer.trace[0]).toMatchObject({
      kind: "reasoning",
      text: "I'll pull the audit log.",
    });
    expect(answer.trace[1]).toMatchObject({ kind: "tool" });
  });

  test("an agent that ends on a tool call still leaves its last words to fall back on", () => {
    const answer = answerOf([text("Added it."), call]);

    expect(answer.text).toBe("");
    expect(answer.interim).toBe("Added it.");
  });

  test("a question stays in the answer", () => {
    const answer = answerOf([
      text("Which agent?"),
      { id: "q", toolName: ASK_TOOL, type: "tool-input-start" },
    ]);

    expect(answer.text).toBe("Which agent?");
  });
});

describe("dock trace", () => {
  test("a denied tool ends with the reason, not running", () => {
    const trace = fold([
      { id: "t1", toolName: "dock__broods_api", type: "tool-input-start" },
      {
        toolCallId: "t1",
        toolName: "dock__broods_api",
        type: "tool-output-denied",
      },
    ]);

    expect(trace[0]).toMatchObject({
      endedAt: 100,
      error: "Denied: the tool did not run.",
      kind: "tool",
    });
  });

  test("reasoning and tool steps keep stream order, each tool settling where it started", () => {
    const trace = fold([
      { id: "r1", type: "reasoning-start" },
      { id: "r1", text: "Look up ", type: "reasoning-delta" },
      { id: "r1", text: "the agents.", type: "reasoning-delta" },
      { id: "r1", type: "reasoning-end" },
      { id: "t1", toolName: "dock__broods_api", type: "tool-input-start" },
      {
        dynamic: true,
        input: { method: "get", path: "/v1/agents" },
        toolCallId: "t1",
        toolName: "dock__broods_api",
        type: "tool-call",
      },
      { text: "ignored", type: "text-delta", id: "x" },
      {
        dynamic: true,
        input: {},
        output: {
          content: [
            { text: "200", type: "text" },
            { text: '{"agents":2}', type: "text" },
          ],
        },
        toolCallId: "t1",
        toolName: "dock__broods_api",
        type: "tool-result",
      },
    ]);

    expect(trace).toEqual([
      { id: "r1", kind: "reasoning", text: "Look up the agents." },
      {
        endedAt: 700,
        id: "t1",
        input: { method: "get", path: "/v1/agents" },
        kind: "tool",
        name: "dock__broods_api",
        output: '200\n{"agents":2}',
        startedAt: 400,
        title: "GET /v1/agents",
      },
    ]);
  });

  test("an empty reasoning block is dropped and a tool error settles the step", () => {
    const trace = fold([
      { id: "r1", type: "reasoning-start" },
      { id: "r1", type: "reasoning-end" },
      {
        dynamic: true,
        error: new Error("fetch failed"),
        input: { url: "https://x.test" },
        toolCallId: "t2",
        toolName: "web_fetch",
        type: "tool-error",
      },
    ]);

    expect(trace).toMatchObject([
      { endedAt: 200, error: "fetch failed", kind: "tool", title: "web_fetch" },
    ]);
  });

  test("navigate reads as the page it opens, and refuses a path off the dashboard", () => {
    const [opened, refused] = fold([
      {
        dynamic: true,
        input: { path: "/p1/dashboard?stage=s1&tab=tracing" },
        toolCallId: "n1",
        toolName: "dock__navigate",
        type: "tool-call",
      },
      {
        dynamic: true,
        input: { path: "//evil.test" },
        toolCallId: "n2",
        toolName: "dock__navigate",
        type: "tool-call",
      },
    ]);

    expect(opened).toMatchObject({ title: "Opened Dashboard / Tracing" });
    expect(opened).not.toHaveProperty("error");
    expect(refused).toMatchObject({ error: "Not a dashboard path." });
  });

  test("only same-origin dashboard paths navigate", () => {
    expect(navigatePath({ path: "/p1/scheduler?stage=s1" })).toBe(
      "/p1/scheduler?stage=s1",
    );
    expect(navigatePath({ path: "/\\evil.test" })).toBeNull();
    expect(navigatePath({ path: "javascript:alert(1)" })).toBeNull();
    expect(navigatePath({ path: "https://evil.test/" })).toBeNull();
    expect(navigatePath({ path: "/p1/..//scheduler" })).toBeNull();
    expect(navigatePath({ path: "//[invalid" })).toBeNull();
    expect(navigatePath({ path: 3 })).toBeNull();
  });

  test("a page reads as the sidebar names it", () => {
    expect(pageLabel("/p1")).toBe("Architecture");
    expect(pageLabel("/p1/scheduler?stage=s1")).toBe("Scheduler");
    expect(pageLabel("/settings/org?tab=members")).toBe(
      "Organization / Members",
    );
  });
});

describe("sameOriginPath", () => {
  const base = "https://app.broods.test/p1/canvas?stage=s1";

  test("keeps dashboard links on the page, resolved as a browser would", () => {
    expect(sameOriginPath("/p1/scheduler", base)).toBe("/p1/scheduler");
    expect(sameOriginPath("#runs", base)).toBe("/p1/canvas?stage=s1#runs");
    expect(sameOriginPath("tracing", base)).toBe("/p1/tracing");
  });

  test("refuses anything that leaves the origin", () => {
    for (const href of [
      "//evil.test",
      "/\\evil.test",
      "/\t/evil.test",
      "https://evil.test/p1",
      "javascript:alert(1)",
      "/.//p1/scheduler",
      "//",
      "//[invalid",
      "http://[bad",
      "blob:https://app.broods.test/p1",
    ]) {
      expect(sameOriginPath(href, base), href).toBeNull();
    }
  });
});

describe("the bill card", () => {
  const bill = {
    month: "2026-12",
    enforced: true,
    plan: "free",
    planEur: 0,
    modelCost: {
      soFarUsd: 38.2,
      forecastUsd: 91.1,
      unpricedModels: [],
    },
    limits: [
      {
        resource: "sandboxHours",
        used: 4.74,
        cap: 9,
        forecast: 11.3,
        runsOut: "2026-12-25",
      },
    ],
  };
  const step = (
    name: string,
    title: string,
    output: string,
    input?: unknown,
  ): DockTracePart => ({
    id: name,
    input: input,
    kind: "tool",
    name: name,
    output: output,
    startedAt: 0,
    title: title,
  });

  test("reads the bill from the MCP tool and from the account API", () => {
    const body = JSON.stringify(bill);

    expect(
      traceBill([step("broods__read-bill", "broods__read-bill", body)]),
    ).toMatchObject({ planEur: 0, modelCost: { forecastUsd: 91.1 } });
    expect(
      traceBill([
        step(
          "dock__broods_api",
          "GET /v1/usage?project=tracy&stage=development&view=bill",
          `200\n${body}`,
        ),
      ])?.limits[0].runsOut,
    ).toBe("2026-12-25");
  });

  test("only links a bill to the project and stage that requested it", () => {
    const scope = {
      projectId: "a",
      stageId: "dev",
      projectSlug: "alpha",
      stage: "Development",
    };
    const read = step(
      "dock__broods_api",
      "GET /v1/usage?project=alpha&stage=development&view=bill",
      JSON.stringify(bill),
    );

    expect(traceBill([read], scope)?.href).toBe(
      "/a/dashboard?tab=usage&focus=cost&stage=dev",
    );
    expect(
      traceBill([read], { ...scope, stage: "Production" })?.href,
    ).toBeNull();
    expect(
      traceBill([read], { ...scope, projectSlug: "other" })?.href,
    ).toBeNull();
    expect(traceBill([read])?.href).toBeNull();
  });

  test("the last MCP bill stays visible and links only with a verified target", () => {
    const scope = {
      projectId: "a",
      stageId: "dev",
      projectSlug: "alpha",
      stage: "Development",
    };
    const read = (input: unknown): DockTracePart =>
      step(
        "broods__read-bill",
        "broods__read-bill",
        JSON.stringify(bill),
        input,
      );
    const matching = read({ project: "alpha", stage: "development" });

    expect(traceBill([matching], scope)?.href).toBe(
      "/a/dashboard?tab=usage&focus=cost&stage=dev",
    );
    for (const input of [
      { project: "beta", stage: "development" },
      { project: "alpha", stage: "prod" },
      { project: "alpha" },
      { stage: "development" },
      { project: "alpha", stage: 42 },
      null,
      undefined,
    ]) {
      expect(traceBill([matching, read(input)], scope)).toMatchObject({
        href: null,
        modelCost: { forecastUsd: 91.1 },
      });
    }
  });

  test("shows nothing for another tool or a body that is not a bill", () => {
    expect(
      traceBill([
        step("dock__broods_api", "GET /v1/usage?project=tracy&range=30d", "{}"),
        step(
          "broods__read-bill",
          "broods__read-bill",
          "404\nNo deployed stage",
        ),
      ]),
    ).toBeNull();
  });
});
