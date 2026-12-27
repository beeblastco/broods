import { OpenTelemetry, type EnrichSpan } from "@ai-sdk/otel";
import { PostHogSpanProcessor } from "@posthog/ai/otel";
import {
  trace,
  type Context,
  type SpanContext,
  type Tracer,
} from "@opentelemetry/api";
import { logs, SeverityNumber } from "@opentelemetry/api-logs";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-proto";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  BatchLogRecordProcessor,
  LoggerProvider,
} from "@opentelemetry/sdk-logs";
import {
  BasicTracerProvider,
  BatchSpanProcessor,
  RandomIdGenerator,
  type ReadableSpan,
  type Span,
  type SpanProcessor,
  type TimedEvent,
} from "@opentelemetry/sdk-trace-base";
import { registerTelemetry } from "ai";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac } from "node:crypto";
import { optionalEnv } from "./env.ts";

// The only span attributes PostHog gets, never what anyone wrote; new SDK keys wait to be listed.
const POSTHOG_SPAN_ATTRIBUTES = new Set([
  "$ai_cache_reporting_exclusive",
  "$ai_session_id",
  "$ai_trace_name",
  "ai.model.id",
  "ai.model.provider",
  "ai.operationId",
  "ai.response.finishReason",
  "ai.response.id",
  "ai.response.model",
  "ai.response.msToFinish",
  "ai.response.msToFirstChunk",
  "ai.telemetry.functionId",
  "ai.toolCall.id",
  "ai.toolCall.name",
  "environment",
  "gen_ai.agent.name",
  "gen_ai.client.operation.duration",
  "gen_ai.client.operation.time_per_output_chunk",
  "gen_ai.client.operation.time_to_first_chunk",
  "gen_ai.execute_tool.duration",
  "gen_ai.operation.name",
  "gen_ai.provider.name",
  "gen_ai.request.max_tokens",
  "gen_ai.request.model",
  "gen_ai.response.finish_reasons",
  "gen_ai.response.id",
  "gen_ai.response.model",
  "gen_ai.system",
  "gen_ai.tool.call.id",
  "gen_ai.tool.name",
  "gen_ai.tool.type",
  "http.response.status_code",
  "operation.name",
]);
const POSTHOG_USAGE_PREFIXES = ["ai.usage.", "gen_ai.usage."];
const ANALYTICS_TAG_CACHE_LIMIT = 4096;
const OTLP_POST_TIMEOUT_MS = 5_000;
const SEVERITY_MAP: Record<string, SeverityNumber> = {
  DEBUG: SeverityNumber.DEBUG,
  INFO: SeverityNumber.INFO,
  WARN: SeverityNumber.WARN,
  ERROR: SeverityNumber.ERROR,
};
const _analyticsTagCache = new Map<string, string>();

export interface OtlpLogLine {
  body: string;
  timeMs: number;
  attributes: Record<string, string>;
}

export interface ObservabilityContext {
  accountId: string;
  project: string;
  stage: string;
  endpointId: string;
  agentId: string;
  conversationKey: string;
  traceId: string;
  otelContext: Context;
  secretValues: readonly string[];
}

// Request-scoped: one process serves many tenants, so a module global would let one request's
// secrets and tags clobber another's. The global is only the no-scope fallback.
interface ObservabilityCell {
  current: ObservabilityContext | null;
}

const _obsStore = new AsyncLocalStorage<ObservabilityCell>();
let _obsCtxGlobal: ObservabilityContext | null = null;

export function getObservabilityContext(): ObservabilityContext | null {
  const cell = _obsStore.getStore();

  return cell ? cell.current : _obsCtxGlobal;
}

export function runWithObservabilityScope<T>(
  fn: () => T,
  inherited: ObservabilityContext | null = null,
): T {
  return _obsStore.run({ current: inherited }, fn);
}

export function setObservabilityContext(
  ctx: ObservabilityContext | null,
): void {
  const cell = _obsStore.getStore();
  if (cell) {
    cell.current = ctx;

    return;
  }
  _obsCtxGlobal = ctx;
}

const _idGen = new RandomIdGenerator();

export function mintSpanId(): string {
  return _idGen.generateSpanId();
}

export function mintTraceId(): string {
  return _idGen.generateTraceId();
}

let _tracer: Tracer | null = null;
let _tracerProvider: BasicTracerProvider | null = null;
let _posthogTracerProvider: BasicTracerProvider | null = null;
let _loggerProvider: LoggerProvider | null = null;
// Not the global provider: only purpose-written lines reach PostHog Logs.
let _posthogLoggerProvider: LoggerProvider | null = null;
let _initialized = false;
let _telemetryRegistered = false;

export function isOtelTelemetryRegistered(): boolean {
  return _telemetryRegistered;
}

