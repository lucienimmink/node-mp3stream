// What a session needs of a device, whatever protocol it speaks: DLNA now,
// Cast next to it.
import type { components } from "../generated/openapi/schema.d.ts";

export type HandoverPlaylist = components["schemas"]["PlaybackHandoverPlaylist"];

/** ReplayGain, balance and equalizer, as the app that controls the target has them. */
export type Sound = components["schemas"]["PlaybackSound"];

export type Transport = components["schemas"]["PlaybackTransportState"];
export type Capabilities = components["schemas"]["PlaybackCapabilities"];

export interface RendererMedia {
  url: string;
  mimeType: string;
  title: string;
  artist?: string;
  album?: string;
  durationMs?: number;
  /** The album's art, at an address the device can fetch without signing in. */
  artUrl?: string;
  /** For a track in a cue sheet: where it is in the file, for the device's screen. */
  segment?: { startMs: number; endMs?: number | undefined };
  /** The track after it, for the device's screen. */
  next?: NextTrack | undefined;
  /** The track's `metadata.id`: a JSMusicDB window plays it from its collection. */
  trackId?: string;
  /** The `metadata.id` of the upcoming tracks. */
  nextTrackIds?: string[];
  /** The controller's whole playlist, for a JSMusicDB window. */
  playlist?: HandoverPlaylist;
  /** How it sounds, for a renderer with `capabilities.sound`. */
  sound?: Sound;
}

/** The upcoming track, as a device with a screen shows it. */
export interface NextTrack {
  title: string;
  artist?: string;
}

export interface RendererStatus {
  transport: Transport;
  /** The track it plays, for a renderer that moves on to the next one by itself. */
  trackId?: string;
  /** In the file, not in a segment. */
  positionMs?: number;
  durationMs?: number;
  /** How far it has loaded, in the file; only a DAC player says so. */
  bufferedMs?: number;
}

export interface RendererVolume {
  volume?: number;
  muted?: boolean;
}

export interface Renderer {
  readonly capabilities: Capabilities;
  /**
   * It fetches art from the internet, as a Cast device does: it gets the art
   * the client shows before the art in the server's cache.
   */
  readonly internetArt?: boolean;
  /** The MIME types it plays; undefined when it does not say. */
  formats(): Promise<string[] | undefined>;
  load(media: RendererMedia): Promise<void>;
  /**
   * Loads, goes to the position in the file and plays when asked, in one
   * go: for a renderer that does that better than load, play and seek in turn.
   */
  start?(media: RendererMedia, positionMs: number, autoplay: boolean): Promise<void>;
  play(): Promise<void>;
  pause(): Promise<void>;
  stop(): Promise<void>;
  /** To a position in the file, in ms. */
  seek(positionMs: number): Promise<void>;
  /** 0 to 1. */
  setVolume(volume: number): Promise<void>;
  setMute(muted: boolean): Promise<void>;
  status(): Promise<RendererStatus>;
  volume(): Promise<RendererVolume>;
  /** The upcoming track changed: for a device that shows it. */
  setNext?(next: NextTrack | undefined): Promise<void>;
  /** The upcoming tracks changed: for a renderer that moves on by itself. */
  setUpcoming?(nextTrackIds: string[], playlist: HandoverPlaylist | undefined): Promise<void>;
  /** How it sounds changed: for a renderer with `capabilities.sound`. */
  setSound?(sound: Sound): Promise<void>;
  /** It moved on to this track by itself: positions count from its start now. */
  followed?(media: Pick<RendererMedia, "trackId" | "segment">): void;
}

/** The same type under the names devices use for it. */
export function normalizeMimeType(type: string): string {
  const base = type.split(";")[0]?.trim().toLowerCase() ?? "";
  switch (base) {
    case "audio/x-flac": return "audio/flac";
    case "audio/mp3":
    case "audio/x-mp3":
    case "audio/mpeg3": return "audio/mpeg";
    case "audio/x-wav":
    case "audio/wave":
    case "audio/l16": return "audio/wav";
    case "audio/x-m4a":
    case "audio/m4a":
    case "audio/aac":
    case "audio/x-aac": return "audio/mp4";
    case "audio/x-ogg":
    case "application/ogg": return "audio/ogg";
    default: return base;
  }
}

/** Whether a device with these formats plays this type; yes when it does not say. */
export function playsType(formats: string[] | undefined, mimeType: string): boolean {
  if (!formats || formats.length === 0 || formats.includes("*")) return true;
  const wanted = normalizeMimeType(mimeType);
  // Opus is in an Ogg container: a device that plays one of them is asked to try
  if (wanted === "audio/opus") return formats.some((format) => ["audio/opus", "audio/ogg"].includes(normalizeMimeType(format)));
  return formats.some((format) => normalizeMimeType(format) === wanted);
}
