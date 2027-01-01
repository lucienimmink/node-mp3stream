import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

// The real server in a process of its own, sending to a collector that only remembers.

type Value = { stringValue?: string; intValue?: number | string };
type Attribute = { key: string; value: Value };
interface SentSpan {
  service: string;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  attributes: Attribute[];
  status: { code?: number };
}
interface SentLog {
  timeUnixNano: string;
  attributes: Attribute[];
  traceId?: string;
  spanId?: string;
  service: string;
  severityText: string;
  body: Value;
}

const spans: SentSpan[] = [];
const logLines: SentLog[] = [];
let everything = "";
const directory = mkdtempSync(path.join(os.tmpdir(), "mp3stream-telemetry-"));
const musicRoot = path.join(directory, "music");
// Too large for the socket buffers, so a request can be closed while it is still being sent.
const audio = Buffer.alloc(20_000_000, 7);
const jwtSecret = "telemetry-test-secret-of-at-least-32-characters";
let collector: http.Server;
let server: ChildProcess;
let output = "";
let base = "";
let authorization = "";

const attribute = ({ attributes }: { attributes: Attribute[] }, key: string) => {
  const value = attributes.find((entry) => entry.key === key)?.value;
  return value?.stringValue ?? (value?.intValue === undefined ? undefined : Number(value.intValue));
};

async function freePort(): Promise<number> {
  const probe = http.createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, "close");
  return port;
}

before(async () => {
  mkdirSync(musicRoot, { recursive: true });
  writeFileSync(path.join(musicRoot, "track.mp3"), audio);

  collector = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    everything += text;
    const body = JSON.parse(text);
    if (request.url === "/v1/traces") {
      for (const { resource, scopeSpans } of body.resourceSpans) {
        const service = attribute(resource, "service.name");
        for (const scope of scopeSpans) spans.push(...scope.spans.map((span: object) => ({ ...span, service })));
      }
    } else if (request.url === "/v1/logs") {
      for (const { resource, scopeLogs } of body.resourceLogs) {
        const service = attribute(resource, "service.name");
        for (const scope of scopeLogs) logLines.push(...scope.logRecords.map((line: object) => ({ ...line, service })));
      }
    }
    response.setHeader("Content-Type", "application/json");
    response.end("{}");
  }).listen(0, "127.0.0.1");
  await once(collector, "listening");

  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  process.env.JWT_SECRET = jwtSecret;
  const { generateJwt } = await import("../../src/auth/jwt.ts");
  authorization = `Bearer ${await generateJwt({ name: "telemetry-user" })}`;

  server = spawn(process.execPath, [fileURLToPath(new URL("../../src/server.ts", import.meta.url))], {
    env: {
      ...process.env,
      PORT: String(port),
      JWT_SECRET: jwtSecret,
      MUSICPATH: musicRoot,
      MUSICDB: directory,
      REFRESH_TOKEN_DB: path.join(directory, "tokens.db"),
      USERS_DB: path.join(directory, "users.db"),
      PLUGINS_DIR: path.join(directory, "plugins"),
      UPLOADS_DIR: path.join(directory, "uploads"),
      OTEL_EXPORTER_OTLP_ENDPOINT: `127.0.0.1:${(collector.address() as AddressInfo).port}`,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise<void>((resolve, reject) => {
    const read = (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes("set-up and running")) resolve();
    };
    server.stdout?.on("data", read);
    server.stderr?.on("data", read);
    server.once("exit", () => reject(new Error(`The server stopped:\n${output}`)));
  });
});

after(() => {
  if (server?.exitCode === null) server.kill("SIGKILL");
  collector?.close();
  collector?.closeAllConnections();
  rmSync(directory, { recursive: true, force: true });
});

/** Whether all that the last test looks for has reached the collector. */
function everythingArrived(mediaId: string): boolean {
  const hasSpan = (name: string, status: number) =>
    spans.some((span) => span.name === name && attribute(span, "http.response.status_code") === status);
  const hasLine = (text: string) => logLines.some((line) => line.body.stringValue?.includes(text));
  return hasSpan("POST /api/media", 201)
    && hasSpan("GET /api/media/:token", 200)
    && hasSpan("GET /api/media/:token", 206)
    && hasSpan("GET /api/media/:token", 500)
    && hasSpan("GET static", 404)
    && hasLine(`Unable to send audio ${mediaId}`)
    && hasLine("unknown or expired token")
    && spans.some((span) => span.service === "jsmusicdb")
    && logLines.some((line) => line.service === "jsmusicdb");
}

