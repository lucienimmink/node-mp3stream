import type { Context } from "hono";
import createLogger from "../platform/logger.ts";
import { AuthenticationRequiredError } from "./bearerAuth.ts";

const logger = createLogger("errorHandler");

export function errorResponse(error: unknown, c: Context) {
  if (error instanceof AuthenticationRequiredError) {
    return c.json({ error: { code: "UNAUTHORIZED", message: "Bearer authentication required" } }, 401);
  }
  logger.error(
    error instanceof Error ? error.stack ?? error.message : String(error)
  );
  return c.json({ error: { code: "INTERNAL_ERROR", message: "Internal server error" } }, 500);
}
