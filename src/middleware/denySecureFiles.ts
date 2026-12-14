import path from "node:path";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context, Next } from "hono";
import createLogger from "../modules/logger.ts";
import { forLog, isInside, realpathOrNull, resolveRequestPath } from "../modules/requestPath.ts";

/**
 * Files under public/data/secure (JWT secret, user database, ...) must stay inside the
 * persistent public/data volume, but must never be reachable over HTTP. Only server code
 * may read them directly from disk.
 *
 * public/data/plugins is denied the same way: plugin files only go out through
 * GET /plugins/…, which checks that the plugin is enabled and sets the headers.
 *
 * This guard runs before every route. It resolves the request path the way a static file
 * server would (percent-decoding, backslashes, dot segments, symlinks) and answers 404 for
 * anything that lands inside a denied directory, so the response does not confirm that
 * the directory or a file in it exists.
 */
const publicRoot = path.resolve("./public");
const deniedRoots = [
  path.resolve("./public/data/secure"),
  path.resolve("./public/data/plugins"),
];
const logger = createLogger("secure-files");

function clientAddress(c: Context): string | undefined {
  try {
    return getConnInfo(c).remote.address;
  } catch {
    // No socket, e.g. requests made in-process through app.request().
    return undefined;
  }
}

const realDeniedRoots = new Map<string, string | null>();

export async function isSecurePath(requestPath: string): Promise<boolean> {
  const candidate = resolveRequestPath(publicRoot, requestPath);
  if (candidate === null) return true;
  if (deniedRoots.some((root) => isInside(candidate, root))) return true;

  // A symlink elsewhere under public/ must not expose a denied directory either.
  const realCandidate = await realpathOrNull(candidate);
  if (realCandidate === null) return false;
  for (const root of deniedRoots) {
    if (!realDeniedRoots.has(root) || realDeniedRoots.get(root) === null) {
      realDeniedRoots.set(root, await realpathOrNull(root));
    }
    if (isInside(realCandidate, realDeniedRoots.get(root) ?? root)) return true;
  }
  return false;
}

export async function denySecureFiles(c: Context, next: Next) {
  if (await isSecurePath(c.req.path)) {
    logger.warn(
      `Blocked HTTP access to secure files: method=${c.req.method} path=${forLog(c.req.path)} ` +
      `ip=${forLog(clientAddress(c))} forwardedFor=${forLog(c.req.header("x-forwarded-for"))} ` +
      `userAgent=${forLog(c.req.header("user-agent"))}`
    );
    return c.text("Not Found", 404);
  }
  await next();
}
