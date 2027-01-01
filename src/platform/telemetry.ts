import { setTimeout } from "node:timers/promises";
import {
  context,
  diag,
  DiagLogLevel,
  propagation,
  SeverityNumber,
  trace,
  logs,
  ROOT_CONTEXT,
  type Context,
  type Logger,
  type Span,
  type SpanOptions,
} from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { defaultResource, resourceFromAttributes } from "@opentelemetry/resources";
import { BatchLogRecordProcessor, LoggerProvider } from "@opentelemetry/sdk-logs";
import { BatchSpanProcessor, RandomIdGenerator, TracerProvider } from "@opentelemetry/sdk-trace";
import pkg from "../../package.json" with { type: "json" };

/**
 * Sends traces and logs to an OpenTelemetry collector, such as grafana/otel-lgtm.
 * Having OTEL_EXPORTER_OTLP_ENDPOINT set is the only switch: without it nothing here
 * starts, and every call into the OpenTelemetry API does nothing.
 */
const scope = "node-mp3stream";
const failureReportIntervalMs = 10 * 60 * 1000;
const shutdownTimeoutMs = 3000;

interface Providers {
  tracerProvider: TracerProvider;
  loggerProvider: LoggerProvider;
}

interface SpanIds {
  traceId: string;
  spanId: string;
}

/** Gives the next span the ids that the app already used for it. */
class ReportedIds extends RandomIdGenerator {
  next: SpanIds | undefined;
  override generateTraceId = () => this.next?.traceId ?? super.generateTraceId();
  override generateSpanId = () => this.next?.spanId ?? super.generateSpanId();
}

const clientService = "jsmusicdb";

let running: { server: Providers; client: Providers; clientIds: ReportedIds } | undefined;

/** The collector's base URL. A bare `ip:port` counts as http. Null when it is not usable. */
export function parseEndpoint(value: string | undefined): URL | null | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const address = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  try {
    const url = new URL(address);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

function signalUrl(endpoint: URL, signal: "traces" | "logs"): string {
  const url = new URL(endpoint);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/v1/${signal}`;
  return url.href;
}

export interface TelemetryMessages {
  info(message: string): void;
  /** For messages about sending itself: these must not be sent, or they would cause the next one. */
  localWarning(message: string): void;
}

export function telemetryEnabled(): boolean {
  return running !== undefined;
}

/** Starts sending when a collector is configured. Returns whether it did. */
export function startTelemetry(messages: TelemetryMessages): boolean {
  if (running) return true;
  const endpoint = parseEndpoint(process.env.OTEL_EXPORTER_OTLP_ENDPOINT);
  if (endpoint === undefined) return false;
  if (endpoint === null) {
    messages.localWarning("Telemetry is off: OTEL_EXPORTER_OTLP_ENDPOINT is not a valid http(s) address");
    return false;
  }

  let lastFailure = -Infinity;
  const reportFailure = (message: string) => {
    if (Date.now() - lastFailure < failureReportIntervalMs) return;
    lastFailure = Date.now();
    messages.localWarning(`Unable to send telemetry to ${endpoint.host}: ${failureReason(message)}`);
  };
  const ignore = () => {};
  diag.setLogger(
    { error: reportFailure, warn: ignore, info: ignore, debug: ignore, verbose: ignore },
    { logLevel: DiagLogLevel.ERROR, suppressOverrideMessage: true }
  );

  const server = createProviders(endpoint, {
    "service.name": process.env.OTEL_SERVICE_NAME || "node-mp3stream",
    "service.version": pkg.version,
  });
  const clientIds = new ReportedIds();
  const client = createProviders(endpoint, { "service.name": clientService }, clientIds);
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  trace.setGlobalTracerProvider(server.tracerProvider);
  logs.setGlobalLoggerProvider(server.loggerProvider);
  running = { server, client, clientIds };
  messages.info(`Sending telemetry to ${endpoint.host}`);
  return true;
}

function createProviders(endpoint: URL, attributes: Record<string, string>, idGenerator?: RandomIdGenerator): Providers {
  const resource = defaultResource().merge(resourceFromAttributes(attributes));
  return {
    tracerProvider: new TracerProvider({
      resource,
      ...(idGenerator && { idGenerator }),
      spanProcessors: [
        new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url: signalUrl(endpoint, "traces") }) }),
      ],
    }),
    loggerProvider: new LoggerProvider({
      resource,
      processors: [
        new BatchLogRecordProcessor({ exporter: new OTLPLogExporter({ url: signalUrl(endpoint, "logs") }) }),
      ],
    }),
  };
}

/** For what the app reports: a service of its own in the collector. Undefined when telemetry is off. */
export function clientTelemetry():
  | { logger: Logger; startSpan(ids: SpanIds, name: string, options: SpanOptions): Span }
  | undefined {
  if (!running) return undefined;
  const { client, clientIds } = running;
  return {
    logger: client.loggerProvider.getLogger(clientService),
    startSpan(ids, name, options) {
      clientIds.next = ids;
      try {
        return client.tracerProvider.getTracer(clientService).startSpan(name, options, ROOT_CONTEXT);
      } finally {
        clientIds.next = undefined;
      }
    },
  };
}

/** The SDK reports an error as JSON with a stack in it; one line is enough here. */
function failureReason(message: string): string {
  try {
    const parsed = JSON.parse(message) as { message?: unknown; code?: unknown; name?: unknown };
    const reason = [parsed.message, parsed.code, parsed.name].find(
      (value) => typeof value === "string" && value !== ""
    );
    if (typeof reason === "string") return reason.split("\n")[0] ?? reason;
  } catch {
    // Plain text.
  }
  return String(message).split("\n")[0] ?? "";
}

/** Sends what is still waiting, and stops. Never takes longer than a few seconds. */
export async function stopTelemetry(): Promise<void> {
  if (!running) return;
  const providers = [running.server, running.client];
  running = undefined;
  const sent = new AbortController();
  await Promise.race([
    Promise.allSettled(
      providers.flatMap(({ tracerProvider, loggerProvider }) => [tracerProvider.shutdown(), loggerProvider.shutdown()])
    ),
    setTimeout(shutdownTimeoutMs, undefined, { signal: sent.signal }),
  ]);
  sent.abort();
  trace.disable();
  logs.disable();
  propagation.disable();
  context.disable();
  diag.disable();
}

export const tracer = () => trace.getTracer(scope, pkg.version);

/** The trace the caller is already in, from its `traceparent` header. */
export function contextFromHeader(traceparent: string | undefined): Context {
  return traceparent === undefined
    ? context.active()
    : propagation.extract(context.active(), { traceparent });
}

const severities: Record<string, SeverityNumber> = {
  error: SeverityNumber.ERROR,
  warn: SeverityNumber.WARN,
  info: SeverityNumber.INFO,
};

/** Sends one log line. It joins the trace of the request it was logged in by itself. */
export function emitLog(level: string, label: string, message: string): void {
  if (!running) return;
  logs.getLogger(scope, pkg.version).emit({
    severityNumber: severities[level] ?? SeverityNumber.DEBUG,
    severityText: level,
    body: message,
    attributes: { logger: label },
  });
}
