import type { BigIntStats } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import type { Context, Next } from "hono";
import createLogger from "../platform/logger.ts";

const logger = createLogger("collection");

type Encoding = "br" | "gzip";

/** In order of preference. Quality 5 takes a tenth of a second for 10 MB; 11 takes many seconds. */
const COMPRESS: Record<Encoding, (data: Buffer) => Promise<Buffer>> = {
  br: (data) =>
    promisify(brotliCompress)(data, {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: 5,
        [constants.BROTLI_PARAM_SIZE_HINT]: data.length,
      },
    }),
  gzip: (data) => promisify(gzip)(data),
};

/** What the client takes, from its Accept-Encoding; undefined for the file as it is. */
export function chooseEncoding(accepted = ""): Encoding | undefined {
  const quality = new Map(
    accepted.split(",").map((entry) => {
      const [name, ...parameters] = entry.split(";").map((part) => part.trim().toLowerCase());
      const q = parameters.find((parameter) => parameter.startsWith("q="));
      return [name, q ? Number(q.slice(2)) : 1];
    })
  );
  return (["br", "gzip"] as const).find((name) => (quality.get(name) ?? quality.get("*") ?? 0) > 0);
}

/** Whether the client has this version already. An ETag goes before a date (RFC 9110, 13.2.2). */
function isUnchanged(c: Context, etag: string, modified: Date) {
  const tags = c.req.header("If-None-Match");
  // weak comparison: a proxy may have made the tag weak, or strong
  const opaque = (tag: string) => tag.trim().replace(/^W\//, "");
  if (tags !== undefined)
    return tags.trim() === "*" || tags.split(",").some((tag) => opaque(tag) === opaque(etag));
  const since = Date.parse(c.req.header("If-Modified-Since") ?? "");
  // the header has whole seconds
  return Math.floor(modified.getTime() / 1000) * 1000 <= since;
}

/**
 * Serves the collection compressed, and not at all to a client that has it
 * already: it is by far the largest file an app loads as it starts. Each
 * version is compressed once, when it is first asked for, and kept in memory.
 */
export function collection(file: string) {
  let etag = "";
  const compressed = new Map<Encoding, Promise<Buffer>>();

  const inEncoding = (encoding: Encoding) => {
    const known = compressed.get(encoding);
    if (known) return known;
    const made = readFile(file).then(COMPRESS[encoding]);
    compressed.set(encoding, made);
    made.catch(() => {
      if (compressed.get(encoding) === made) compressed.delete(encoding);
    });
    return made;
  };

  return async (c: Context, next: Next) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") return next();
    let stats: BigIntStats;
    try {
      stats = await stat(file, { bigint: true });
    } catch {
      // no collection yet: the static files answer with a 404
      return next();
    }
    const current = `W/"${stats.size.toString(36)}-${stats.mtimeNs.toString(36)}"`;
    // a scan wrote it again
    if (current !== etag) {
      etag = current;
      compressed.clear();
    }
    c.header("ETag", current);
    c.header("Last-Modified", stats.mtime.toUTCString());
    c.header("Vary", "Accept-Encoding", { append: true });
    if (isUnchanged(c, current, stats.mtime)) return c.body(null, 304);

    const encoding = chooseEncoding(c.req.header("Accept-Encoding"));
    // a range is of the file as it is
    if (!encoding || c.req.header("Range")) return next();
    try {
      const data = await inEncoding(encoding);
      c.header("Content-Type", "application/json");
      c.header("Content-Encoding", encoding);
      c.header("Content-Length", String(data.length));
      if (c.req.method === "HEAD") return c.body(null);
      return c.body(new Uint8Array(data));
    } catch (error) {
      logger.error(`Unable to compress the collection: ${error instanceof Error ? error.message : String(error)}`);
      return next();
    }
  };
}
