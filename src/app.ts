import dotenv from "dotenv";
dotenv.config();

import fs from "node:fs";
import https from "node:https";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Readable } from "node:stream";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import pkg from "../package.json" with { type: "json" };
import { cors } from "./middleware/cors.ts";
import { denySecureFiles } from "./middleware/denySecureFiles.ts";
import { accountName, bearerAuth } from "./middleware/bearerAuth.ts";
import { requirePluginManager } from "./middleware/requirePluginManager.ts";
import { errorResponse } from "./middleware/errorHandler.ts";
import { holdRequestSpan, telemetry } from "./middleware/telemetry.ts";
import { rejectLegacyJwt, validateJsonBody } from "./openapi/validation.ts";
import { doKeysExist, generateKeys, crypto, cryptoAlgorithm } from "./modules/crypto.ts";
import { generateJwt, getJwtSecret } from "./modules/jwt.ts";
import { issueRefreshToken, rotateRefreshToken } from "./modules/refreshTokens.ts";
import { canManagePlugins, canUpload, checkUser, migrateUsers } from "./modules/db.ts";
import createLogger, { localOnly } from "./modules/logger.ts";
import { forwardReport, maxReportBytes, reportTooSoon, type TelemetryReport } from "./modules/clientReports.ts";
import { startTelemetry, stopTelemetry, telemetryEnabled } from "./modules/telemetry.ts";
import { createMediaResource, consumeMediaToken, mimeTypeOf, readFileRange, rendererBaseUrl } from "./modules/mediaTokens.ts";
import { publishSse, registerSseClient, writeSse } from "./modules/sseClients.ts";
import {
  getLibraryScanProgress,
  removeStaleCollection,
  resumeLibraryScan,
  startLibraryScan,
  startMusicBrainzLookup,
} from "./modules/libraryScan.ts";
import { fetchPublicResource, ProxyError } from "./modules/proxy.ts";
import { ArtworkUploadError, cacheArtwork, findCachedArtwork } from "./modules/artwork.ts";
import {
  getPluginStore,
  maxPluginZipBytes,
  PluginConflictError,
  PluginInvalidError,
  PluginNotFoundError,
} from "./modules/plugins.ts";
import { forLog } from "./modules/requestPath.ts";
import { ACCEPTED_TYPES, getUploadStore, UploadError, type UploadFileRequest } from "./modules/uploads.ts";
import { WRITABLE_TAG_TYPES } from "./modules/tags.ts";
import { PlaybackError } from "./modules/playback/errors.ts";
import { getPlaybackService, remotePlaybackEnabled } from "./modules/playback/service.ts";
import type { LoadRequest, QueueItem } from "./modules/playback/session.ts";
import type { ClientReport } from "./modules/playback/client.ts";
import type { HandoverPlaylist } from "./modules/playback/renderer.ts";
import type { ClientRegistration } from "./modules/playback/service.ts";

export const app = new Hono();
const logger = createLogger("app");

app.use("*", telemetry);
app.use("*", denySecureFiles);
app.use("*", rejectLegacyJwt);
app.use("*", cors);
app.use("*", async (c, next) => {
  const requestPath = c.req.path;
  if (
    requestPath === "/" ||
    requestPath === "/version" ||
    requestPath === "/public-key" ||
    requestPath === "/proxy" ||
    requestPath.endsWith("/node-music.v2.json") ||
    requestPath.endsWith("/index.html") ||
    requestPath.endsWith("/progress.txt")
  ) {
    c.header("Cache-Control", "public, max-age=0");
    c.header("Expires", new Date().toUTCString());
  }
  await next();
});

app.onError((error, c) => errorResponse(error, c));

const protectedRoute = (handler: (c: Context) => Response | Promise<Response>) =>
  async (c: Context) => {
    await bearerAuth(c, async () => {});
    return handler(c);
  };

