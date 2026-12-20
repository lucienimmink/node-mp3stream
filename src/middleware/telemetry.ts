import { context, SpanKind, SpanStatusCode, trace, type Context as TraceContext, type Span } from "@opentelemetry/api";
import type { Context, Next } from "hono";
import { matchedRoutes } from "hono/route";
import { accountName } from "./bearerAuth.ts";
import { mediaTraceParent } from "../modules/mediaTokens.ts";
import { contextFromHeader, telemetryEnabled, tracer } from "../modules/telemetry.ts";

const heldSpanKey = "telemetryHeldSpan";
const mediaPrefix = "/api/media/";
/** The app sends its reports here all the time; that is not worth a trace of its own. */
const reportRoute = "/api/telemetry";

/**
 * The route's pattern, such as `/api/media/:token`. Never the path itself: that holds
 * the token of an audio file. Undefined for static files and unknown addresses, which
 * only match the wildcard middleware.
 */
function routePattern(c: Context): string | undefined {
  return matchedRoutes(c).find(({ path }) => path !== "*" && path !== "/*")?.path;
}

/**
 * An <audio> element cannot send a `traceparent`, so its requests join the trace
 * of the POST /api/media that made their address.
 */
function parentContext(c: Context): TraceContext {
  if (c.req.path.startsWith(mediaPrefix)) {
    const parent = mediaTraceParent(c.req.path.slice(mediaPrefix.length));
    if (parent) return trace.setSpanContext(context.active(), parent);
  }
  return contextFromHeader(c.req.header("traceparent"));
}

/** One span per request, which every log line written during the request belongs to. */
export async function telemetry(c: Context, next: Next) {
  if (!telemetryEnabled() || c.req.method === "OPTIONS") return next();

  const route = routePattern(c);
  const span = tracer().startSpan(
    `${c.req.method} ${route ?? "static"}`,
    { kind: SpanKind.SERVER, attributes: { "http.request.method": c.req.method } },
    parentContext(c)
  );
  if (route !== undefined) span.setAttribute("http.route", route);
  await context.with(trace.setSpan(context.active(), span), next);

  const { status } = c.res;
  // A static file that was served says nothing. A span that never ends is never sent.
  if ((route === undefined || route === reportRoute) && status < 400) return;
  span.setAttribute("http.response.status_code", status);
  if (status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
  const account = accountName(c);
  if (account !== undefined) span.setAttribute("enduser.id", account);
  if (c.get(heldSpanKey) !== true) span.end();
}

/**
 * Keeps the request's span open after the handler has answered, for a body that is
 * still being sent. The caller must end the span it gets.
 */
export function holdRequestSpan(c: Context): Span | undefined {
  // The body of a HEAD request is never read, so its end would never come.
  if (c.req.method === "HEAD") return undefined;
  const span = trace.getActiveSpan();
  if (span) c.set(heldSpanKey, true);
  return span;
}
