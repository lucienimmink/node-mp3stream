import type { Context, Next } from "hono";

/** Files that change while the server runs, so a browser must check them every time. */
const changes = (requestPath: string) =>
  requestPath === "/" ||
  requestPath.endsWith("/node-music.v2.json") ||
  requestPath.endsWith("/index.html") ||
  requestPath.endsWith("/progress.txt");

/** Asks browsers to check these on every request; runs before every route. */
export async function revalidate(c: Context, next: Next) {
  const requestPath = c.req.path;
  if (
    changes(requestPath) ||
    requestPath === "/version" ||
    requestPath === "/public-key" ||
    requestPath === "/proxy"
  ) {
    c.header("Cache-Control", "public, max-age=0");
    c.header("Expires", new Date().toUTCString());
  }
  await next();
}

/**
 * Lets browsers keep the rest of the static files for a year. Mounted after the
 * routes, so it only runs for what none of them answered.
 */
export async function cacheStaticFiles(c: Context, next: Next) {
  await next();
  if (c.res.status !== 200 || changes(c.req.path)) return;
  const expires = new Date(Date.now() + 31536000 * 1000);
  c.header("Cache-Control", "public, max-age=31536000, immutable");
  c.header("Expires", expires.toUTCString());
}
