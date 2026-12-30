import { trace } from "@opentelemetry/api";
import { Hono, type Context } from "hono";
import { accountName, bearerAuth } from "../middleware/bearerAuth.ts";
import { maxJsonListBytes, validateJsonBody } from "../openapi/validation.ts";
import createLogger from "../platform/logger.ts";
import type { ClientReport, OutputMode, RemoteCommand } from "../playback/client.ts";
import { PlaybackError } from "../playback/errors.ts";
import { markFailed } from "../playback/spans.ts";
import type { HandoverPlaylist, Sound } from "../playback/renderer.ts";
import { getPlaybackService, remotePlaybackEnabled, type ClientRegistration, type NowPlaying } from "../playback/service.ts";
import type { LoadRequest, QueueItem } from "../playback/session.ts";
import { forLog } from "../platform/requestPath.ts";

const logger = createLogger("app");

/** Remote playback: DLNA and Cast devices, and other JSMusicDB apps. */
export const playbackRoutes = new Hono();

/** A JSMusicDB window's client id, as the spec allows it; undefined otherwise. */
export const clientIdOf = (value: string | undefined): string | undefined =>
  value !== undefined && /^[A-Za-z0-9_-]{8,64}$/.test(value) ? value : undefined;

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
      // on the request's span, with the device's answer in the log, so Grafana shows why;
      // a window that took the music over is no failure, nor is a queue that changed meanwhile
      const failed = !(error instanceof PlaybackError && (error.code === "TAKEN_OVER" || error.code === "QUEUE_CHANGED"));
      if (failed) markFailed(trace.getActiveSpan(), error);
      if (error instanceof PlaybackError) {
        if (failed) logger.warn(`Playback on ${forLog(targetId)} failed: ${error.code}: ${error.message}`);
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

playbackRoutes.get("/api/playback/targets", bearerAuth, playbackRoute((c) =>
  c.json({ targets: getPlaybackService().list(accountName(c)) }, 200)));

/** A playback route for a window's client id: 400 for one the spec doesn't allow. */
const clientRoute = (handler: (c: Context, clientId: string) => Response | Promise<Response>) =>
  playbackRoute((c) => {
    const clientId = clientIdOf(c.req.param("clientId"));
    if (clientId === undefined) return c.json({ error: { code: "INVALID_REQUEST", message: "Invalid client id" } }, 400);
    return handler(c, clientId);
  });

playbackRoutes.put("/api/playback/clients/:clientId", bearerAuth, validateJsonBody("registerPlaybackClient"), clientRoute(async (c, clientId) => {
  await getPlaybackService().registerClient(accountName(c), clientId, await c.req.json<ClientRegistration>());
  return c.body(null, 204);
}));

playbackRoutes.delete("/api/playback/clients/:clientId", bearerAuth, clientRoute((c, clientId) => {
  getPlaybackService().unregisterClient(accountName(c), clientId);
  return c.body(null, 204);
}));

playbackRoutes.post("/api/playback/clients/:clientId/reports", bearerAuth, validateJsonBody("reportPlaybackClient"), clientRoute(async (c, clientId) => {
  getPlaybackService().reportClient(accountName(c), clientId, await c.req.json<ClientReport>());
  return c.body(null, 204);
}));

playbackRoutes.put("/api/playback/clients/:clientId/now-playing", bearerAuth, validateJsonBody("publishPlaybackClientNowPlaying", maxJsonListBytes), clientRoute(async (c, clientId) => {
  getPlaybackService().publishNowPlaying(accountName(c), clientId, await c.req.json<NowPlaying>());
  return c.body(null, 204);
}));

playbackRoutes.post("/api/playback/discover", bearerAuth, playbackRoute((c) => {
  void getPlaybackService().discover();
  return c.body(null, 202);
}));

playbackRoutes.put("/api/playback/targets/:targetId/media", bearerAuth, validateJsonBody("loadPlaybackMedia", maxJsonListBytes), playbackRoute(async (c, targetId) => {
  const request = await c.req.json<LoadRequest>();
  return c.json(await control(c, targetId).load(request), 200);
}));

playbackRoutes.put("/api/playback/targets/:targetId/next", bearerAuth, validateJsonBody("setPlaybackTargetNext", maxJsonListBytes), playbackRoute(async (c, targetId) => {
  const { next, playlist } = await c.req.json<{ next: QueueItem[]; playlist?: HandoverPlaylist }>();
  control(c, targetId).setNext(next, playlist);
  return c.body(null, 204);
}));

playbackRoutes.post("/api/playback/targets/:targetId/play", bearerAuth, playbackRoute(async (c, targetId) => {
  await control(c, targetId).play();
  return c.body(null, 204);
}));

playbackRoutes.post("/api/playback/targets/:targetId/pause", bearerAuth, playbackRoute(async (c, targetId) => {
  await control(c, targetId).pause();
  return c.body(null, 204);
}));

playbackRoutes.post("/api/playback/targets/:targetId/stop", bearerAuth, playbackRoute(async (c, targetId) => {
  await control(c, targetId).stop();
  return c.body(null, 204);
}));

playbackRoutes.put("/api/playback/targets/:targetId/position", bearerAuth, validateJsonBody("seekPlaybackTarget"), playbackRoute(async (c, targetId) => {
  const { positionMs } = await c.req.json<{ positionMs: number }>();
  await control(c, targetId).seek(positionMs);
  return c.body(null, 204);
}));

playbackRoutes.put("/api/playback/targets/:targetId/volume", bearerAuth, validateJsonBody("setPlaybackTargetVolume"), playbackRoute(async (c, targetId) => {
  const change = await c.req.json<{ volume?: number; muted?: boolean }>();
  await control(c, targetId).setVolume(change);
  return c.body(null, 204);
}));

playbackRoutes.put("/api/playback/targets/:targetId/sound", bearerAuth, validateJsonBody("setPlaybackTargetSound"), playbackRoute(async (c, targetId) => {
  await control(c, targetId).setSound(await c.req.json<Sound>());
  return c.body(null, 204);
}));

playbackRoutes.put("/api/playback/targets/:targetId/output", bearerAuth, validateJsonBody("setPlaybackTargetOutput"), playbackRoute(async (c, targetId) => {
  const { mode } = await c.req.json<{ mode: OutputMode }>();
  await getPlaybackService().setOutput(targetId, accountName(c), mode, clientName(c));
  return c.body(null, 204);
}));

playbackRoutes.get("/api/playback/targets/:targetId/state", bearerAuth, playbackRoute(async (c, targetId) =>
  c.json(await getPlaybackService().knownSession(targetId, accountName(c)).refresh(), 200)));

playbackRoutes.get("/api/playback/targets/:targetId/now-playing", bearerAuth, playbackRoute((c, targetId) =>
  c.json(getPlaybackService().nowPlaying(targetId, accountName(c)), 200)));

playbackRoutes.post("/api/playback/targets/:targetId/remote", bearerAuth, validateJsonBody("sendPlaybackRemoteCommand", maxJsonListBytes), playbackRoute(async (c, targetId) => {
  await getPlaybackService().remote(targetId, accountName(c), await c.req.json<RemoteCommand>(), clientName(c));
  return c.body(null, 204);
}));

playbackRoutes.get("/api/playback/targets/:targetId/log", bearerAuth, playbackRoute((c, targetId) => {
  const since = c.req.query("since");
  const time = since === undefined ? undefined : new Date(since);
  if (time && Number.isNaN(time.getTime())) {
    return c.json({ error: { code: "INVALID_REQUEST", message: "since must be a date-time" } }, 400);
  }
  return c.json({ entries: getPlaybackService().knownSession(targetId, accountName(c)).log(time) }, 200);
}));