const sendReport = (body: unknown, as = authorization) =>
  fetch(`${base}/api/telemetry`, {
    method: "POST",
    headers: { Authorization: as, "Content-Type": "application/json", "User-Agent": "test-browser" },
    body: JSON.stringify(body),
  });

const reportedTrace = "11111111111111111111111111111111";
const reportedSpan = "2222222222222222";
/** The clock of this device is an hour behind. */
const deviceNow = Date.now() - 3_600_000;
const report = {
  sessionId: "a".repeat(32),
  appVersion: "9.9.9",
  sentAt: new Date(deviceNow).toISOString(),
  spans: [
    {
      traceId: reportedTrace,
      spanId: reportedSpan,
      method: "GET",
      route: "/api/uploads",
      startedAt: new Date(deviceNow - 5000).toISOString(),
      durationMs: 1500,
      status: 0,
    },
  ],
  problems: [
    {
      kind: "api",
      level: "error",
      at: new Date(deviceNow - 3500).toISOString(),
      message: "GET http://nas/api/media/secret-media-token?jwt=hidden-jwt failed",
      traceId: reportedTrace,
      spanId: reportedSpan,
      count: 3,
      details: { route: "/api/uploads", status: 0 },
    },
  ],
};

test("a report of the app is accepted, and limited", async () => {
  const status = await fetch(`${base}/api/telemetry`, { headers: { Authorization: authorization } });
  assert.deepEqual(await status.json(), { enabled: true });
  assert.equal(status.headers.get("cache-control"), "no-store");

  assert.equal((await sendReport(report)).status, 204);
  assert.equal((await sendReport(report, "Bearer nonsense")).status, 401);
  assert.equal((await sendReport({ ...report, account: "someone-else" })).status, 400);
  assert.equal((await sendReport({ ...report, appVersion: "x".repeat(70_000) })).status, 413);
  for (let sent = 3; sent < 10; sent++) {
    assert.equal((await sendReport({ ...report, spans: [], problems: [] })).status, 204);
  }
  const refused = await sendReport(report);
  assert.equal(refused.status, 429);
  assert.ok(Number(refused.headers.get("retry-after")) > 0);
});

