import test from "node:test";
import assert from "node:assert/strict";
import { parseEndpoint, startTelemetry, telemetryEnabled } from "../../src/platform/telemetry.ts";

test("the collector address may leave out http://", () => {
  assert.equal(parseEndpoint("192.168.1.10:4318")?.href, "http://192.168.1.10:4318/");
  assert.equal(parseEndpoint("grafana:4318")?.href, "http://grafana:4318/");
  assert.equal(parseEndpoint(" https://otel.example.com/otlp ")?.href, "https://otel.example.com/otlp");
});

test("an empty address means off, an unusable one is reported", () => {
  assert.equal(parseEndpoint(undefined), undefined);
  assert.equal(parseEndpoint("  "), undefined);
  assert.equal(parseEndpoint("ftp://grafana"), null);
  assert.equal(parseEndpoint("http://:::"), null);
});

test("telemetry stays off without a usable address", () => {
  const previous = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  const warnings: string[] = [];
  const messages = { info: () => {}, localWarning: (message: string) => void warnings.push(message) };
  try {
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    assert.equal(startTelemetry(messages), false);
    assert.equal(warnings.length, 0);
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://:::";
    assert.equal(startTelemetry(messages), false);
    assert.equal(warnings.length, 1);
    assert.equal(telemetryEnabled(), false);
  } finally {
    if (previous === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = previous;
  }
});
