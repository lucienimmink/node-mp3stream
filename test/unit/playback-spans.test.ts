import test from "node:test";
import assert from "node:assert/strict";
import { context, SpanStatusCode, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { DlnaRenderer } from "../../src/playback/dlna.ts";
import { PlaybackError } from "../../src/playback/errors.ts";
import { deviceCall, markFailed } from "../../src/playback/spans.ts";
import { fetchDeviceDescription } from "../../src/playback/ssdp.ts";
import { startFakeDlna } from "../helpers/fakeDlna.ts";

const exporter = new InMemorySpanExporter();
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
trace.setGlobalTracerProvider(new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] }));

/** Runs `run` inside a request's span, as the telemetry middleware does. */
async function inRequest<T>(run: () => Promise<T>) {
  const request = trace.getTracer("test").startSpan("PUT /api/playback/targets/{targetId}/media");
  try {
    return await context.with(trace.setSpan(context.active(), request), run);
  } finally {
    request.end();
  }
}

const deviceSpans = () => exporter.getFinishedSpans().filter((span) => span.name.startsWith("dlna ") || span.name.startsWith("cast "));

test("a call to a device is a span in the request's trace, and a silent device a failed one", async () => {
  exporter.reset();
  const fake = await startFakeDlna();
  try {
    const device = await fetchDeviceDescription(fake.location);
    assert.ok(device);
    const renderer = new DlnaRenderer(device, 200, 200);
    await inRequest(() => renderer.play());
    fake.hang(true);
    await assert.rejects(inRequest(() => renderer.pause()));
  } finally {
    await fake.close();
  }
  const [play, pause] = deviceSpans();
  const requests = exporter.getFinishedSpans().filter((span) => span.name.startsWith("PUT "));
  assert.equal(play?.name, "dlna Play");
  assert.equal(play?.attributes["playback.device"], "Living Room & Kitchen");
  assert.equal(play?.spanContext().traceId, requests[0]?.spanContext().traceId);
  assert.equal(play?.status.code, SpanStatusCode.UNSET);
  assert.equal(pause?.name, "dlna Pause");
  assert.equal(pause?.attributes["error.type"], "COMMAND_TIMEOUT");
  assert.equal(pause?.status.code, SpanStatusCode.ERROR);
});

test("outside a request, such as the polling of a device, there is no span", async () => {
  exporter.reset();
  assert.equal(await deviceCall("cast", "GET_STATUS", "tv", async () => "status"), "status");
  assert.deepEqual(deviceSpans(), []);
});

test("a failed playback call says its code on the span", () => {
  exporter.reset();
  const span = trace.getTracer("test").startSpan("request");
  markFailed(span, new PlaybackError("UPNP_ERROR", "The renderer refused Play (UPnP 701)"));
  span.end();
  const [ended] = exporter.getFinishedSpans();
  assert.equal(ended?.attributes["error.type"], "UPNP_ERROR");
  assert.equal(ended?.status.message, "The renderer refused Play (UPnP 701)");
});
