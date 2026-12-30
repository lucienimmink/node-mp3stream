import path from "node:path";
import type { Context, Next } from "hono";
import { withoutArtworkVersion } from "../library/artwork.ts";
import { socketAddress } from "../platform/clientAddress.ts";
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

/**
 * Whether a request path leads to one of these files, or into one of these
 * directories, whatever way it is written. True as well for one that cannot be read.
 */
async function leadsTo(requestPath: string, roots: string[], files: string[]): Promise<boolean> {
  const candidate = resolveRequestPath(publicRoot, requestPath);
  if (candidate === null) return true;
  if (roots.some((root) => isInside(candidate, root))) return true;
  if (files.some((file) => samePath(candidate, file))) return true;

  // A symlink elsewhere under public/ must not expose it either.
  const realCandidate = await realpathOrNull(candidate);
  if (realCandidate === null) return false;
  for (const root of roots) {
    if (isInside(realCandidate, await realDeniedPath(root))) return true;
  }
  for (const file of files) {
    if (samePath(realCandidate, await realDeniedPath(file))) return true;
  }
  return false;
}

/** As leadsTo, also for the file that is served for an artwork address with a version in it. */
export async function reaches(
  requestPath: string,
  { roots = [], files = [] }: { roots?: string[]; files?: string[] }
): Promise<boolean> {
  const filePath = withoutArtworkVersion(requestPath);
  return (
    (await leadsTo(requestPath, roots, files)) ||
    (filePath !== requestPath && (await leadsTo(filePath, roots, files)))
  );
}

export async function denySecureFiles(c: Context, next: Next) {
  if (await reaches(c.req.path, { roots: deniedRoots, files: deniedFiles })) {
    logger.warn(
      `Blocked HTTP access to secure files: method=${c.req.method} path=${forLog(c.req.path)} ` +
      `ip=${forLog(socketAddress(c))} forwardedFor=${forLog(c.req.header("x-forwarded-for"))} ` +
      `userAgent=${forLog(c.req.header("user-agent"))}`
    );
    return c.text("Not Found", 404);
  }
  await next();
}
