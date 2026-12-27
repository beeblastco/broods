import { afterEach, beforeEach, expect, it, spyOn } from "bun:test";
import {
  context as otelContextApi,
  SpanStatusCode,
  trace,
} from "@opentelemetry/api";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { recordFailedTurn, runCompactCommand } from "../src/harness/harness.ts";
import { Session } from "../src/harness/session.ts";
import {
  runWithObservabilityScope,
  setObservabilityContext,
} from "../src/shared/otel.ts";

const TRACE_ID = "6bd69e2b2e13d333ac4ce563174ee7be";
const exporter = new InMemorySpanExporter();

beforeEach(() => {
  trace.disable();
  trace.setGlobalTracerProvider(
    new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    }),
  );
  exporter.reset();
});

afterEach(() => trace.disable());

it("records a failed task on the trace id the turn's logs carry", async () => {
  const session = new Session({
    eventId: "event-1",
    conversationKey: "acct:acct_1:agent:agent_1:telegram:chat",
    accountId: "acct_1",
    agentId: "agent_1",
    endpointId: "ep_1",
    projectSlug: "support",
    stageSlug: "development",
    intakeTraceId: TRACE_ID,
  });
  const startedAt = Date.now() - 250;

  await runWithObservabilityScope(async () => {
    setObservabilityContext({
      accountId: "acct_1",
      project: "support",
      stage: "development",
      endpointId: "ep_1",
      agentId: "agent_1",
      conversationKey: session.conversationKey,
      traceId: TRACE_ID,
      // No live span: the id was minted for the logs alone.
      otelContext: otelContextApi.active(),
      secretValues: ["s3cret"],
    });
    recordFailedTurn(
      session,
      startedAt,
      new Error("ArgumentValidationError with s3cret inside"),
    );
  });

  const [span] = exporter.getFinishedSpans();
  expect(span?.name).toBe("agent.task");
  expect(span?.spanContext().traceId).toBe(TRACE_ID);
  expect(span?.status).toEqual({
    code: SpanStatusCode.ERROR,
    message: "ArgumentValidationError with [redacted] inside",
  });
  expect(span?.attributes).toMatchObject({
    account_id: "acct_1",
    project: "support",
    stage: "development",
    "task.state": "failed",
  });
});

it("names a failed scheduled run by its schedule, minus the agent's secrets", async () => {
  const session = new Session({
    eventId: "event-2",
    conversationKey: "acct:acct_1:agent:agent_1:cron:cron_1",
    accountId: "acct_1",
    agentId: "agent_1",
    agentConfig: { envVars: { NOTIFY_TOKEN: "s3cret" } },
    trigger: "cron",
    schedule: {
      name: "standup with s3cret",
      expression: "cron(0 9 * * ? *)",
      timezone: "Europe/Amsterdam",
    },
  });

  await runWithObservabilityScope(async () => {
    recordFailedTurn(session, Date.now() - 250, new Error("no model key"));
  });

  const [span] = exporter.getFinishedSpans();
  expect(span?.name).toBe("agent.cron");
  expect(span?.attributes).toMatchObject({
    "cron.name": "standup with [redacted]",
    "cron.schedule": "cron(0 9 * * ? *)",
    "cron.timezone": "Europe/Amsterdam",
  });
});

it("gives a message's own trace id to its first run only", async () => {
  const session = new Session({
    eventId: "event-3",
    conversationKey: "acct:acct_1:agent:agent_1:telegram:chat",
    accountId: "acct_1",
    agentId: "agent_1",
    intakeTraceId: TRACE_ID,
  });
  const compact = spyOn(session, "compactConversation").mockRejectedValue(
    new Error("no model key"),
  );

  await runCompactCommand(session, "/compact", "").catch((): void => {});
  await runCompactCommand(session, "/compact", "").catch((): void => {});

  expect(compact).toHaveBeenCalledTimes(2);
  const traceIds = exporter
    .getFinishedSpans()
    .filter((span) => span.name === "agent.task")
    .map((span) => span.spanContext().traceId);
  expect(traceIds).toHaveLength(2);
  expect(traceIds[0]).toBe(TRACE_ID);
  expect(traceIds[1]).not.toBe(TRACE_ID);
});
