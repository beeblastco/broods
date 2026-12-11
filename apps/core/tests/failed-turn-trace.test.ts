import { afterEach, beforeEach, expect, it } from "bun:test";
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
import { recordFailedTurn } from "../src/harness/harness.ts";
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

it("names a failed scheduled run by its schedule", async () => {
  const session = new Session({
    eventId: "event-2",
    conversationKey: "acct:acct_1:agent:agent_1:cron:cron_1",
    accountId: "acct_1",
    agentId: "agent_1",
    trigger: "cron",
    schedule: {
      name: "standup with s3cret",
      expression: "cron(0 9 * * ? *)",
      timezone: "Europe/Amsterdam",
    },
  });

  await runWithObservabilityScope(async () => {
    setObservabilityContext({
      accountId: "acct_1",
      project: "support",
      stage: "development",
      endpointId: "ep_1",
      agentId: "agent_1",
      conversationKey: session.conversationKey,
      traceId: TRACE_ID,
      otelContext: otelContextApi.active(),
      secretValues: ["s3cret"],
    });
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
