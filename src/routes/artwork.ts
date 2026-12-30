import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { bearerAuth } from "../middleware/bearerAuth.ts";
import { ArtworkUploadError, artworkFolder, cacheArtwork, findArtworkThumbnail, findCachedArtwork } from "../library/artwork.ts";
import createLogger from "../platform/logger.ts";
import { fetchPublicResource, ProxyError } from "../library/proxy.ts";

const logger = createLogger("app");

/** Cached album and artist art, and the proxy JSMusicDB fetches remote art and metadata through. */
export const artworkRoutes = new Hono();

artworkRoutes.get("/image", async (c) => {
  const mbid = c.req.query("mbid");
  const imageUrl = c.req.query("url");
  if (!mbid && !imageUrl) return c.body(null, 400);

  const matched = await findCachedArtwork(mbid, imageUrl);
  if (matched) {
    const host = `//${c.req.header("host")}`;
    const [folder, thumbnail] = await Promise.all([artworkFolder(matched), findArtworkThumbnail(matched)]);
    return c.json({
      url: `${host}${folder}/${matched}`,
      ...(thumbnail && { thumbnail: `${host}${thumbnail}` }),
    });
  }
  return c.body(null, 404, {
    "Cache-Control": "no-store",
    Expires: new Date(Date.now() - 1000).toUTCString(),
  });
});

artworkRoutes.post(
  "/image",
  bodyLimit({
    maxSize: 5 * 1024 * 1024 + 16 * 1024,
    onError: (c) => c.body(null, 413),
  }),
  bearerAuth,
  async (c) => {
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
  }
);
artworkRoutes.get("/proxy", bearerAuth, async (c) => {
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
});

function safeProxyHost(remote: string): string {
  try {
    return new URL(remote).hostname;
  } catch {
    return "invalid target";
  }
}
