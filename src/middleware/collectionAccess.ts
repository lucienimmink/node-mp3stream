import path from "node:path";
import type { Context, Next } from "hono";
import { bearerAuth } from "./bearerAuth.ts";
import { reaches } from "./denySecureFiles.ts";

/** What the scanner wrote about the whole library; the second is that of scanner.py 2. */
const collectionFiles = ["node-music.v2.json", "node-music.json"].map((name) =>
  path.resolve("./public/data", name)
);

/**
 * The collection names every file in the library, so it is for signed-in
 * accounts only. It is a static file: whatever address leads to it needs a
 * token, also one that is encoded or has dot segments. Mounted after cors, so
 * that an app on another site can read the 401 and refresh its token.
 */
export async function protectCollection(c: Context, next: Next) {
  if (!(await reaches(c.req.path, { files: collectionFiles }))) return next();
  // a proxy or CDN may not keep it for others; a browser checks it every time
  const onlyHere = () => c.header("Cache-Control", "private, max-age=0");
  onlyHere();
  await bearerAuth(c, next);
  // the static files set their own
  onlyHere();
}
