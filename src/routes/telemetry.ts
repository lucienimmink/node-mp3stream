import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { accountName, bearerAuth } from "../middleware/bearerAuth.ts";
import { validateJsonBody } from "../openapi/validation.ts";
import { forwardReport, maxReportBytes, reportTooSoon, type TelemetryReport } from "../platform/clientReports.ts";
import { telemetryEnabled } from "../platform/telemetry.ts";

/** What JSMusicDB reports about itself, sent on to the OpenTelemetry collector. */
export const telemetryRoutes = new Hono();

telemetryRoutes.get("/api/telemetry", bearerAuth, (c) => {
  c.header("Cache-Control", "no-store");
  return c.json({ enabled: telemetryEnabled() });
});

telemetryRoutes.post(
  "/api/telemetry",
  bearerAuth,
  async (c, next) => {
    if (!telemetryEnabled()) {
      return c.json({ error: { code: "TELEMETRY_DISABLED", message: "Telemetry is off" } }, 404);
    }
    const wait = reportTooSoon(accountName(c) ?? "");
    if (wait !== undefined) {
      c.header("Retry-After", String(wait));
      return c.json({ error: { code: "TOO_MANY_REPORTS", message: "Too many reports" } }, 429);
    }
    return next();
  },
  bodyLimit({
    maxSize: maxReportBytes,
    onError: (c) => c.json({ error: { code: "REPORT_TOO_LARGE", message: "The report is too large" } }, 413),
  }),
  validateJsonBody("createTelemetryReport"),
  async (c) => {
    forwardReport(await c.req.json<TelemetryReport>(), accountName(c) ?? "", c.req.header("user-agent"));
    return c.body(null, 204);
  }
);