test("a request, its audio and its log lines end up in the caller's trace", async () => {
  const traceId = "0af7651916cd43dd8448eb211c80319c";
  const parentSpanId = "b7ad6b7169203331";
  const created = await fetch(`${base}/api/media`, {
    method: "POST",
    headers: {
      Authorization: authorization,
      "Content-Type": "application/json",
      traceparent: `00-${traceId}-${parentSpanId}-01`,
    },
    body: JSON.stringify({ path: "track.mp3", purpose: "browser" }),
  });
  assert.equal(created.status, 201);
  const { url, mediaId } = await created.json() as { url: string; mediaId: string };
  const token = url.split("/").at(-1) ?? "";

  const ranged = await fetch(url, { headers: { Range: "bytes=0-99" } });
  assert.equal((await ranged.arrayBuffer()).byteLength, 100);
  assert.equal((await fetch(url, { method: "HEAD" })).status, 200);
  // Skipping the track: the browser closes the connection with most of the file still to come.
  const skipped = await fetch(url);
  assert.equal(skipped.status, 200);
  // The answer comes before the file is opened: wait for its first bytes, as the file goes next.
  const reader = skipped.body!.getReader();
  assert.ok((await reader.read()).value?.length);
  await reader.cancel();
  // The file disappears after its address was made: a 500 the app used to keep to itself.
  rmSync(path.join(musicRoot, "track.mp3"));
  assert.equal((await fetch(url)).status, 500);
  assert.equal((await fetch(`${base}/api/media/unknown-token`)).status, 404);
  assert.equal((await fetch(`${base}/no-such-file-here`)).status, 404);

  // Stopping sends what is still waiting, so there is no need to wait for the timer. Except on
  // Windows, which has no SIGTERM: kill ends the process at once, without running its handler.
  if (process.platform === "win32") {
    const deadline = Date.now() + 20_000;
    while (!everythingArrived(mediaId) && Date.now() < deadline) {
      await sleep(50);
    }
  }
  const stopped = once(server, "exit");
  server.kill("SIGTERM");
  const [, signal] = await stopped;
  assert.equal(signal, "SIGTERM");

  const post = spans.find((span) => span.name === "POST /api/media");
  assert.ok(post, "the POST has a span");
  assert.equal(post.traceId, traceId);
  assert.equal(post.parentSpanId, parentSpanId);
  assert.equal(attribute(post, "http.response.status_code"), 201);
  assert.equal(attribute(post, "enduser.id"), "telemetry-user");
  assert.equal(attribute(post, "media.id"), mediaId);

  const audioSpans = spans.filter((span) => span.name === "GET /api/media/:token" && span.traceId === traceId);
  const complete = audioSpans.find((span) => attribute(span, "http.response.status_code") === 206);
  assert.ok(complete, "the audio request joined the trace");
  assert.equal(complete.parentSpanId, post.spanId);
  assert.equal(attribute(complete, "media.outcome"), "complete");
  assert.equal(attribute(complete, "media.bytes_read"), 100);

  const closed = audioSpans.find((span) => attribute(span, "http.response.status_code") === 200);
  assert.ok(closed, "the skipped audio request joined the trace");
  assert.equal(attribute(closed, "media.outcome"), "closed-by-client");
  assert.notEqual(closed.status.code, 2);
  assert.ok(!logLines.some((line) => line.body.stringValue?.startsWith("Reading audio")), "closing early is not an error");

  const failed = audioSpans.find((span) => attribute(span, "http.response.status_code") === 500);
  assert.ok(failed, "the failed audio request joined the trace");
  assert.equal(failed.status.code, 2);
  const failure = logLines.find((line) => line.body.stringValue?.startsWith(`Unable to send audio ${mediaId}`));
  assert.ok(failure, "the cause is logged");
  assert.equal(failure.traceId, traceId);
  assert.equal(failure.severityText, "error");

  assert.ok(logLines.some((line) => line.body.stringValue?.includes("unknown or expired token")));
  assert.ok(spans.some((span) => span.name === "GET static" && attribute(span, "http.response.status_code") === 404));

  // What the app reported, in the test before this one.
  const reported = spans.filter((span) => span.service === "jsmusicdb");
  assert.equal(reported.length, 1);
  const [clientSpan] = reported;
  assert.ok(clientSpan);
  assert.equal(clientSpan.traceId, reportedTrace);
  assert.equal(clientSpan.spanId, reportedSpan);
  assert.equal(clientSpan.name, "GET /api/uploads");
  assert.equal(clientSpan.status.code, 2);
  assert.equal(attribute(clientSpan, "enduser.id"), "telemetry-user");
  assert.equal(attribute(clientSpan, "user_agent.original"), "test-browser");
  const startedAt = Number(clientSpan.startTimeUnixNano) / 1e6;
  assert.ok(Math.abs(Date.now() - startedAt) < 60_000, "the hour of clock difference is corrected");
  assert.equal(Math.round(Number(clientSpan.endTimeUnixNano) / 1e6 - startedAt), 1500);

  const [problem, ...others] = logLines.filter((line) => line.service === "jsmusicdb");
  assert.equal(others.length, 0);
  assert.ok(problem);
  assert.equal(problem.traceId, reportedTrace);
  assert.equal(problem.spanId, reportedSpan);
  assert.equal(problem.body.stringValue, "GET http://nas/api/media/[token] failed");
  assert.equal(attribute(problem, "problem.count"), 3);
  assert.equal(attribute(problem, "problem.route"), "/api/uploads");
  assert.ok(!everything.includes("hidden-jwt"));
  assert.ok(!spans.some((span) => span.name.endsWith("/api/telemetry") && (span.status.code ?? 0) !== 2
    && Number(attribute(span, "http.response.status_code")) < 400), "accepted reports have no trace");

  assert.ok(!everything.includes(token), "no media token leaves the server");
  assert.ok(!everything.includes(authorization.slice("Bearer ".length)), "no JWT leaves the server");
});
