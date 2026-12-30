import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { accountName, bearerAuth } from "../middleware/bearerAuth.ts";
import { getLibraryScanProgress, startLibraryScan, startMusicBrainzLookup } from "../library/scan.ts";
import { getLookupServices, setLookupServices } from "../library/lookupServices.ts";
import { validateJsonBody } from "../openapi/validation.ts";
import createLogger from "../platform/logger.ts";
import { getPlaybackService, remotePlaybackEnabled } from "../playback/service.ts";
import { sessionVersion } from "../auth/users.ts";
import { registerSseClient, writeSse } from "../platform/events.ts";
import { clientIdOf } from "./playback.ts";

const logger = createLogger("app");

/** Whether the account was signed out everywhere since its sessions had this version. */
function sessionsEnded(account: string | undefined, version: number): boolean {
  try {
    return sessionVersion(account ?? "") > version;
  } catch (error) {
    logger.warn(`Unable to check the session of an event stream: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/** The collection's scan, and the event stream that reports it and everything else. */
export const libraryRoutes = new Hono();

libraryRoutes.get("/progress", bearerAuth, async (c) => {
  return c.json(getLibraryScanProgress());
});

libraryRoutes.post("/rescan", bearerAuth, async (c) => {
  try {
    await startLibraryScan();
    return c.body(null, 202);
  } catch (error) {
    logger.error(
      `Unable to start music library scan: ${error instanceof Error ? error.message : String(error)}`
    );
    return c.body(null, 500);
  }
});

libraryRoutes.post("/lookup", bearerAuth, async (c) => {
  try {
    await startMusicBrainzLookup();
    return c.body(null, 202);
  } catch (error) {
    logger.error(
      `Unable to start the MusicBrainz lookup: ${error instanceof Error ? error.message : String(error)}`
    );
    return c.body(null, 500);
  }
});

/** The web services the lookup asks, and which are turned off. */
libraryRoutes.get("/api/lookup/services", bearerAuth, async (c) => c.json(getLookupServices(), 200));

libraryRoutes.put("/api/lookup/services", bearerAuth, validateJsonBody("setLookupServices"), async (c) =>
  c.json(setLookupServices(await c.req.json()), 200)
);

libraryRoutes.get("/stream", bearerAuth, async (c) => {
  const clientId = clientIdOf(c.req.query("clientId"));
  const account = accountName(c);
  const version = sessionVersion(account ?? "");
  const response = streamSSE(c, async (stream) => {
    const unregister = registerSseClient(stream, account, clientId);
    if (clientId !== undefined && remotePlaybackEnabled()) getPlaybackService().clientStreamOpened(account, clientId);
    let end = () => {};
    const ended = new Promise<void>((resolve) => { end = resolve; });
    stream.onAbort(() => end());
    const keepAlive = setInterval(() => {
      if (sessionsEnded(account, version)) return end();
      void stream.write(": keep-alive\n\n");
    }, 15_000);
    keepAlive.unref();
    try {
      await writeSse(stream, "library.scan-progress", getLibraryScanProgress());
      await ended;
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
});
