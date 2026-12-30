// What one target plays: the current track and the ones after it, what the
// device reports once a second, and the log of what it played.
import type { components } from "../generated/openapi/schema.d.ts";
import { PlaybackError } from "./errors.ts";
import { playsType, type HandoverPlaylist, type NextTrack, type Renderer, type RendererStatus, type Sound, type Transport } from "./renderer.ts";

/** The upcoming track, as a device's screen shows it. */
function nextTrack(item: QueueItem | undefined): NextTrack | undefined {
  if (!item) return undefined;
  return { title: item.metadata.title, ...(item.metadata.artist !== undefined && { artist: item.metadata.artist }) };
}

type Schemas = components["schemas"];
export type QueueItem = Schemas["PlaybackQueueItem"];
// autoplay and positionMs have defaults: a request may leave them out
export type LoadRequest = Omit<Schemas["LoadMediaRequest"], "autoplay" | "positionMs"> &
  Partial<Pick<Schemas["LoadMediaRequest"], "autoplay" | "positionMs">>;
export type LoadResponse = Schemas["LoadMediaResponse"];
export type PlaybackState = Schemas["PlaybackState"];
export type LogEntry = Schemas["PlaybackLogEntry"];

const LOG_KEPT_MS = 24 * 60 * 60 * 1000;
/** A device that stops this close to the end has finished the track; further off, someone stopped it. */
const END_MARGIN_MS = 4000;
const FAILURES_BEFORE_ERROR = 3;
/** A position this far from where it was to be is a seek, or a stall: it is kept again. */
const DRIFT_MS = 2000;

export interface SessionOptions {
  targetId: string;
  renderer: () => Renderer;
  formats: () => string[] | undefined;
  publish: (event: string, data: object) => void;
  /** A renderer media resource for a library path. */
  createMedia: (path: string) => Promise<{ id: string; token: string }>;
  revokeMedia: (token: string) => void;
  mediaUrl: (token: string) => string;
  mimeTypeOf: (path: string) => string;
  /** The URL of the album's art for the device; undefined when there is none. */
  artUrl?: (metadata: QueueItem["metadata"]) => Promise<string | undefined>;
  /** The same art at the server's https address on the internet, if it has one. */
  publicArtUrl?: (metadata: QueueItem["metadata"]) => Promise<string | undefined>;
  pollMs?: number;
  now?: () => number;
  /** Keeps what plays for after a restart; undefined when there is nothing to keep. */
  save?: (snapshot: SessionSnapshot | undefined) => void;
}

/** What a session needs to go on after the server restarted. */
export interface SessionSnapshot {
  savedAt: number;
  state: PlaybackState;
  current?: Pick<Current, "item" | "mediaId" | "seenPlaying" | "startedAt" | "playedMs" | "durationMs">;
  next: QueueItem[];
  sound?: Sound;
  log: LogEntry[];
}

interface Current {
  item: QueueItem;
  mediaId: string;
  token: string;
  /** The segment in the file, in ms. */
  startMs: number;
  endMs?: number;
  /** Seen playing since it was loaded: only then can it end. */
  seenPlaying: boolean;
  startedAt?: number;
  playedMs: number;
  lastTick?: number;
  /** A seek the device refused before it played, done once it does. */
  pendingSeekMs?: number;
  lastPositionMs?: number;
  durationMs?: number;
}

const mediaNotFound = () => new PlaybackError("MEDIA_NOT_FOUND", "Media resource not found");

export class PlaybackSession {
  readonly #options: SessionOptions;
  readonly #pollMs: number;
  readonly #now: () => number;
  #current: Current | undefined;
  #next: QueueItem[] = [];
  /** How the current track sounds, and the ones the server loads after it. */
  #sound: Sound | undefined;
  #log: LogEntry[] = [];
  #state: PlaybackState;
  #timer: NodeJS.Timeout | undefined;
  #ticking = false;
  #failures = 0;
  /** Where it was when it was last kept, and when that was. */
  #kept: { positionMs: number; at: number } | undefined;

