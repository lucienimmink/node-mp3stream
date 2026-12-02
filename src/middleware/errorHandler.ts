import type { Context } from "hono";
import createLogger from "../modules/logger.ts";
import {
  AuthenticationRequiredError,
  InvalidRequestError,
  MediaNotFoundError,
  TargetNotFoundError,
  TargetUnavailableError,
  UnsupportedMediaError,
  UnsupportedOperationError,
  InvalidPositionError,
  CommandTimeoutError,
} from "../domain/errors.ts";

const logger = createLogger("errorHandler");

export function errorResponse(error: unknown, c: Context) {
  if (error instanceof AuthenticationRequiredError) {
    return c.json({ error: { code: "UNAUTHORIZED", message: "Bearer authentication required" } }, 401);
  }
  if (error instanceof InvalidRequestError || error instanceof InvalidPositionError) {
    return c.json({ error: { code: "INVALID_REQUEST", message: error.message } }, 400);
  }
  if (error instanceof MediaNotFoundError) {
    return c.json({ error: { code: "MEDIA_NOT_FOUND", message: "Media resource not found" } }, 404);
  }
  if (error instanceof TargetNotFoundError) {
    return c.json({ error: { code: "TARGET_NOT_FOUND", message: "Playback target not found" } }, 404);
  }
  if (error instanceof TargetUnavailableError) {
    return c.json({ error: { code: "TARGET_UNAVAILABLE", message: "Playback target unavailable" } }, 409);
  }
  if (error instanceof UnsupportedMediaError) {
    return c.json({ error: { code: "UNSUPPORTED_MEDIA", message: "Unsupported media" } }, 415);
  }
  if (error instanceof UnsupportedOperationError) {
    return c.json({ error: { code: "UNSUPPORTED_OPERATION", message: "Unsupported operation" } }, 422);
  }
  if (error instanceof CommandTimeoutError) {
    return c.json({ error: { code: "COMMAND_TIMEOUT", message: "Playback command timed out" } }, 504);
  }
  logger.error(
    error instanceof Error ? error.stack ?? error.message : String(error)
  );
  return c.json({ error: { code: "INTERNAL_ERROR", message: "Internal server error" } }, 500);
}
