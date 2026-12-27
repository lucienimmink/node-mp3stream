import type { components } from "../generated/openapi/schema.d.ts";

export type PlaybackErrorCode = components["schemas"]["PlaybackErrorCode"];

const STATUS: Record<PlaybackErrorCode, number> = {
  TARGET_NOT_FOUND: 404,
  TARGET_UNAVAILABLE: 409,
  UNSUPPORTED_OPERATION: 422,
  UNSUPPORTED_MEDIA: 415,
  MEDIA_NOT_FOUND: 404,
  MEDIA_NOT_REACHABLE: 409,
  INVALID_POSITION: 400,
  // the device refused in its state, such as UPnP 701 "transition not available";
  // the operations have no 502 in the spec
  UPNP_ERROR: 409,
  CAST_ERROR: 409,
  COMMAND_TIMEOUT: 504,
  AUTHENTICATION_REQUIRED: 401,
  // a JSMusicDB window: the browser won't start sound yet, or it took the music over
  AUTOPLAY_BLOCKED: 409,
  TAKEN_OVER: 409,
  // what a window plays: the queue is another one by now, or was never sent
  QUEUE_CHANGED: 409,
  INTERNAL_ERROR: 500,
};

/** A playback failure, with the code and HTTP status the API gives it. */
export class PlaybackError extends Error {
  readonly code: PlaybackErrorCode;
  readonly status: number;

  constructor(code: PlaybackErrorCode, message: string) {
    super(message);
    this.name = "PlaybackError";
    this.code = code;
    this.status = STATUS[code];
  }
}