app.post("/authenticate", validateJsonBody("authenticate"), async (c) => {
  let step = "reading the private key";
  try {
    const body = await c.req.json<{ encryptedPayload: string }>();
    const payloadBuffer = Buffer.from(body.encryptedPayload, "base64");
    const privateKeyJSON = JSON.parse(fs.readFileSync("./.private-key.json", "utf8"));
    const privateKey = await crypto.subtle.importKey("jwk", privateKeyJSON, cryptoAlgorithm, false, ["decrypt"]);
    step = "decrypting the credentials";
    const decrypted = await crypto.subtle.decrypt({ name: cryptoAlgorithm.name }, privateKey, payloadBuffer);
    step = "reading the credentials";
    const credentials = JSON.parse(new TextDecoder().decode(decrypted)) as { name?: unknown; password?: unknown };
    if (typeof credentials.name !== "string" || typeof credentials.password !== "string") {
      return c.json({ error: { code: "UNAUTHORIZED", message: "Invalid credentials" } }, 401);
    }
    step = "checking the account";
    if (!(await checkUser(credentials.name, credentials.password))) {
      return c.json({ error: { code: "UNAUTHORIZED", message: "Invalid credentials" } }, 401);
    }
    step = "issuing tokens";
    const jwt = await generateJwt({ name: credentials.name });
    const refreshToken = issueRefreshToken(credentials.name);
    return c.json({ jwt, refreshToken }, 200);
  } catch (error) {
    // Never the error's message: JSON.parse quotes the text it failed on, here a key or a password.
    logger.error(`Sign-in failed while ${step}: ${errorName(error)}`);
    return c.json({ error: { code: "UNAUTHORIZED", message: "Invalid credentials" } }, 401);
  }
});

app.post("/refresh-token", validateJsonBody("refreshAccessToken"), async (c) => {
  const body = await c.req.json<{ refreshToken: string }>();
  const rotated = rotateRefreshToken(body.refreshToken);
  if (!rotated) return c.body(null, 401);
  const jwt = await generateJwt({ name: rotated.username });
  return c.json({ jwt, refreshToken: rotated.refreshToken }, 200);
});

app.get("/login", protectedRoute(async (c) => c.json({ success: true }, 200)));

app.get("/public-key", (c) => c.json(JSON.parse(fs.readFileSync("./.public-key.json", "utf8"))));

app.get("/progress", protectedRoute(async (c) => {
  return c.json(getLibraryScanProgress());
}));

app.post("/rescan", protectedRoute(async (c) => {
  try {
    await startLibraryScan();
    return c.body(null, 202);
  } catch (error) {
    logger.error(
      `Unable to start music library scan: ${error instanceof Error ? error.message : String(error)}`
    );
    return c.body(null, 500);
  }
}));

app.post("/lookup", protectedRoute(async (c) => {
  try {
    await startMusicBrainzLookup();
    return c.body(null, 202);
  } catch (error) {
    logger.error(
      `Unable to start the MusicBrainz lookup: ${error instanceof Error ? error.message : String(error)}`
    );
    return c.body(null, 500);
  }
}));

