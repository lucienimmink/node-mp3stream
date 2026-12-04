import fs from "node:fs/promises";
import path from "node:path";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context, Next } from "hono";
import createLogger from "../modules/logger.ts";

/**
 * Files under public/data/secure (JWT secret, user database, ...) must stay inside the
 * persistent public/data volume, but must never be reachable over HTTP. Only server code
 * may read them directly from disk.
 *
 * This guard runs before every route. It resolves the request path the way a static file
 * server would (percent-decoding, backslashes, dot segments, symlinks) and answers 404 for
 * anything that lands inside the secure directory, so the response does not confirm that
 * the directory or a file in it exists.
 */
const publicRoot = path.resolve("./public");
const secureRoot = path.resolve("./public/data/secure");
const maxDecodePasses = 5;
const maxLoggedValueLength = 512;
const logger = createLogger("secure-files");

/** Request values are attacker-controlled: quote and escape them so they cannot forge log lines. */
function forLog(value: string | undefined): string {
  if (value === undefined || value === "") return "-";
  const truncated = value.length > maxLoggedValueLength ? `${value.slice(0, maxLoggedValueLength)}…` : value;
  return JSON.stringify(truncated);
}

function clientAddress(c: Context): string | undefined {
  try {
    return getConnInfo(c).remote.address;
  } catch {
    // No socket, e.g. requests made in-process through app.request().
    return undefined;
  }
}

function isInside(candidate: string, root: string): boolean {
  // Compare case-insensitively so case-insensitive filesystems cannot be used to sidestep the check.
  const relative = path.relative(root.toLowerCase(), candidate.toLowerCase());
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function decodeFully(requestPath: string): string | null {
  let current = requestPath;
  for (let pass = 0; pass < maxDecodePasses; pass++) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      return null;
    }
    if (next === current) return current;
    current = next;
  }
  // Still changing after several passes: treat as hostile.
  return null;
}

async function realpathOrNull(target: string): Promise<string | null> {
  try {
    return await fs.realpath(target);
  } catch {
    return null;
  }
}

let realSecureRoot: string | null | undefined;

export async function isSecurePath(requestPath: string): Promise<boolean> {
  const decoded = decodeFully(requestPath);
  if (decoded === null || decoded.includes("\0")) return true;

  const normalized = decoded.replace(/\\/g, "/");
  const candidate = path.resolve(publicRoot, `.${path.posix.normalize(`/${normalized}`)}`);
  if (isInside(candidate, secureRoot)) return true;

  // A symlink elsewhere under public/ must not expose the secure directory either.
  const realCandidate = await realpathOrNull(candidate);
  if (realCandidate === null) return false;
  realSecureRoot ??= await realpathOrNull(secureRoot);
  return isInside(realCandidate, realSecureRoot ?? secureRoot);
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
