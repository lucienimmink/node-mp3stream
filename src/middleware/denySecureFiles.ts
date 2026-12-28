import path from "node:path";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context, Next } from "hono";
import { withoutArtworkVersion } from "../library/artwork.ts";
import createLogger from "../platform/logger.ts";
import { forLog, isInside, realpathOrNull, resolveRequestPath } from "../platform/requestPath.ts";

/**
 * Files under public/data/secure (JWT secret, user database, ...) must stay inside the
 * persistent public/data volume, but must never be reachable over HTTP. Only server code
 * may read them directly from disk.
 *
 * public/data/plugins is denied the same way: plugin files only go out through
 * GET /plugins/…, which checks that the plugin is enabled and sets the headers.
 *
 * A few files in public/data are denied too: scanner.py's state (every folder and file
 * name in the library), lock (host name and process ID) and lookup progress (sent to
 * signed-in clients through /progress and its event), and the scans still to do.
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
const deniedFiles = [
  ".scanner-state.json",
  ".scanner-state.json.partial",
  ".scanner.lock",
  "lookup-progress.json",
  "lookup-progress.json.partial",
  "scan-pending.json",
].map((name) => path.resolve("./public/data", name));
const logger = createLogger("secure-files");

function clientAddress(c: Context): string | undefined {
  try {
    return getConnInfo(c).remote.address;
  } catch {
    // No socket, e.g. requests made in-process through app.request().
    return undefined;
  }
}

const realDenied = new Map<string, string | null>();

async function realDeniedPath(denied: string): Promise<string> {
  if (!realDenied.has(denied) || realDenied.get(denied) === null) {
    realDenied.set(denied, await realpathOrNull(denied));
  }
  return realDenied.get(denied) ?? denied;
}

/** Case-insensitive, as isInside, so a case-insensitive filesystem cannot sidestep the check. */
function samePath(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export async function isSecurePath(requestPath: string): Promise<boolean> {
  const candidate = resolveRequestPath(publicRoot, requestPath);
  if (candidate === null) return true;
  if (deniedRoots.some((root) => isInside(candidate, root))) return true;
  if (deniedFiles.some((file) => samePath(candidate, file))) return true;

  // A symlink elsewhere under public/ must not expose a denied directory either.
  const realCandidate = await realpathOrNull(candidate);
  if (realCandidate === null) return false;
  for (const root of deniedRoots) {
    if (isInside(realCandidate, await realDeniedPath(root))) return true;
  }
  for (const file of deniedFiles) {
    if (samePath(realCandidate, await realDeniedPath(file))) return true;
  }
  return false;
}

export async function denySecureFiles(c: Context, next: Next) {
  const requestPath = c.req.path;
  const filePath = withoutArtworkVersion(requestPath);
  if (
    (await isSecurePath(requestPath)) ||
    (filePath !== requestPath && (await isSecurePath(filePath)))
  ) {
    logger.warn(
      `Blocked HTTP access to secure files: method=${c.req.method} path=${forLog(c.req.path)} ` +
      `ip=${forLog(clientAddress(c))} forwardedFor=${forLog(c.req.header("x-forwarded-for"))} ` +
      `userAgent=${forLog(c.req.header("user-agent"))}`
    );
    return c.text("Not Found", 404);
  }
  await next();
}
