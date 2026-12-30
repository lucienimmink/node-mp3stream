// Another JSMusicDB window as a renderer: its commands go to that window over
// its event stream, and the window answers and reports its state over HTTP.
import type { components } from "../generated/openapi/schema.d.ts";
import { PlaybackError } from "./errors.ts";
import type { Capabilities, HandoverPlaylist, Renderer, RendererMedia, RendererStatus, RendererVolume, Sound } from "./renderer.ts";

type Schemas = components["schemas"];
export type OutputMode = Schemas["PlaybackOutputMode"];
export type ClientReport = Schemas["PlaybackClientReport"];
export type ClientCommand = Schemas["PlaybackCommandEventData"];
export type RemoteCommand = Schemas["PlaybackRemoteCommand"];
export type RemoteEvent = Schemas["PlaybackRemoteEventData"];

/** How long a window has to answer a command. */
const ANSWER_MS = 5000;
/** Starts the request ids of a follower's commands: their answers say nothing about the target. */
const REMOTE_PREFIX = "f";

export interface ClientRendererOptions {
  /** Sends a command to the window; false when it has no event stream open. */
  send: (command: ClientCommand) => boolean;
  /** Sends it a command of a window that follows it; false as for send. */
  sendRemote?: (event: RemoteEvent) => boolean;
  capabilities: Capabilities;
  formats?: string[] | undefined;
  answerMs?: number;
  now?: () => number;
}

interface Pending {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class ClientRenderer implements Renderer {
  /** What the window said it takes: it may say otherwise when it registers again. */
  capabilities: Capabilities;
  readonly #options: ClientRendererOptions;
  readonly #now: () => number;
  readonly #pending = new Map<string, Pending>();
  #nextRequest = 0;
  #formats: string[] | undefined;
  /** The window's last report, and when it came. */
  #state: ClientReport["state"] = { transport: "idle" };
  #reportedAt = 0;
  #reported = false;
  /** Where the track starts in the file: the window counts in the track. */
  #startMs = 0;
  /** The name of the window that sent the last command, for the pill. */
  controller: string | undefined;
  /** That window's target, so the window doesn't offer to play back on it. */
  controllerTargetId: string | undefined;

  constructor(options: ClientRendererOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.capabilities = options.capabilities;
    this.#formats = options.formats;
  }

  /** Whether the window said what it does since it registered. */
  get hasReported(): boolean {
    return this.#reported;
  }

  /** After a restart of the server: what the window did then, until it reports. */
  resume(state: ClientReport["state"], at: number, startMs: number): void {
    if (this.#reported) return;
    this.#state = { ...state };
    this.#reportedAt = at;
    this.#startMs = startMs;
  }

  setFormats(formats: string[] | undefined): void {
    this.#formats = formats;
  }

  async formats(): Promise<string[] | undefined> {
    return this.#formats;
  }

  async load(media: RendererMedia): Promise<void> {
    await this.start(media, media.segment?.startMs ?? 0, false);
  }

  async start(media: RendererMedia, positionMs: number, autoplay: boolean): Promise<void> {
    if (media.trackId === undefined) throw new PlaybackError("UNSUPPORTED_MEDIA", "A JSMusicDB window plays tracks of the collection only.");
    this.#startMs = media.segment?.startMs ?? 0;
    await this.#command({
      type: "load",
      mediaPath: media.url,
      trackId: media.trackId,
      ...(media.segment !== undefined && {
        segment: { startMs: media.segment.startMs, ...(media.segment.endMs !== undefined && { endMs: media.segment.endMs }) },
      }),
      ...(media.nextTrackIds !== undefined && media.nextTrackIds.length > 0 && { next: media.nextTrackIds.slice(0, 3) }),
      ...(media.playlist !== undefined && { playlist: media.playlist }),
      // an older window wouldn't know it
      ...(media.sound !== undefined && this.capabilities.sound && { sound: media.sound }),
      positionMs: Math.max(0, positionMs - this.#startMs),
      autoplay,
    });
  }

  play(): Promise<void> {
    return this.#command({ type: "play" });
  }

  pause(): Promise<void> {
    return this.#command({ type: "pause" });
  }

  stop(): Promise<void> {
    return this.#command({ type: "stop" });
  }