  constructor(options: SessionOptions) {
    this.#options = options;
    this.#pollMs = options.pollMs ?? 1000;
    this.#now = options.now ?? Date.now;
    this.#state = { targetId: options.targetId, transport: "idle", updatedAt: new Date(this.#now()).toISOString() };
  }

  get #renderer(): Renderer {
    return this.#options.renderer();
  }

  state(): PlaybackState {
    return { ...this.#state };
  }

  /** The plays since then, oldest first; the whole log without a time. */
  log(since?: Date): LogEntry[] {
    this.#pruneLog();
    const after = since?.getTime() ?? -Infinity;
    return this.#log.filter((entry) => Date.parse(entry.startedAt) > after);
  }

  /** Keeps what plays: it changed. */
  #keep(): void {
    if (!this.#options.save) return;
    const current = this.#current;
    const savedAt = this.#now();
    this.#kept = { positionMs: this.#state.positionMs ?? 0, at: savedAt };
    if (!current && !this.#log.length) return this.#options.save(undefined);
    this.#options.save({
      savedAt,
      state: { ...this.#state },
      ...(current && {
        current: {
          item: current.item,
          mediaId: current.mediaId,
          seenPlaying: current.seenPlaying,
          ...(current.startedAt !== undefined && { startedAt: current.startedAt }),
          playedMs: current.playedMs,
          ...(current.durationMs !== undefined && { durationMs: current.durationMs }),
        },
      }),
      next: this.#next,
      ...(this.#sound !== undefined && { sound: this.#sound }),
      log: this.#log,
    });
  }

  /**
   * Goes on after a restart of the server: the renderer played on meanwhile.
   * The media keeps its id, by which the window that controls it knows it.
   * False when nothing played, or its file is gone.
   */
  async restore(snapshot: SessionSnapshot): Promise<boolean> {
    this.#log = [...snapshot.log];
    const { current } = snapshot;
    if (!current) return false;
    const { startMs = 0, endMs } = current.item.source.segment ?? {};
    let media: { id: string; token: string };
    try {
      media = await this.#options.createMedia(current.item.source.path);
    } catch {
      return false;
    }
    const played = snapshot.state.transport === "playing" ? this.#now() - snapshot.savedAt : 0;
    const left = Math.max(0, (current.durationMs ?? Infinity) - (snapshot.state.positionMs ?? 0));
    this.#current = {
      ...current,
      token: media.token,
      startMs,
      ...(endMs !== undefined && { endMs }),
      playedMs: current.playedMs + Math.min(played, left),
    };
    this.#next = [...snapshot.next];
    this.#sound = snapshot.sound;
    this.#setState({ ...snapshot.state, positionMs: (snapshot.state.positionMs ?? 0) + Math.min(played, left) }, true);
    this.#startPolling();
    return true;
  }

  async load(request: LoadRequest): Promise<LoadResponse> {
    const next = request.next ?? [];
    this.#checkFormats([request, ...next]);
    await this.#start({ source: request.source, metadata: request.metadata }, request.positionMs ?? 0, request.autoplay ?? true, next, request.sound, request.playlist);
    this.#next = [...next];
    this.#keep();
    return { targetId: this.#options.targetId, mediaId: this.#current?.mediaId ?? "", state: this.#state.transport };
  }

  setNext(next: QueueItem[], playlist?: HandoverPlaylist): void {
    this.#checkFormats(next);
    this.#next = [...next];
    if (!this.#current) return;
    this.#keep();
    // the screen is a nicety: a device that misses it plays on all the same
    this.#renderer.setNext?.(nextTrack(next[0])).catch(() => {});
    // one that moves on by itself does so from the newest list; else the server loads it
    this.#renderer.setUpcoming?.(next.map((item) => item.metadata.id), playlist).catch(() => {});
  }

  /** Changes how the music sounds, now and for the tracks the server loads after it. */
  async setSound(sound: Sound): Promise<void> {
    const renderer = this.#renderer;
    if (!renderer.capabilities.sound || !renderer.setSound) {
      throw new PlaybackError("UNSUPPORTED_OPERATION", "The selected renderer keeps its own sound.");
    }
    if (!this.#current) return;
    this.#sound = sound;
    this.#keep();
    await renderer.setSound(sound);
  }

  async play(): Promise<void> {
    await this.#renderer.play();
    this.#startPolling();
  }

  async pause(): Promise<void> {
    await this.#renderer.pause();
  }

  /** Stops the device and forgets the current and upcoming tracks. */
  async stop(): Promise<void> {
    await this.#renderer.stop();
    this.#finishCurrent();
    this.#current = undefined;
    this.#next = [];
    this.#setState({ transport: "stopped" });
    this.#stopPolling();
  }

  /** To a position in the track: in a segment, from its start. */
  async seek(positionMs: number): Promise<void> {
    if (!this.#renderer.capabilities.seek) throw new PlaybackError("UNSUPPORTED_OPERATION", "The selected renderer does not support seeking.");
    const current = this.#current;
    if (current?.durationMs !== undefined && positionMs > current.durationMs) {
      throw new PlaybackError("INVALID_POSITION", "The position is past the end of the track.");
    }
    await this.#renderer.seek((current?.startMs ?? 0) + positionMs);
  }

  async setVolume(change: { volume?: number; muted?: boolean }): Promise<void> {
    const { capabilities } = this.#renderer;
    if (change.volume !== undefined && !capabilities.volume) throw new PlaybackError("UNSUPPORTED_OPERATION", "The selected renderer has a fixed volume.");
    if (change.muted !== undefined && !capabilities.mute) throw new PlaybackError("UNSUPPORTED_OPERATION", "The selected renderer can't be muted.");
    if (change.volume !== undefined) await this.#renderer.setVolume(change.volume);
    if (change.muted !== undefined) await this.#renderer.setMute(change.muted);
    const volume = await this.#renderer.volume().catch(() => change);
    const reported = { ...(volume.volume !== undefined && { volume: volume.volume }), ...(volume.muted !== undefined && { muted: volume.muted }) };
    Object.assign(this.#state, reported);
    this.#options.publish("playback.volume", reported);
  }

  /** Reads the device once, as the poll does; for a state asked while nothing plays. */
  async refresh(): Promise<PlaybackState> {
    if (!this.#timer) await this.#tick();
    return this.state();
  }

  /**
   * The device took the music over, as a JSMusicDB window does with its ×:
   * the session ends without stopping it, and says why.
   */
  end(reason?: "TAKEN_OVER"): void {
    this.#stopPolling();
    this.#finishCurrent();
    this.#current = undefined;
    this.#next = [];
    this.#setState({ transport: "stopped" }, false);
    this.#options.publish("playback.state", { transport: "stopped", ...(reason && { reason }) });
  }

  /** The server stops: what is kept stays, for when it is back. */
  dispose(): void {
    this.#stopPolling();
    this.#finishCurrent();
    this.#current = undefined;
    this.#next = [];
  }

  #checkFormats(items: QueueItem[]): void {
    const formats = this.#options.formats();
    for (const item of items) {
      const type = item.metadata.mimeType ?? this.#options.mimeTypeOf(item.source.path);
      if (!playsType(formats, type)) {
        throw new PlaybackError("UNSUPPORTED_MEDIA", `The selected renderer does not support ${type}.`);
      }
    }
  }

  /**
   * The art for the device: a Cast device fetches from the internet, so it
   * gets the server's cached art at its public address, else the client's;
   * a DLNA device gets the cached art over the local network, and the
   * client's when the cache has none. The art is a nicety: without it the
   * track plays all the same.
   */
  async #artFor(metadata: QueueItem["metadata"], renderer: Renderer): Promise<string | undefined> {
    if (renderer.internetArt) {
      const own = await this.#options.publicArtUrl?.(metadata).catch(() => undefined);
      const art = own ?? metadata.artUrl;
      if (art) return art;
    }
    const cached = await this.#options.artUrl?.(metadata).catch(() => undefined);
    return cached ?? metadata.artUrl;
  }

  async #start(item: QueueItem, positionMs: number, autoplay: boolean, upcoming: QueueItem[], sound: Sound | undefined, playlist?: HandoverPlaylist): Promise<void> {
    let media: { id: string; token: string };
    try {
      media = await this.#options.createMedia(item.source.path);
    } catch {
      throw mediaNotFound();
    }
    this.#finishCurrent();
    const startMs = item.source.segment?.startMs ?? 0;
    const endMs = item.source.segment?.endMs;
    const durationMs = endMs !== undefined ? endMs - startMs : item.metadata.durationMs;
    const current: Current = { item, mediaId: media.id, token: media.token, startMs, seenPlaying: false, playedMs: 0 };
    if (endMs !== undefined) current.endMs = endMs;
    if (durationMs !== undefined) current.durationMs = durationMs;
    this.#current = current;
    this.#sound = sound;
    const renderer = this.#renderer;
    const artUrl = await this.#artFor(item.metadata, renderer);
    const rendererMedia = {
      url: this.#options.mediaUrl(media.token),
      mimeType: item.metadata.mimeType ?? this.#options.mimeTypeOf(item.source.path),
      title: item.metadata.title,
      ...(item.metadata.artist !== undefined && { artist: item.metadata.artist }),
      ...(item.metadata.album !== undefined && { album: item.metadata.album }),
      ...(item.metadata.durationMs !== undefined && { durationMs: item.metadata.durationMs }),
      ...(artUrl !== undefined && { artUrl }),
      ...(item.source.segment !== undefined && { segment: { startMs, endMs } }),
      ...(upcoming[0] !== undefined && { next: nextTrack(upcoming[0]) }),
      trackId: item.metadata.id,
      nextTrackIds: upcoming.map((next) => next.metadata.id),
      ...(playlist !== undefined && { playlist }),
      // not the argument: it may have changed while the art was looked up
      ...(this.#sound !== undefined && { sound: this.#sound }),
    };
    const offset = startMs + positionMs;
    if (renderer.start) {
      await renderer.start(rendererMedia, offset, autoplay);
    } else {
      await renderer.load(rendererMedia);
      if (autoplay) {
        await renderer.play();
        if (offset > 0) {
          // many devices refuse a seek until they play: then it waits for that
          await renderer.seek(offset).catch(() => (current.pendingSeekMs = offset));
        }
      } else if (offset > 0) {
        current.pendingSeekMs = offset;
      }
    }
    this.#setState({
      transport: autoplay ? "transitioning" : "stopped",
      mediaId: media.id,
      trackId: item.metadata.id,
      positionMs,
      ...(durationMs !== undefined && { durationMs }),
    });
    this.#startPolling();
  }

  /** Puts the current track in the log, when it played, and ends its token. */
  #finishCurrent(): void {
    const current = this.#current;
    if (!current) return;
    this.#options.revokeMedia(current.token);
    if (!current.seenPlaying || current.startedAt === undefined) return;
    this.#log.push({
      trackId: current.item.metadata.id,
      startedAt: new Date(current.startedAt).toISOString(),
      playedMs: Math.round(current.playedMs),
      ...(current.durationMs !== undefined && { durationMs: current.durationMs }),
    });
    this.#pruneLog();
  }

  #pruneLog(): void {
    const oldest = this.#now() - LOG_KEPT_MS;
    this.#log = this.#log.filter((entry) => Date.parse(entry.startedAt) >= oldest);
  }

  #startPolling(): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => void this.#tick(), this.#pollMs);
    this.#timer.unref();
  }

  #stopPolling(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
  }

  async #tick(): Promise<void> {
    if (this.#ticking) return;
    this.#ticking = true;
    try {
      const status = await this.#renderer.status();
      this.#failures = 0;
      if (status.trackId !== undefined && (await this.#followed(status.trackId))) return;
      await this.#observe(status);
    } catch (error) {
      this.#failures++;
      if (this.#failures === FAILURES_BEFORE_ERROR) {
        const code = error instanceof PlaybackError ? error.code : "INTERNAL_ERROR";
        const message = error instanceof Error ? error.message : String(error);
        this.#options.publish("playback.error", { error: { code, message, targetId: this.#options.targetId } });
        this.#setState({ transport: "error" });
        this.#stopPolling();
      }
    } finally {
      this.#ticking = false;
    }
  }

  async #observe({ transport, positionMs: filePositionMs, durationMs: fileDurationMs, bufferedMs: fileBufferedMs }: RendererStatus): Promise<void> {
    const current = this.#current;
    if (!current) {
      this.#setState({ transport });
      if (transport !== "playing" && transport !== "transitioning") this.#stopPolling();
      return;
    }
    const now = this.#now();
    const positionMs = filePositionMs === undefined ? undefined : Math.max(0, filePositionMs - current.startMs);
    const bufferedMs = fileBufferedMs === undefined ? undefined : Math.max(0, fileBufferedMs - current.startMs);
    if (current.durationMs === undefined && fileDurationMs !== undefined) current.durationMs = Math.max(0, fileDurationMs - current.startMs);

    if (transport === "playing") {
      if (!current.seenPlaying) {
        current.seenPlaying = true;
        current.startedAt = now;
      }
      if (current.lastTick !== undefined) current.playedMs += Math.min(now - current.lastTick, this.#pollMs * 3);
      current.lastTick = now;
      if (current.pendingSeekMs !== undefined) {
        const seekTo = current.pendingSeekMs;
        delete current.pendingSeekMs;
        await this.#renderer.seek(seekTo).catch(() => undefined);
      }
    } else {
      delete current.lastTick;
    }
    if (positionMs !== undefined && transport === "playing") current.lastPositionMs = positionMs;

    // a cue track: the file plays on, so the server stops it at the end of the segment
    if (current.seenPlaying && current.endMs !== undefined && filePositionMs !== undefined && filePositionMs >= current.endMs) {
      await this.#renderer.stop().catch(() => undefined);
      await this.#ended();
      return;
    }
    // a device that stops near the end has finished; further off, someone stopped it there
    if (current.seenPlaying && this.#state.transport === "playing" && (transport === "stopped" || transport === "idle")) {
      const last = current.lastPositionMs ?? 0;
      if (current.durationMs === undefined || current.durationMs - last <= END_MARGIN_MS + this.#pollMs) {
        await this.#ended();
        return;
      }
    }

    const transportChanged = transport !== this.#state.transport;
    // while it plays, the positions tell
    const loadedOn = transport !== "playing" && bufferedMs !== undefined && bufferedMs !== this.#state.bufferedMs;
    this.#setState(
      {
        transport,
        ...(positionMs !== undefined && { positionMs }),
        ...(current.durationMs !== undefined && { durationMs: current.durationMs }),
        ...(bufferedMs !== undefined && { bufferedMs }),
      },
      transportChanged || loadedOn
    );
    if (transport === "playing" && positionMs !== undefined) {
      this.#options.publish("playback.position", {
        mediaId: current.mediaId,
        positionMs,
        ...(current.durationMs !== undefined && { durationMs: current.durationMs }),
        ...(bufferedMs !== undefined && { bufferedMs }),
      });
    }
  }

  /**
   * The renderer moved on to the next track by itself, without a gap, as a
   * JSMusicDB window does: the session follows, without loading it again.
   * True when it did; a track it doesn't know is no reason to.
   */
  async #followed(trackId: string): Promise<boolean> {
    const current = this.#current;
    if (!current || trackId === current.item.metadata.id) return false;
    // further on than the next one, when the server was away for more than a track
    const index = this.#next.findIndex((item) => item.metadata.id === trackId);
    const next = this.#next[index];
    if (!next) return false;
    let media: { id: string; token: string };
    try {
      media = await this.#options.createMedia(next.source.path);
    } catch {
      return false;
    }
    this.#finishCurrent();
    this.#options.publish("playback.ended", { mediaId: current.mediaId, trackId: current.item.metadata.id });
    this.#next.splice(0, index + 1);
    const startMs = next.source.segment?.startMs ?? 0;
    const endMs = next.source.segment?.endMs;
    const durationMs = endMs !== undefined ? endMs - startMs : next.metadata.durationMs;
    const following: Current = { item: next, mediaId: media.id, token: media.token, startMs, seenPlaying: false, playedMs: 0 };
    if (endMs !== undefined) following.endMs = endMs;
    if (durationMs !== undefined) following.durationMs = durationMs;
    this.#current = following;
    this.#renderer.followed?.({ trackId, ...(next.source.segment !== undefined && { segment: { startMs, endMs } }) });
    this.#setState({
      transport: "transitioning",
      mediaId: media.id,
      trackId,
      positionMs: 0,
      ...(durationMs !== undefined && { durationMs }),
    });
    return true;
  }

  /** The current track ended: log it, say so, and play the next one. */
  async #ended(): Promise<void> {
    const current = this.#current;
    if (!current) return;
    this.#finishCurrent();
    this.#current = undefined;
    this.#options.publish("playback.ended", { mediaId: current.mediaId, trackId: current.item.metadata.id });
    const next = this.#next.shift();
    if (!next) {
      this.#setState({ transport: "stopped" });
      this.#stopPolling();
      return;
    }
    try {
      await this.#start(next, 0, true, this.#next, this.#sound);
    } catch (error) {
      const code = error instanceof PlaybackError ? error.code : "INTERNAL_ERROR";
      const message = error instanceof Error ? error.message : String(error);
      this.#options.publish("playback.error", { error: { code, message, targetId: this.#options.targetId } });
      this.#setState({ transport: "error" });
      this.#stopPolling();
    }
  }

  /** Updates the state; says so with `playback.state` when asked, or when the track or transport changed. */
  #setState(change: Partial<Omit<PlaybackState, "targetId">>, announce?: boolean): void {
    const before = this.#state;
    const current = this.#current;
    const state: PlaybackState = {
      ...before,
      ...change,
      updatedAt: new Date(this.#now()).toISOString(),
    };
    if (!current && change.mediaId === undefined) {
      delete state.mediaId;
      delete state.trackId;
      delete state.positionMs;
      delete state.durationMs;
    }
    // of the track before
    if (state.mediaId !== before.mediaId && change.bufferedMs === undefined) delete state.bufferedMs;
    this.#state = state;
    const isOther = before.transport !== state.transport || before.mediaId !== state.mediaId;
    const kept = this.#kept;
    const expected = kept && kept.positionMs + (state.transport === "playing" ? this.#now() - kept.at : 0);
    if (isOther || (current && Math.abs((state.positionMs ?? 0) - (expected ?? 0)) > DRIFT_MS)) this.#keep();
    const changed = announce ?? isOther;
    if (!changed) return;
    this.#options.publish("playback.state", {
      transport: state.transport,
      ...(state.mediaId !== undefined && { mediaId: state.mediaId }),
      ...(state.trackId !== undefined && { trackId: state.trackId }),
      ...(state.positionMs !== undefined && { positionMs: state.positionMs }),
      ...(state.durationMs !== undefined && { durationMs: state.durationMs }),
      ...(state.bufferedMs !== undefined && { bufferedMs: state.bufferedMs }),
    });
  }
}
