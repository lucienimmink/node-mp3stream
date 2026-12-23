// Calls to a device as spans, in the trace of the request that made them, and
// a failed playback call as an error on its request's span.
import { SpanKind, SpanStatusCode, trace, type Span } from "@opentelemetry/api";
import { tracer } from "../platform/telemetry.ts";
import { PlaybackError } from "./errors.ts";

export type DeviceProtocol = "dlna" | "cast";

/**
 * Runs one call to a device, such as DLNA's `SetAVTransportURI` or Cast's `LOAD`,
 * as a span under the request that made it: a slow or silent device shows as a
 * long span inside that request. Outside a request, such as the polling of a
 * device's state or a track that follows by itself, there is no span.
 */
export async function deviceCall<T>(protocol: DeviceProtocol, action: string, device: string, run: () => Promise<T>): Promise<T> {
  if (!trace.getActiveSpan()) return run();
  return tracer().startActiveSpan(
    `${protocol} ${action}`,
    { kind: SpanKind.CLIENT, attributes: { "playback.protocol": protocol, "playback.action": action, "playback.device": device } },
    async (span) => {
      try {
        return await run();
      } catch (error) {
        markFailed(span, error);
        throw error;
      } finally {
        span.end();
      }
    }
  );
}

/** The error's code as `error.type`, and the span as failed with its message. */
export function markFailed(span: Span | undefined, error: unknown): void {
  if (!span) return;
  span.setAttribute("error.type", error instanceof PlaybackError ? error.code : "INTERNAL_ERROR");
  span.setStatus({ code: SpanStatusCode.ERROR, message: error instanceof Error ? error.message : String(error) });
}