// `body` must already be redacted.
export function emitOtelLog(
  level: "INFO" | "WARN" | "ERROR" | "DEBUG",
  body: Record<string, unknown>,
  timestampMs?: number,
): void {
  if (!_loggerProvider) return;
  try {
    const ctx = getObservabilityContext();
    const logger = logs.getLogger("broods-harness");
    logger.emit({
      severityNumber: SEVERITY_MAP[level] ?? SeverityNumber.INFO,
      severityText: level,
      body: typeof body.message === "string" ? body.message : level,
      attributes: {
        ...body,
        ...(ctx ? observabilityAttributes(ctx) : {}),
        ...(ctx ? { trace_id: ctx.traceId } : {}),
      } as never,
      ...(ctx ? { context: ctx.otelContext } : {}),
      timestamp:
        timestampMs ??
        (typeof body.time === "string"
          ? new Date(body.time).getTime()
          : Date.now()),
    });
  } catch {}
}

export async function forceFlushOtel(): Promise<void> {
  await Promise.allSettled([
    _tracerProvider?.forceFlush() ?? Promise.resolve(),
    _posthogTracerProvider?.forceFlush() ?? Promise.resolve(),
    _loggerProvider?.forceFlush() ?? Promise.resolve(),
    _posthogLoggerProvider?.forceFlush() ?? Promise.resolve(),
  ]);
}

/**
 * Sends lines under their own resource and waits for the answer, which the batching logger never
 * gives. False when they are refused for good; throws when they should be sent again.
 */
export async function postOtlpLogs(
  resource: Record<string, string>,
  lines: OtlpLogLine[],
): Promise<boolean> {
  const endpoint = optionalEnv("OTEL_EXPORTER_OTLP_ENDPOINT");
  if (!endpoint) return false;
  const response = await fetch(`${endpoint}/v1/logs`, {
    method: "POST",
    headers: {
      ...otlpHeaders(process.env.OTEL_EXPORTER_OTLP_HEADERS),
      "content-type": "application/json",
    },
    body: JSON.stringify({
      resourceLogs: [
        {
          resource: { attributes: otlpAttributes(resource) },
          scopeLogs: [
            {
              scope: { name: resource["service.name"] },
              logRecords: lines.map((line) => ({
                timeUnixNano: String(
                  BigInt(Math.round(line.timeMs)) * 1_000_000n,
                ),
                severityText: "INFO",
                body: { stringValue: line.body },
                attributes: otlpAttributes(line.attributes),
              })),
            },
          ],
        },
      ],
    }),
    signal: AbortSignal.timeout(OTLP_POST_TIMEOUT_MS),
  });
  if (response.ok) return true;
  if (response.status === 400 || response.status === 413) return false;

  throw new Error(`OTLP push failed with HTTP ${response.status}`);
}

export function emitPostHogLog(
  body: string,
  attributes: Record<string, string | number | boolean> = {},
): void {
  try {
    _posthogLoggerProvider?.getLogger("broods-posthog").emit({
      severityNumber: SeverityNumber.INFO,
      severityText: "INFO",
      body: body,
      attributes: attributes,
    });
  } catch {}
}

export function getTracer(): Tracer {
  if (_tracer) return _tracer;

  return trace.getTracer("broods-harness");
}

export function initOtel(): void {
  if (_initialized) return;
  _initialized = true;

  const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  const posthogProjectToken = process.env.POSTHOG_API_KEY;
  const posthogHost = process.env.POSTHOG_HOST;

  try {
    const headers = otlpHeaders(process.env.OTEL_EXPORTER_OTLP_HEADERS);

    const resource = resourceFromAttributes({
      "service.name": process.env.SERVICE_NAME ?? "broods-core",
      "service.namespace": "beeblast",
      ...(process.env.DEPLOYMENT_ENVIRONMENT
        ? {
            "deployment.environment.name": process.env.DEPLOYMENT_ENVIRONMENT,
          }
        : {}),
    });
    if (!endpoint && (!posthogProjectToken || !posthogHost)) return;

    if (endpoint) {
      const tracerProvider = new BasicTracerProvider({
        resource: resource,
        spanProcessors: [
          new BatchSpanProcessor(
            new OTLPTraceExporter({
              url: `${endpoint}/v1/traces`,
              headers: headers,
              timeoutMillis: 5000,
            }),
          ),
        ],
      });
      trace.setGlobalTracerProvider(tracerProvider);
      _tracerProvider = tracerProvider;
      _tracer = trace.getTracer("broods-harness");

      const logExporter = new OTLPLogExporter({
        url: `${endpoint}/v1/logs`,
        headers: headers,
        timeoutMillis: 5000,
      });
      const loggerProvider = new LoggerProvider({
        resource: resource,
        processors: [new BatchLogRecordProcessor({ exporter: logExporter })],
      });
      logs.setGlobalLoggerProvider(loggerProvider);
      _loggerProvider = loggerProvider;
    }

    let aiTracer = _tracer;
    if (posthogProjectToken && posthogHost) {
      const aiSpanProcessors = [
        new AnonymousSpanProcessor(
          new PostHogSpanProcessor({
            projectToken: posthogProjectToken,
            host: posthogHost,
          }),
        ),
        ...(endpoint
          ? [
              new BatchSpanProcessor(
                new OTLPTraceExporter({
                  url: `${endpoint}/v1/traces`,
                  headers: headers,
                  timeoutMillis: 5000,
                }),
              ),
            ]
          : []),
      ];
      _posthogTracerProvider = new BasicTracerProvider({
        resource: resource,
        spanProcessors: aiSpanProcessors,
      });
      aiTracer = _posthogTracerProvider.getTracer("broods-ai");

      const posthogLogExporter = new OTLPLogExporter({
        url: `${posthogHost.replace(/\/+$/, "")}/i/v1/logs`,
        headers: { Authorization: `Bearer ${posthogProjectToken}` },
        timeoutMillis: 5000,
      });
      _posthogLoggerProvider = new LoggerProvider({
        resource: resource,
        processors: [
          new BatchLogRecordProcessor({ exporter: posthogLogExporter }),
        ],
      });
      emitPostHogLog("PostHog log export initialized", {
        integration: "posthog_logs",
      });
    }

    if (!aiTracer) return;

    _telemetryRegistered = true;
    registerTelemetry(
      new OpenTelemetry({
        tracer: aiTracer,
        enrichSpan: enrichAnalyticsSpan,
      }),
    );
  } catch {}
}

