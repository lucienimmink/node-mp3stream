import fs from "node:fs";
import { Readable } from "node:stream";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import { Hono, type Context } from "hono";
import { bearerAuth } from "../middleware/bearerAuth.ts";
import { holdRequestSpan } from "../middleware/telemetry.ts";
import { validateJsonBody } from "../openapi/validation.ts";
import createLogger from "../platform/logger.ts";
import { consumeMediaToken, createMediaResource, mimeTypeOf, readFileRange, rendererBaseUrl } from "../library/media.ts";
import { forLog } from "../platform/requestPath.ts";

const logger = createLogger("app");

export const mediaRoutes = new Hono();

mediaRoutes.post(
  "/api/media",
  bearerAuth,
  validateJsonBody("createMediaResource"),
  async (c) => {
    const body = await c.req.json<{ path: string; purpose: "browser" | "renderer"; targetId?: string }>();
    try {
      const resource = await createMediaResource(body.path, body.purpose);
      trace.getActiveSpan()?.setAttribute("media.id", resource.id);
      // behind a reverse proxy that handles TLS, the browser came in over https
      const forwardedProto = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
      const protocol = forwardedProto === "https" ? "https" : "http";
      const host =
        c.req.header("x-forwarded-host")?.split(",")[0]?.trim() ||
        c.req.header("host") ||
        `localhost:${process.env.PORT || 16882}`;
      // a device on the network can't use the Host the browser came through
      const base = body.purpose === "renderer" ? rendererBaseUrl() : `${protocol}://${host}`;
      return c.json({
        mediaId: resource.id,
        url: `${base}/api/media/${resource.token}`,
        expiresAt: resource.expiresAt.toISOString(),
      }, 201);
    } catch (error) {
      if (error instanceof Error && error.message === "INVALID_PATH") {
        return c.json({ error: { code: "INVALID_REQUEST", message: "Media path must be relative to MUSICPATH" } }, 400);
      }
      if (error instanceof Error && error.message === "NOT_FOUND") {
        return c.json({ error: { code: "MEDIA_NOT_FOUND", message: "Media resource not found" } }, 404);
      }
      if (error instanceof Error && error.message === "FORBIDDEN_PATH") {
        return c.json({ error: { code: "FORBIDDEN", message: "Media path is outside MUSICPATH" } }, 403);
      }
      logger.error(`Unable to open ${forLog(body.path)}: ${error instanceof Error ? error.message : String(error)}`);
      return c.json({ error: { code: "INTERNAL_ERROR", message: "Internal server error" } }, 500);
    }
  }
);

mediaRoutes.get("/api/media/:token", async (c) => {
  const resource = consumeMediaToken(c.req.param("token"));
  if (!resource) {
    // After 15 minutes, or a restart of the server.
    logger.warn("Audio requested with an unknown or expired token");
    return c.body(null, 404);
  }
  trace.getActiveSpan()?.setAttribute("media.id", resource.id);
  try {
    const range = await readFileRange(resource.filePath, c.req.header("range"));
    const stream = fs.createReadStream(resource.filePath, { start: range.start, end: range.end });
    followMediaStream(c, stream, resource.id);
    const mime = mimeTypeOf(resource.filePath);
    const headers = new Headers({ "Content-Type": mime, "Accept-Ranges": "bytes", "Content-Length": String(range.end - range.start + 1) });
    if (range.status === 206) headers.set("Content-Range", `bytes ${range.start}-${range.end}/${range.size}`);
    return c.body(Readable.toWeb(stream) as ReadableStream, range.status, Object.fromEntries(headers));
  } catch (error) {
    if (error instanceof Error && error.message === "INVALID_RANGE") {
      return c.body(null, 416, { "Content-Range": "bytes */0" });
    }
    logger.error(`Unable to send audio ${resource.id}: ${error instanceof Error ? error.message : String(error)}`);
    return c.body(null, 500);
  }
});

/**
 * Closing the response early destroys the file stream with an AbortError; any other error is
 * the file's own. When the file could not be opened after that either, both come as one
 * AggregateError, which has the code of the first.
 */
const isReadError = (error: (Error & { code?: unknown }) | null | undefined) =>
  !!error && error.name !== "AbortError" && error.code !== "ABORT_ERR";

/** Records how sending an audio file ended, which is long after the response has started. */
function followMediaStream(c: Context, stream: fs.ReadStream, mediaId: string): void {
  const span = holdRequestSpan(c);
  stream.on("error", (error) => {
    if (!isReadError(error)) return;
    logger.error(`Reading audio ${mediaId} failed after ${stream.bytesRead} bytes: ${error.message}`);
    span?.setStatus({ code: SpanStatusCode.ERROR, message: "Reading the file failed" });
  });
  stream.on("close", () => {
    // A browser often closes early: it has buffered enough, or the listener skipped the track.
    const outcome = isReadError(stream.errored) ? "read-error" : stream.readableEnded ? "complete" : "closed-by-client";
    span?.setAttributes({ "media.outcome": outcome, "media.bytes_read": stream.bytesRead });
    span?.end();
  });
}
