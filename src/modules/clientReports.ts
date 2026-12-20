import {
  ROOT_CONTEXT,
  SeverityNumber,
  SpanKind,
  SpanStatusCode,
  trace,
  TraceFlags,
  type Attributes,
  type Context,
} from "@opentelemetry/api";
import type { components } from "../generated/openapi/schema.d.ts";
import { clientTelemetry } from "./telemetry.ts";

export type TelemetryReport = components["schemas"]["TelemetryReport"];

export const maxReportBytes = 64 * 1024;
const reportsPerWindow = 10;
const windowMs = 60_000;

const recentReports = new Map<string, number[]>();

/** Counts a report of this account. Returns how many seconds to wait when it sent too many. */
export function reportTooSoon(account: string, now = Date.now()): number | undefined {
  for (const [name, times] of recentReports) {
    if ((times.at(-1) ?? 0) <= now - windowMs) recentReports.delete(name);
  }
  const times = (recentReports.get(account) ?? []).filter((time) => time > now - windowMs);
  recentReports.set(account, times);
  const oldest = times[0];
  if (oldest !== undefined && times.length >= reportsPerWindow) {
    return Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
  }
  times.push(now);
  return undefined;
}

/**
 * Takes out what must not end up in a log: tokens, media addresses, query strings and
 * credentials in an address. The app does the same before it sends (src/utils/redact.ts
 * in JSMusicDB); this is for an app that does not.
 */
export function redact(text: string): string {
  return text
    .replace(/\beyJ[\w-]{5,}(?:\.[\w-]*){0,2}/g, "[token]")
    .replace(/\b(Bearer|Token)\s+[\w.~+/=-]{8,}/gi, "$1 [token]")
    .replace(/(\/api\/media\/)[\w-]+/g, "$1[token]")
    .replace(/\b([a-z][a-z0-9+.-]{0,19}:\/\/)[^\s/@]{1,200}@/gi, "$1")
    .replace(/(\/[^\s?#"'<>()]{0,500})\?[^\s"'<>()]*?(?=(?::\d{1,9}){0,2}(?:[\s"'<>()]|$))/g, "$1")
    .replace(/\b(jwt|sk|api_?key|api_?sig|(?:refresh|access)?_?token|password|secret)(["']?\s*[=:]\s*["']?)[^\s"'&,;}]+/gi, "$1$2[removed]");
}

const severities = {
  error: SeverityNumber.ERROR,
  warn: SeverityNumber.WARN,
  info: SeverityNumber.INFO,
} as const;

const spanContext = (traceId: string | undefined, spanId: string | undefined): Context =>
  traceId === undefined || spanId === undefined
    ? ROOT_CONTEXT
    : trace.setSpanContext(ROOT_CONTEXT, { traceId, spanId, traceFlags: TraceFlags.SAMPLED });

/** Passes a valid report on to the collector, as coming from the app. */
export function forwardReport(report: TelemetryReport, account: string, userAgent: string | undefined, now = Date.now()): void {
  const client = clientTelemetry();
  if (!client) return;
  const clockOffset = now - Date.parse(report.sentAt);
  const serverTime = (time: string) => new Date(Date.parse(time) + clockOffset);
  const common: Attributes = {
    "session.id": report.sessionId,
    "enduser.id": account,
    "app.version": report.appVersion,
    ...(userAgent && { "user_agent.original": userAgent.slice(0, 300) }),
  };

  for (const { traceId, spanId, method, route, startedAt, durationMs, status } of report.spans) {
    const start = serverTime(startedAt);
    const span = client.startSpan(
      { traceId, spanId },
      `${method} ${route}`,
      {
        kind: SpanKind.CLIENT,
        startTime: start,
        attributes: {
          ...common,
          "http.request.method": method,
          "url.template": route,
          ...(status > 0 && { "http.response.status_code": status }),
        },
      }
    );
    if (status === 0) span.setStatus({ code: SpanStatusCode.ERROR, message: "No answer" });
    else if (status >= 400) span.setStatus({ code: SpanStatusCode.ERROR });
    span.end(new Date(start.getTime() + durationMs));
  }

  for (const problem of report.problems) {
    const details: Attributes = {};
    for (const [name, value] of Object.entries(problem.details ?? {})) {
      details[`problem.${name}`] = typeof value === "string" ? redact(value) : value;
    }
    client.logger.emit({
      context: spanContext(problem.traceId, problem.spanId),
      timestamp: serverTime(problem.at),
      severityNumber: severities[problem.level],
      severityText: problem.level,
      body: redact(problem.message),
      attributes: {
        ...common,
        ...details,
        "problem.kind": problem.kind,
        "problem.count": problem.count ?? 1,
        ...(problem.stack && { "exception.stacktrace": redact(problem.stack) }),
      },
    });
  }
}