app.post(
  "/api/media",
  async (c, next) => {
    await bearerAuth(c, next);
  },
  validateJsonBody("createMediaResource"),
  async (c) => {
    const body = await c.req.json<{ path: string; purpose: "browser" | "renderer"; targetId?: string }>();
    try {
      const resource = await createMediaResource(body.path, body.purpose);
      trace.getActiveSpan()?.setAttribute("media.id", resource.id);
      const protocol = process.env.USESSL === "true" ? "https" : "http";
      const host = c.req.header("host") || `localhost:${process.env.PORT || 16882}`;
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

app.get("/api/media/:token", async (c) => {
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

/** Records how sending an audio file ended, which is long after the response has started. */
function followMediaStream(c: Context, stream: fs.ReadStream, mediaId: string): void {
  const span = holdRequestSpan(c);
  stream.on("error", (error) => {
    logger.error(`Reading audio ${mediaId} failed after ${stream.bytesRead} bytes: ${error.message}`);
    span?.setStatus({ code: SpanStatusCode.ERROR, message: "Reading the file failed" });
  });
  stream.on("close", () => {
    // A browser often closes early: it has buffered enough, or the listener skipped the track.
    const outcome = stream.errored ? "read-error" : stream.readableEnded ? "complete" : "closed-by-client";
    span?.setAttributes({ "media.outcome": outcome, "media.bytes_read": stream.bytesRead });
    span?.end();
  });
}

/** What kind of error it was, without its message. */
function errorName(error: unknown): string {
  if (!(error instanceof Error)) return "unknown error";
  return "code" in error && typeof error.code === "string" ? error.code : error.name;
}

app.get("/api/telemetry", protectedRoute((c) => {
  c.header("Cache-Control", "no-store");
  return c.json({ enabled: telemetryEnabled() });
}));

app.post(
  "/api/telemetry",
  async (c, next) => {
    await bearerAuth(c, next);
  },
  async (c, next) => {
    if (!telemetryEnabled()) {
      return c.json({ error: { code: "TELEMETRY_DISABLED", message: "Telemetry is off" } }, 404);
    }
    const wait = reportTooSoon(accountName(c) ?? "");
    if (wait !== undefined) {
      c.header("Retry-After", String(wait));
      return c.json({ error: { code: "TOO_MANY_REPORTS", message: "Too many reports" } }, 429);
    }
    return next();
  },
  bodyLimit({
    maxSize: maxReportBytes,
    onError: (c) => c.json({ error: { code: "REPORT_TOO_LARGE", message: "The report is too large" } }, 413),
  }),
  validateJsonBody("createTelemetryReport"),
  async (c) => {
    forwardReport(await c.req.json<TelemetryReport>(), accountName(c) ?? "", c.req.header("user-agent"));
    return c.body(null, 204);
  }
);

/** A JSMusicDB window's client id, as the spec allows it; undefined otherwise. */
const clientIdOf = (value: string | undefined): string | undefined =>
  value !== undefined && /^[A-Za-z0-9_-]{8,64}$/.test(value) ? value : undefined;

app.get("/stream", protectedRoute(async (c) => {
  const clientId = clientIdOf(c.req.query("clientId"));
  const account = accountName(c);
  const response = streamSSE(c, async (stream) => {
    const unregister = registerSseClient(stream, account, clientId);
    if (clientId !== undefined && remotePlaybackEnabled()) getPlaybackService().clientStreamOpened(account, clientId);
    const keepAlive = setInterval(() => {
      void stream.write(": keep-alive\n\n");
    }, 15_000);
    keepAlive.unref();
    try {
      await writeSse(stream, "library.scan-progress", getLibraryScanProgress());
      await new Promise<void>((resolve) => stream.onAbort(() => resolve()));
    } finally {
      clearInterval(keepAlive);
      unregister();
      if (clientId !== undefined && remotePlaybackEnabled()) getPlaybackService().clientStreamClosed(account, clientId);
    }
  });
  const headers = new Headers(response.headers);
  headers.delete("Connection");
  headers.delete("Transfer-Encoding");
  headers.set("Cache-Control", "no-cache, no-transform");
  headers.set("X-Accel-Buffering", "no");
  return new Response(response.body, { status: response.status, headers });
}));

app.get("/image", async (c) => {
  const mbid = c.req.query("mbid");
  const imageUrl = c.req.query("url");
  if (!mbid && !imageUrl) return c.body(null, 400);

  const matched = await findCachedArtwork(mbid, imageUrl);
  if (matched) {
    return c.json({ url: `//${c.req.header("host")}/data/cache/${matched}` });
  }
  return c.body(null, 404, {
    "Cache-Control": "no-store",
    Expires: new Date(Date.now() - 1000).toUTCString(),
  });
});

app.post(
  "/image",
  bodyLimit({
    maxSize: 5 * 1024 * 1024 + 16 * 1024,
    onError: (c) => c.body(null, 413),
  }),
  protectedRoute(async (c) => {
    if (!c.req.header("content-type")?.toLowerCase().startsWith("multipart/form-data;")) {
      return c.body(null, 400);
    }
    let form: Awaited<ReturnType<typeof c.req.parseBody>>;
    try {
      form = await c.req.parseBody({ all: true });
    } catch (error) {
      logger.warn(`Unable to parse artwork upload: ${error instanceof Error ? error.message : String(error)}`);
      return c.body(null, 400);
    }
    if (Object.keys(form).length !== 1 || !("file" in form)) return c.body(null, 400);
    const uploaded = form.file;
    if (
      !uploaded ||
      Array.isArray(uploaded) ||
      typeof uploaded === "string" ||
      typeof File === "undefined" ||
      !(uploaded instanceof File)
    ) {
      return c.body(null, 400);
    }
    try {
      const cacheName = await cacheArtwork(
        uploaded.name,
        uploaded.type,
        new Uint8Array(await uploaded.arrayBuffer())
      );
      logger.info(`Artwork cached as ${cacheName}`);
      return c.json({ cachename: cacheName }, 201);
    } catch (error) {
      if (error instanceof ArtworkUploadError) {
        logger.warn(`Artwork upload rejected: ${error.message}`);
        return c.body(null, error.statusCode);
      }
      throw error;
    }
  })
);
app.get("/proxy", protectedRoute(async (c) => {
  const remote = c.req.query("remote");
  if (!remote) return c.body(null, 400);

  try {
    const result = await fetchPublicResource(remote);
    return c.body(new Uint8Array(result.body), 200, {
      "Content-Type": result.contentType,
      "Content-Length": String(result.body.length),
      "X-Content-Type-Options": "nosniff",
    });
  } catch (error) {
    const status = error instanceof ProxyError ? error.statusCode : 502;
    logger.warn(
      `Proxy request to ${safeProxyHost(remote)} failed: ${error instanceof Error ? error.message : String(error)}`
    );
    return c.body(null, status as 400 | 413 | 415 | 502);
  }
}));
app.get("/version", (c) => c.json({ version: pkg.version }));

function safeProxyHost(remote: string): string {
  try {
    return new URL(remote).hostname;
  } catch {
    return "invalid target";
  }
}

// --- remote playback -------------------------------------------------------

const authenticated = async (c: Context, next: () => Promise<void>) => {
  await bearerAuth(c, next);
};

const playbackDisabled = (c: Context) =>
  c.json({ error: { code: "UNSUPPORTED_OPERATION", message: "Remote playback is turned off on this server" } }, 501);

/** A playback route: 501 when remote playback is off; a PlaybackError as the API's error. */
const playbackRoute = (handler: (c: Context, targetId: string) => Response | Promise<Response>) =>
  async (c: Context) => {
    if (!remotePlaybackEnabled()) return playbackDisabled(c);
    const targetId = c.req.param("targetId") ?? "";
    try {
      return await handler(c, targetId);
    } catch (error) {
      if (error instanceof PlaybackError) {
        const body = { error: { code: error.code, message: error.message, ...(targetId && { targetId }) } };
        return c.json(body, error.status as 400 | 404 | 409 | 415 | 422 | 504);
      }
      logger.error(`Playback on ${forLog(targetId)} failed: ${error instanceof Error ? error.message : String(error)}`);
      return c.json({ error: { code: "INTERNAL_ERROR", message: "Internal server error" } }, 500);
    }
  };

/** The name of the window that sends a call, from X-Client-Name. */
function clientName(c: Context): string | undefined {
  const header = c.req.header("x-client-name");
  if (!header) return undefined;
  try {
    return decodeURIComponent(header).slice(0, 200) || undefined;
  } catch {
    return undefined;
  }
}

/** The session of a target this account controls, told which window controls it. */
const control = (c: Context, targetId: string) =>
  getPlaybackService().session(targetId, accountName(c), clientName(c), clientIdOf(c.req.header("x-client-id")));

app.get("/api/playback/targets", authenticated, playbackRoute((c) =>
  c.json({ targets: getPlaybackService().list(accountName(c)) }, 200)));

/** A playback route for a window's client id: 400 for one the spec doesn't allow. */
const clientRoute = (handler: (c: Context, clientId: string) => Response | Promise<Response>) =>
  playbackRoute((c) => {
    const clientId = clientIdOf(c.req.param("clientId"));
    if (clientId === undefined) return c.json({ error: { code: "INVALID_REQUEST", message: "Invalid client id" } }, 400);
    return handler(c, clientId);
  });

app.put("/api/playback/clients/:clientId", authenticated, validateJsonBody("registerPlaybackClient"), clientRoute(async (c, clientId) => {
  await getPlaybackService().registerClient(accountName(c), clientId, await c.req.json<ClientRegistration>());
  return c.body(null, 204);
}));

app.delete("/api/playback/clients/:clientId", authenticated, clientRoute((c, clientId) => {
  getPlaybackService().unregisterClient(accountName(c), clientId);
  return c.body(null, 204);
}));

app.post("/api/playback/clients/:clientId/reports", authenticated, validateJsonBody("reportPlaybackClient"), clientRoute(async (c, clientId) => {
  getPlaybackService().reportClient(accountName(c), clientId, await c.req.json<ClientReport>());
  return c.body(null, 204);
}));

app.post("/api/playback/discover", authenticated, playbackRoute((c) => {
  void getPlaybackService().discover();
  return c.body(null, 202);
}));

app.put("/api/playback/targets/:targetId/media", authenticated, validateJsonBody("loadPlaybackMedia"), playbackRoute(async (c, targetId) => {
  const request = await c.req.json<LoadRequest>();
  return c.json(await control(c, targetId).load(request), 200);
}));

app.put("/api/playback/targets/:targetId/next", authenticated, validateJsonBody("setPlaybackTargetNext"), playbackRoute(async (c, targetId) => {
  const { next, playlist } = await c.req.json<{ next: QueueItem[]; playlist?: HandoverPlaylist }>();
  control(c, targetId).setNext(next, playlist);
  return c.body(null, 204);
}));

app.post("/api/playback/targets/:targetId/play", authenticated, playbackRoute(async (c, targetId) => {
  await control(c, targetId).play();
  return c.body(null, 204);
}));

app.post("/api/playback/targets/:targetId/pause", authenticated, playbackRoute(async (c, targetId) => {
  await control(c, targetId).pause();
  return c.body(null, 204);
}));

app.post("/api/playback/targets/:targetId/stop", authenticated, playbackRoute(async (c, targetId) => {
  await control(c, targetId).stop();
  return c.body(null, 204);
}));

app.put("/api/playback/targets/:targetId/position", authenticated, validateJsonBody("seekPlaybackTarget"), playbackRoute(async (c, targetId) => {
  const { positionMs } = await c.req.json<{ positionMs: number }>();
  await control(c, targetId).seek(positionMs);
  return c.body(null, 204);
}));

app.put("/api/playback/targets/:targetId/volume", authenticated, validateJsonBody("setPlaybackTargetVolume"), playbackRoute(async (c, targetId) => {
  const change = await c.req.json<{ volume?: number; muted?: boolean }>();
  await control(c, targetId).setVolume(change);
  return c.body(null, 204);
}));

app.get("/api/playback/targets/:targetId/state", authenticated, playbackRoute(async (c, targetId) =>
  c.json(await getPlaybackService().knownSession(targetId, accountName(c)).refresh(), 200)));

app.get("/api/playback/targets/:targetId/log", authenticated, playbackRoute((c, targetId) => {
  const since = c.req.query("since");
  const time = since === undefined ? undefined : new Date(since);
  if (time && Number.isNaN(time.getTime())) {
    return c.json({ error: { code: "INVALID_REQUEST", message: "since must be a date-time" } }, 400);
  }
  return c.json({ entries: getPlaybackService().knownSession(targetId, accountName(c)).log(time) }, 200);
}));

const pluginNotFound = (c: Context) =>
  c.json({ error: { code: "PLUGIN_NOT_FOUND", message: "Plugin was not found." } }, 404);
const pluginInvalid = (c: Context, problems: string[]) =>
  c.json({ error: { code: "PLUGIN_INVALID", message: "The plugin was not installed", details: { problems } } }, 400);

app.get("/api/plugins", protectedRoute(async (c) => {
  const canManage = canManagePlugins(accountName(c));
  const plugins = await getPluginStore().list();
  // Only plugin managers see disabled plugins: like the 404 for their files, this keeps
  // other accounts from learning which plugins a server has.
  return c.json({ canManage, plugins: canManage ? plugins : plugins.filter((plugin) => plugin.enabled) }, 200);
}));

app.post(
  "/api/plugins",
  authenticated,
  requirePluginManager,
  bodyLimit({
    maxSize: maxPluginZipBytes + 16 * 1024,
    onError: (c) => c.json({ error: { code: "PAYLOAD_TOO_LARGE", message: "The plugin zip is too large" } }, 413),
  }),
  async (c) => {
    const user = accountName(c) ?? "";
    if (!c.req.header("content-type")?.toLowerCase().startsWith("multipart/form-data;")) {
      return c.json({ error: { code: "UNSUPPORTED_MEDIA_TYPE", message: "Send the zip as multipart/form-data" } }, 415);
    }
    let form: Awaited<ReturnType<typeof c.req.parseBody>>;
    try {
      form = await c.req.parseBody({ all: true });
    } catch (error) {
      logger.warn(`Unable to parse plugin upload by ${forLog(user)}: ${error instanceof Error ? error.message : String(error)}`);
      return pluginInvalid(c, ["The upload could not be read as multipart/form-data"]);
    }
    const uploaded = form.file;
    if (
      Object.keys(form).length !== 1 ||
      !uploaded ||
      Array.isArray(uploaded) ||
      typeof uploaded === "string" ||
      !(uploaded instanceof File)
    ) {
      return pluginInvalid(c, ["The upload must have exactly one field, file, holding the zip"]);
    }
    if (uploaded.size > maxPluginZipBytes) {
      return c.json({ error: { code: "PAYLOAD_TOO_LARGE", message: "The plugin zip is too large" } }, 413);
    }
    try {
      const { plugin, change } = await getPluginStore().install(new Uint8Array(await uploaded.arrayBuffer()), user);
      return c.json(plugin, change === "installed" ? 201 : 200);
    } catch (error) {
      if (error instanceof PluginInvalidError) {
        logger.warn(`Plugin upload by ${forLog(user)} rejected: ${forLog(error.problems.join("; "))}`);
        return pluginInvalid(c, error.problems);
      }
      if (error instanceof PluginConflictError) {
        return c.json({ error: { code: "PLUGIN_ALREADY_INSTALLED", message: error.message } }, 409);
      }
      throw error;
    }
  }
);

app.put(
  "/api/plugins/:pluginId/enabled",
  authenticated,
  requirePluginManager,
  validateJsonBody("setPluginEnabled"),
  async (c) => {
    const { enabled } = await c.req.json<{ enabled: boolean }>();
    try {
      return c.json(await getPluginStore().setEnabled(c.req.param("pluginId") ?? "", enabled, accountName(c) ?? ""), 200);
    } catch (error) {
      if (error instanceof PluginNotFoundError) return pluginNotFound(c);
      throw error;
    }
  }
);

app.delete("/api/plugins/:pluginId", authenticated, requirePluginManager, async (c) => {
  try {
    await getPluginStore().remove(c.req.param("pluginId") ?? "", accountName(c) ?? "");
    return c.body(null, 204);
  } catch (error) {
    if (error instanceof PluginNotFoundError) return pluginNotFound(c);
    throw error;
  }
});

/* ----- uploads ----- */

const uploadStore = () =>
  getUploadStore({
    onProgress: (account, progress) => {
      void publishSse("uploads.progress", progress, account);
    },
    onCommitted: async (folders) => {
      try {
        // only what the upload changed; the rest of the library stays as scanned
        await startLibraryScan(undefined, folders);
      } catch (error) {
        logger.error(`Unable to scan after an upload: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  });

const uploadError = (c: Context, error: unknown) => {
  if (!(error instanceof UploadError)) throw error;
  return c.json(
    { error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) } },
    error.status
  );
};

const requireUploader = async (c: Context, next: () => Promise<void>) => {
  if (!canUpload(accountName(c))) {
    return c.json({ error: { code: "UPLOAD_FORBIDDEN", message: "This account may not upload." } }, 403);
  }
  await next();
};

app.get("/api/uploads", protectedRoute(async (c) => {
  const account = accountName(c) ?? "";
  const store = uploadStore();
  const allowed = canUpload(account);
  return c.json({
    canUpload: allowed,
    maxFileSize: store.maxFileSize,
    acceptedTypes: [...ACCEPTED_TYPES],
    writableTagTypes: [...WRITABLE_TAG_TYPES],
    cueSheets: true,
    uploads: allowed ? await store.list(account) : [],
  }, 200);
}));

app.post("/api/uploads", authenticated, requireUploader, validateJsonBody("createUpload"), async (c) => {
  const { files, sendAll } = await c.req.json<{ files: UploadFileRequest[]; sendAll?: boolean }>();
  try {
    return c.json(await uploadStore().create(accountName(c) ?? "", files, { sendAll: sendAll === true }), 201);
  } catch (error) {
    return uploadError(c, error);
  }
});

app.get("/api/uploads/naming-scheme", protectedRoute(async (c) => c.json(await uploadStore().namingScheme(), 200)));

app.put("/api/uploads/naming-scheme", authenticated, requireUploader, validateJsonBody("setNamingScheme"), async (c) => {
  try {
    return c.json(await uploadStore().setNamingScheme(await c.req.json()), 200);
  } catch (error) {
    return uploadError(c, error);
  }
});

app.delete("/api/uploads/:uploadId", authenticated, requireUploader, async (c) => {
  try {
    await uploadStore().cancel(accountName(c) ?? "", c.req.param("uploadId") ?? "");
    return c.body(null, 204);
  } catch (error) {
    return uploadError(c, error);
  }
});

// HEAD in the API; Hono answers HEAD with this GET handler, without a body.
app.get("/api/uploads/:uploadId/files/:fileId", authenticated, async (c) => {
  try {
    const offset = await uploadStore().offset(accountName(c) ?? "", c.req.param("uploadId") ?? "", c.req.param("fileId") ?? "");
    return c.body(null, 200, { "Upload-Offset": String(offset), "Cache-Control": "no-store" });
  } catch (error) {
    if (error instanceof UploadError) return c.body(null, error.status === 403 ? 404 : error.status);
    throw error;
  }
});

app.put("/api/uploads/:uploadId/files/:fileId", authenticated, requireUploader, async (c) => {
  try {
    const status = await uploadStore().receive(
      accountName(c) ?? "",
      c.req.param("uploadId") ?? "",
      c.req.param("fileId") ?? "",
      c.req.raw.body,
      c.req.header("content-range")
    );
    return c.json(status, 200);
  } catch (error) {
    return uploadError(c, error);
  }
});

app.post("/api/uploads/:uploadId/commit", authenticated, requireUploader, async (c) => {
  const options = { dryRun: false, overwrite: false };
  if (c.req.header("content-type")?.split(";")[0] === "application/json") {
    try {
      const body = (await c.req.json()) as Record<string, unknown> | null;
      for (const key of ["dryRun", "overwrite"] as const) {
        if (!body || typeof body !== "object" || !(key in body)) continue;
        const value = body[key];
        if (typeof value !== "boolean") {
          return c.json({ error: { code: "INVALID_REQUEST", message: `${key} must be true or false` } }, 400);
        }
        options[key] = value;
      }
    } catch {
      return c.json({ error: { code: "INVALID_REQUEST", message: "Invalid JSON body" } }, 400);
    }
  }
  try {
    return c.json(
      await uploadStore().commit(accountName(c) ?? "", c.req.param("uploadId") ?? "", options.dryRun, options.overwrite),
      200
    );
  } catch (error) {
    return uploadError(c, error);
  }
});

// Public: plugin files are code and assets, loaded with import(), which cannot send a token.
app.get("/plugins/:pluginId/:version/*", async (c) => {
  const match = /^\/plugins\/([^/]+)\/([^/]+)\/(.+)$/.exec(new URL(c.req.url).pathname);
  const file = match && (await getPluginStore().resolveFile(match[1]!, match[2]!, match[3]!));
  if (!file) return c.text("Not Found", 404);
  const headers: Record<string, string> = {
    "Content-Type": file.contentType,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "public, max-age=31536000, immutable",
    Expires: new Date(Date.now() + 31536000 * 1000).toUTCString(),
  };
  if (file.contentType === "image/svg+xml") {
    // An SVG opened on its own must not be able to run script on this origin.
    headers["Content-Security-Policy"] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
  }
  return c.body(new Uint8Array(await fs.promises.readFile(file.filePath)), 200, headers);
});

app.use("*", async (c, next) => {
  await next();
  const requestPath = c.req.path;
  if (
    c.res.status !== 200 ||
    requestPath === "/" ||
    requestPath.endsWith("/node-music.v2.json") ||
    requestPath.endsWith("/index.html") ||
    requestPath.endsWith("/progress.txt")
  ) return;

  const expires = new Date(Date.now() + 31536000 * 1000);
  c.header("Cache-Control", "public, max-age=31536000, immutable");
  c.header("Expires", expires.toUTCString());
});
app.use("*", serveStatic({ root: "./public" }));
app.notFound((c) => c.text("Not Found", 404));

/** Without these handlers the last seconds before a stop would never be sent. */
function stopTelemetryOnExit() {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      // The handler is gone by now, so the signal ends the process the way it normally does.
      void stopTelemetry().finally(() => process.kill(process.pid, signal));
    });
  }
}

export const startup = () => {
  const sending = startTelemetry({
    info: (message) => logger.info(message),
    localWarning: (message) => logger.warn(message, localOnly),
  });
  if (sending) stopTelemetryOnExit();
  getJwtSecret();
  migrateUsers();
  const pluginStore = getPluginStore();
  pluginStore.cleanup().then(
    () => pluginStore.watch(),
    (error: unknown) => logger.error(`Unable to clean up plugins: ${error instanceof Error ? error.message : String(error)}`)
  );
  const uploads = uploadStore();
  const cleanUploads = () =>
    uploads.cleanup().catch((error: unknown) =>
      logger.error(`Unable to clean up uploads: ${error instanceof Error ? error.message : String(error)}`)
    );
  void cleanUploads();
  setInterval(cleanUploads, 60 * 60 * 1000).unref();
  removeStaleCollection();
  if (remotePlaybackEnabled()) getPlaybackService().start();
  resumeLibraryScan().catch((error: unknown) =>
    logger.error(`Unable to finish the stopped scan: ${error instanceof Error ? error.message : String(error)}`)
  );
  const port = Number(process.env.PORT || 16882);
  if (!doKeysExist()) void generateKeys();
  if (process.env.USESSL === "true") {
    serve(
      {
        fetch: app.fetch,
        port,
        createServer: https.createServer,
        serverOptions: {
          key: fs.readFileSync(process.env.SSLKEY ?? "", "utf8"),
          cert: fs.readFileSync(process.env.SSLCERT ?? "", "utf8"),
        },
      },
      (address) => {
        logger.info(
          `node mp3stream ${pkg.version} is set-up and running in HTTPS mode on port ${address.port}`
        );
      }
    );
  } else {
    serve({ fetch: app.fetch, port }, (address) => {
      logger.info(
        `node mp3stream ${pkg.version} is set-up and running in HTTP mode on port ${address.port}`
      );
    });
  }
};

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) startup();
