import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import pkg from "../package.json" with { type: "json" };
import { withoutArtworkVersion } from "./library/artwork.ts";
import { cacheStaticFiles, revalidate } from "./middleware/cacheHeaders.ts";
import { collection } from "./middleware/collection.ts";
import { protectCollection } from "./middleware/collectionAccess.ts";
import { cors } from "./middleware/cors.ts";
import { denySecureFiles } from "./middleware/denySecureFiles.ts";
import { errorResponse } from "./middleware/errorHandler.ts";
import { telemetry } from "./middleware/telemetry.ts";
import { rejectLegacyJwt } from "./openapi/validation.ts";
import { artworkRoutes } from "./routes/artwork.ts";
import { authRoutes } from "./routes/auth.ts";
import { libraryRoutes } from "./routes/library.ts";
import { mediaRoutes } from "./routes/media.ts";
import { playbackRoutes } from "./routes/playback.ts";
import { pluginRoutes } from "./routes/plugins.ts";
import { telemetryRoutes } from "./routes/telemetry.ts";
import { uploadRoutes } from "./routes/uploads.ts";

/** The HTTP app: middleware, then the API by area, then the static files. Started by server.ts. */
export const app = new Hono();

app.use("*", telemetry);
app.use("*", denySecureFiles);
app.use("*", rejectLegacyJwt);
app.use("*", cors);
app.use("*", revalidate);
app.use("*", protectCollection);

app.onError((error, c) => errorResponse(error, c));

app.route("/", authRoutes);
app.route("/", libraryRoutes);
app.route("/", mediaRoutes);
app.route("/", artworkRoutes);
app.route("/", telemetryRoutes);
app.route("/", playbackRoutes);
app.route("/", pluginRoutes);
app.route("/", uploadRoutes);
app.get("/version", (c) => c.json({ version: pkg.version }));

app.use("*", cacheStaticFiles);
app.use("/data/node-music.v2.json", collection("./public/data/node-music.v2.json"));
app.use("*", serveStatic({ root: "./public", rewriteRequestPath: withoutArtworkVersion }));
app.notFound((c) => c.text("Not Found", 404));
