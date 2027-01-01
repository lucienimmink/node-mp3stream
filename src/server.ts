import "./platform/env.ts";

import { serve } from "@hono/node-server";
import pkg from "../package.json" with { type: "json" };
import { app } from "./app.ts";
import { ensureKeys } from "./auth/keys.ts";
import { migrateUsers } from "./auth/users.ts";
import { getJwtSecret } from "./auth/jwt.ts";
import { removeStaleCollection, resumeLibraryScan } from "./library/scan.ts";
import createLogger, { localOnly } from "./platform/logger.ts";
import { getPlaybackService, remotePlaybackEnabled } from "./playback/service.ts";
import { getPluginStore } from "./plugins/store.ts";
import { startTelemetry, stopTelemetry } from "./platform/telemetry.ts";
import { uploadStore } from "./routes/uploads.ts";

const logger = createLogger("app");

/** Without these handlers the last seconds before a stop would never be sent. */
function stopTelemetryOnExit() {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      // The handler is gone by now, so the signal ends the process the way it normally does.
      void stopTelemetry().finally(() => process.kill(process.pid, signal));
    });
  }
}

const startup = () => {
  const sending = startTelemetry({
    info: (message) => logger.info(message),
    localWarning: (message) => logger.warn(message, localOnly),
  });
  if (sending) stopTelemetryOnExit();
  getJwtSecret();
  migrateUsers();
  const pluginStore = getPluginStore();
  pluginStore.cleanup().then(
    () => pluginStore.watch(),
    (error: unknown) => logger.error(`Unable to clean up plugins: ${error instanceof Error ? error.message : String(error)}`)
  );
  const uploads = uploadStore();
  const cleanUploads = () =>
    uploads.cleanup().catch((error: unknown) =>
      logger.error(`Unable to clean up uploads: ${error instanceof Error ? error.message : String(error)}`)
    );
  void cleanUploads();
  setInterval(cleanUploads, 60 * 60 * 1000).unref();
  removeStaleCollection();
  if (remotePlaybackEnabled()) getPlaybackService().start();
  resumeLibraryScan().catch((error: unknown) =>
    logger.error(`Unable to finish the stopped scan: ${error instanceof Error ? error.message : String(error)}`)
  );
  const port = Number(process.env.PORT || 16882);
  // sign-in needs the key pair, so it exists before the first request
  ensureKeys().then(
    () =>
      serve({ fetch: app.fetch, port }, (address) => {
        logger.info(`node mp3stream ${pkg.version} is set-up and running on port ${address.port}`);
      }),
    (error: unknown) => {
      logger.error(`Unable to set up the sign-in key pair: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  );
};

startup();