// AI SDK input tokens include cache reads and writes; PostHog assumes exclusive for Anthropic.
export const enrichAnalyticsSpan: EnrichSpan = ({
  spanType,
  runtimeContext,
}) => {
  const context = getObservabilityContext();

  return {
    environment:
      typeof runtimeContext?.properties === "object" &&
      runtimeContext.properties !== null &&
      "environment" in runtimeContext.properties &&
      typeof runtimeContext.properties.environment === "string"
        ? runtimeContext.properties.environment
        : undefined,
    $ai_session_id: context
      ? analyticsSessionTag(context.conversationKey)
      : undefined,
    $ai_trace_name:
      typeof runtimeContext?.traceName === "string"
        ? runtimeContext.traceName
        : undefined,
    $ai_cache_reporting_exclusive:
      spanType === "languageModel" ? false : undefined,
  };
};

// Keyed, so a guessed key such as a phone number cannot be matched without the secret.
export function analyticsSessionTag(
  conversationKey: string,
): string | undefined {
  const secret = optionalEnv("ANALYTICS_ID_SECRET");
  if (!secret) return undefined;
  const cacheKey = `${secret}\0${conversationKey}`;
  const cached = _analyticsTagCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const digest = createHmac("sha256", secret)
    .update(conversationKey)
    .digest("hex");
  if (_analyticsTagCache.size >= ANALYTICS_TAG_CACHE_LIMIT) {
    _analyticsTagCache.clear();
  }
  _analyticsTagCache.set(cacheKey, digest);

  return digest;
}

export function observabilityAttributes(
  ctx: Pick<
    ObservabilityContext,
    | "accountId"
    | "project"
    | "stage"
    | "endpointId"
    | "agentId"
    | "conversationKey"
  >,
): Record<string, string> {
  return {
    account_id: ctx.accountId,
    project: ctx.project,
    stage: ctx.stage,
    endpoint_id: ctx.endpointId,
    agent_id: ctx.agentId,
    conversation_key: ctx.conversationKey,
  };
}

// Keeps user content out of PostHog: listed attributes only, exception text dropped.
export class AnonymousSpanProcessor implements SpanProcessor {
  constructor(private readonly inner: SpanProcessor) {}

  forceFlush(): Promise<void> {
    return this.inner.forceFlush();
  }

  onEnd(span: ReadableSpan): void {
    // Captured once so the copy does not keep the original span alive.
    const spanContext = span.spanContext();
    this.inner.onEnd({
      name: span.name,
      kind: span.kind,
      spanContext: (): SpanContext => spanContext,
      parentSpanContext: span.parentSpanContext,
      startTime: span.startTime,
      endTime: span.endTime,
      status: { code: span.status.code },
      attributes: Object.fromEntries(
        Object.entries(span.attributes).filter(
          ([key]): boolean =>
            POSTHOG_SPAN_ATTRIBUTES.has(key) ||
            POSTHOG_USAGE_PREFIXES.some((prefix): boolean =>
              key.startsWith(prefix),
            ),
        ),
      ),
      links: span.links,
      events: span.events.map((event): TimedEvent => {
        if (event.name !== "exception") return event;
        const type = event.attributes?.["exception.type"];

        return {
          name: event.name,
          time: event.time,
          attributes: type === undefined ? {} : { "exception.type": type },
        };
      }),
      duration: span.duration,
      ended: span.ended,
      resource: span.resource,
      instrumentationScope: span.instrumentationScope,
      droppedAttributesCount: span.droppedAttributesCount,
      droppedEventsCount: span.droppedEventsCount,
      droppedLinksCount: span.droppedLinksCount,
    });
  }

  onStart(span: Span, parentContext: Context): void {
    this.inner.onStart(span, parentContext);
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }
}

function otlpAttributes(
  record: Record<string, string>,
): { key: string; value: { stringValue: string } }[] {
  return Object.entries(record).map(([key, value]) => ({
    key: key,
    value: { stringValue: value },
  }));
}

function otlpHeaders(raw: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const pair of raw?.split(",") ?? []) {
    const eq = pair.indexOf("=");
    if (eq > 0) headers[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
  }

  return headers;
}