  seek(positionMs: number): Promise<void> {
    return this.#command({ type: "seek", positionMs: Math.max(0, positionMs - this.#startMs) });
  }

  /** The window moves on by itself, from the newest list. */
  setUpcoming(nextTrackIds: string[], playlist: HandoverPlaylist | undefined): Promise<void> {
    return this.#command({
      type: "next",
      next: nextTrackIds.slice(0, 3),
      ...(playlist !== undefined && { playlist }),
    });
  }

  setSound(sound: Sound): Promise<void> {
    return this.#command({ type: "sound", sound });
  }

  /** To have its audio device to itself, or to share it. */
  setOutput(mode: OutputMode): Promise<void> {
    return this.#command({ type: "output", mode });
  }

  /** Its report is of the new track already: only where that track starts in its file changed. */
  followed(media: Pick<RendererMedia, "trackId" | "segment">): void {
    this.#startMs = media.segment?.startMs ?? 0;
  }

  async setVolume(): Promise<void> {
    throw new PlaybackError("UNSUPPORTED_OPERATION", "A JSMusicDB window keeps its own volume.");
  }

  async setMute(): Promise<void> {
    throw new PlaybackError("UNSUPPORTED_OPERATION", "A JSMusicDB window keeps its own volume.");
  }

  /** The last report, with the position moved on by the time since while it plays. */
  async status(): Promise<RendererStatus> {
    const { transport, positionMs, durationMs, bufferedMs } = this.#state;
    const since = transport === "playing" ? this.#now() - this.#reportedAt : 0;
    const moved = positionMs === undefined ? undefined : Math.min(positionMs + since, durationMs ?? Infinity);
    return {
      transport,
      ...(this.#state.trackId !== undefined && { trackId: this.#state.trackId }),
      ...(moved !== undefined && { positionMs: this.#startMs + moved }),
      ...(durationMs !== undefined && { durationMs: this.#startMs + durationMs }),
      ...(bufferedMs !== undefined && { bufferedMs: this.#startMs + bufferedMs }),
    };
  }

  async volume(): Promise<RendererVolume> {
    return {};
  }

  /** A report from the window: its state, and the answer to a command when it has a requestId. */
  report(report: ClientReport): void {
    if (!report.requestId?.startsWith(REMOTE_PREFIX)) {
      this.#state = { ...report.state };
      this.#reportedAt = this.#now();
      this.#reported = true;
    }
    if (report.requestId === undefined) return;
    const pending = this.#pending.get(report.requestId);
    if (!pending) return;
    this.#pending.delete(report.requestId);
    clearTimeout(pending.timer);
    if (report.error) pending.reject(new PlaybackError(report.error.code, report.error.message));
    else pending.resolve();
  }

  /** The window is gone: commands that wait fail. */
  dispose(): void {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new PlaybackError("TARGET_UNAVAILABLE", "The JSMusicDB window is gone."));
    }
    this.#pending.clear();
  }

  /** A button of the window, pressed on one that follows it: the music stays the window's own. */
  remote(command: RemoteCommand, from: string | undefined): Promise<void> {
    return this.#request(REMOTE_PREFIX, (requestId) =>
      this.#options.sendRemote?.({ requestId, ...(from !== undefined && { from }), command }) ?? false);
  }

  #command(command: Omit<ClientCommand, "requestId" | "from">): Promise<void> {
    return this.#request("r", (requestId) => this.#options.send({
      ...command,
      requestId,
      ...(this.controller !== undefined && { from: this.controller }),
      ...(this.controllerTargetId !== undefined && { fromTargetId: this.controllerTargetId }),
    }));
  }

  /** Sends a command, and waits for the report that answers it. */
  #request(prefix: string, send: (requestId: string) => boolean): Promise<void> {
    const requestId = `${prefix}${++this.#nextRequest}`;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(requestId);
        reject(new PlaybackError("COMMAND_TIMEOUT", "The JSMusicDB window did not answer."));
      }, this.#options.answerMs ?? ANSWER_MS);
      timer.unref();
      this.#pending.set(requestId, { resolve, reject, timer });
      if (send(requestId)) return;
      clearTimeout(timer);
      this.#pending.delete(requestId);
      reject(new PlaybackError("TARGET_UNAVAILABLE", "The JSMusicDB window is not connected."));
    });
  }
}
