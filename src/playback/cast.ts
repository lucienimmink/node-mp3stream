// A Google Cast device (Chromecast, Google TV, Android TV, a Cast speaker)
// as a renderer: a receiver app plays the media URL, over plain HTTP from
// this server (tested on a Google TV Streamer). The app is Google's Default
// Media Receiver, or the one CAST_APP_ID names, such as the JSMusicDB
// receiver; when that one can't start, the Default Media Receiver plays.
import tls from "node:tls";
import type { Duplex } from "node:stream";
import { PlaybackError } from "./errors.ts";
import { deviceCall } from "./spans.ts";
import {
  DEFAULT_MEDIA_RECEIVER,
  encodeMessage,
  MessageReader,
  NAMESPACE,
  type CastMessage,
} from "./castv2.ts";
import type { Capabilities, NextTrack, Renderer, RendererMedia, RendererStatus, RendererVolume, Transport } from "./renderer.ts";

const COMMAND_TIMEOUT_MS = 5000;
/** Starting the receiver app can take a while on a TV that was asleep. */
const LAUNCH_TIMEOUT_MS = 20000;
const HEARTBEAT_MS = 5000;
/** After the chosen app failed to start, how long the Default Media Receiver plays instead. */
const FALLBACK_MS = 15 * 60_000;
const SENDER = "sender-0";
const RECEIVER = "receiver-0";

/**
 * What the Default Media Receiver plays, as tested on a Google TV Streamer:
 * MP3, AAC/M4A, FLAC up to 96 kHz/24-bit, Opus, Vorbis and WAV. ALAC, in
 * an M4A file like AAC, fails to load; APE, WavPack and DSD don't play.
 */
export const CAST_FORMATS = ["audio/mpeg", "audio/mp4", "audio/flac", "audio/ogg", "audio/opus", "audio/wav", "audio/webm"];

/** Opens a socket to the device; tests give a plain one. */
export type Connect = (host: string, port: number) => Duplex;

/** Cast devices have certificates of their own, signed by Google, not by a CA. */
const connectTls: Connect = (host, port) => tls.connect({ host, port, rejectUnauthorized: false });

export interface CastAddress {
  host: string;
  port: number;
}

export interface CastRendererOptions {
  /** The receiver app to launch; the Default Media Receiver by default. */
  appId?: string;
  /** Shows the JSMusicDB receiver's debug overlay: load errors, a level meter. */
  debug?: boolean;
  connect?: Connect;
  timeoutMs?: number;
  launchTimeoutMs?: number;
  heartbeatMs?: number;
}

type Payload = Record<string, unknown>;

/** One connection to a device: requests, their answers, and the heartbeat. */
class CastConnection {
  readonly #address: CastAddress;
  readonly #connect: Connect;
  readonly #timeoutMs: number;
  readonly #heartbeatMs: number;
  #socket: Duplex | undefined;
  #opening: Promise<Duplex> | undefined;
  #heartbeat: NodeJS.Timeout | undefined;
  #requestId = 1;
  readonly #waiting = new Set<{ match: (message: CastMessage) => boolean; resolve: (message: CastMessage) => void; reject: (error: Error) => void }>();
  /** Told of each message that no request waits for. */
  onMessage: ((message: CastMessage) => void) | undefined;

  constructor(address: CastAddress, connect: Connect, timeoutMs: number, heartbeatMs: number) {
    this.#address = address;
    this.#connect = connect;
    this.#timeoutMs = timeoutMs;
    this.#heartbeatMs = heartbeatMs;
  }

  #open(): Promise<Duplex> {
    if (this.#socket && !this.#socket.destroyed) return Promise.resolve(this.#socket);
    this.#opening ??= new Promise<Duplex>((resolve, reject) => {
      const socket = this.#connect(this.#address.host, this.#address.port);
      const reader = new MessageReader();
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new PlaybackError("TARGET_UNAVAILABLE", "Playback target is currently unavailable."));
      }, this.#timeoutMs);
      const ready = () => {
        clearTimeout(timer);
        this.#socket = socket;
        this.#write(RECEIVER, NAMESPACE.connection, { type: "CONNECT" });
        this.#heartbeat = setInterval(() => this.#write(RECEIVER, NAMESPACE.heartbeat, { type: "PING" }), this.#heartbeatMs);
        this.#heartbeat.unref();
        resolve(socket);
      };
      socket.once(socket instanceof tls.TLSSocket ? "secureConnect" : "connect", ready);
      socket.on("data", (chunk: Buffer) => {
        let messages: CastMessage[];
        try {
          messages = reader.push(chunk);
        } catch {
          socket.destroy();
          return;
        }
        for (const message of messages) this.#receive(message);
      });
      socket.on("error", () => {
        clearTimeout(timer);
        reject(new PlaybackError("TARGET_UNAVAILABLE", "Playback target is currently unavailable."));
      });
      socket.on("close", () => this.#closed(socket));
    }).finally(() => (this.#opening = undefined));
    return this.#opening;
  }

  #closed(socket: Duplex): void {
    if (this.#socket !== socket) return;
    this.#socket = undefined;
    if (this.#heartbeat) clearInterval(this.#heartbeat);
    this.#heartbeat = undefined;
    for (const waiter of this.#waiting) waiter.reject(new PlaybackError("TARGET_UNAVAILABLE", "The Cast device closed the connection."));
    this.#waiting.clear();
    this.onMessage?.({ source: RECEIVER, destination: SENDER, namespace: NAMESPACE.connection, data: { type: "CLOSE" } });
  }

  #receive(message: CastMessage): void {
    if (message.namespace === NAMESPACE.heartbeat && message.data?.type === "PING") {
      this.#write(message.source, NAMESPACE.heartbeat, { type: "PONG" });
      return;
    }
    for (const waiter of this.#waiting) {
      if (waiter.match(message)) {
        this.#waiting.delete(waiter);
        waiter.resolve(message);
        return;
      }
    }
    this.onMessage?.(message);
  }

  #write(destination: string, namespace: string, payload: Payload): void {
    this.#socket?.write(encodeMessage(SENDER, destination, namespace, payload));
  }

  async send(destination: string, namespace: string, payload: Payload): Promise<void> {
    await this.#open();
    this.#write(destination, namespace, payload);
  }

  /** Sends a request, and resolves with its answer: the same requestId, or `match`. */
  async request(destination: string, namespace: string, payload: Payload, options: { match?: (message: CastMessage) => boolean; timeoutMs?: number } = {}): Promise<CastMessage> {
    return deviceCall("cast", String(payload.type), this.#address.host, () => this.#request(destination, namespace, payload, options));
  }

  async #request(destination: string, namespace: string, payload: Payload, { match, timeoutMs = this.#timeoutMs }: { match?: (message: CastMessage) => boolean; timeoutMs?: number }): Promise<CastMessage> {
    await this.#open();
    const requestId = this.#requestId++;
    return new Promise<CastMessage>((resolve, reject) => {
      const waiter = {
        match: (message: CastMessage) => message.data?.requestId === requestId || !!match?.(message),
        resolve: (message: CastMessage) => {
          clearTimeout(timer);
          resolve(message);
        },
        reject: (error: Error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      const timer = setTimeout(() => {
        this.#waiting.delete(waiter);
        reject(new PlaybackError("COMMAND_TIMEOUT", "Playback target did not respond."));
      }, timeoutMs);
      this.#waiting.add(waiter);
      this.#write(destination, namespace, { ...payload, requestId });
    });
  }

  close(): void {
    this.#socket?.destroy();
  }
}

/** The app with that ID, when the receiver's status has it running. */
function running(status: Payload, appId: string): CastApp | undefined {
  const apps = Array.isArray(status.applications) ? status.applications : [];
  const app = apps.find((candidate): candidate is Payload => isRecord(candidate) && candidate.appId === appId);
  return app && typeof app.transportId === "string" && typeof app.sessionId === "string" ? { appId, transportId: app.transportId, sessionId: app.sessionId } : undefined;
}

interface CastApp {
  appId: string;
  transportId: string;
  sessionId: string;
}

interface MediaEntry {
  mediaSessionId?: number;
  playerState?: string;
  idleReason?: string;
  currentTime?: number;
  media?: { duration?: number };
}

/** Cast's player state as a transport state. */
function transportOf(entry: MediaEntry): Transport {
  switch (entry.playerState) {
    case "PLAYING": return "playing";
    case "PAUSED": return "paused";
    case "BUFFERING":
    case "LOADING": return "transitioning";
    case "IDLE": return entry.idleReason === "ERROR" ? "error" : "stopped";
    default: return "unknown";
  }
}

const isRecord = (value: unknown): value is Payload => typeof value === "object" && value !== null;

export class CastRenderer implements Renderer {
  /** Volume and mute until the device says its volume is fixed. */
  readonly capabilities: Capabilities = { play: true, pause: true, stop: true, seek: true, volume: true, mute: true };
  readonly internetArt = true;
  readonly #options: Required<CastRendererOptions>;
  #address: CastAddress;
  #connection: CastConnection;
  #app: CastApp | undefined;
  #mediaSessionId: number | undefined;
  #durationMs: number | undefined;
  /** When the chosen app last failed to start. */
  #failedAt: number | undefined;

  constructor(address: CastAddress, options: CastRendererOptions = {}) {
    this.#address = address;
    this.#options = {
      appId: options.appId ?? DEFAULT_MEDIA_RECEIVER,
      debug: options.debug ?? false,
      connect: options.connect ?? connectTls,
      timeoutMs: options.timeoutMs ?? COMMAND_TIMEOUT_MS,
      launchTimeoutMs: options.launchTimeoutMs ?? LAUNCH_TIMEOUT_MS,
      heartbeatMs: options.heartbeatMs ?? HEARTBEAT_MS,
    };
    this.#connection = this.#newConnection();
  }

  #newConnection(): CastConnection {
    const connection = new CastConnection(this.#address, this.#options.connect, this.#options.timeoutMs, this.#options.heartbeatMs);
    connection.onMessage = (message) => {
      // the receiver app closed, or the device: it launches again on the next load
      if (message.namespace === NAMESPACE.connection && message.data?.type === "CLOSE") {
        if (message.source === RECEIVER || message.source === this.#app?.transportId) this.#forget();
      }
    };
    return connection;
  }

  #forget(): void {
    this.#app = undefined;
    this.#mediaSessionId = undefined;
  }

  /** The device found again, maybe at another address. */
  update(address: CastAddress): void {
    if (address.host === this.#address.host && address.port === this.#address.port) return;
    this.#address = address;
    this.#connection.close();
    this.#forget();
    this.#connection = this.#newConnection();
  }

  /** Asks the device whether its volume can be set: a TV streamer's is fixed. */
  async probe(): Promise<void> {
    try {
      const status = await this.#receiverStatus();
      const volume = isRecord(status.volume) ? status.volume : undefined;
      const settable = volume?.controlType !== "fixed";
      this.capabilities.volume = settable;
      this.capabilities.mute = settable;
    } catch {
      // asked again when it is found next
    }
  }

  async formats(): Promise<string[]> {
    return CAST_FORMATS;
  }

  async #receiverStatus(): Promise<Payload> {
    const reply = await this.#connection.request(RECEIVER, NAMESPACE.receiver, { type: "GET_STATUS" });
    return isRecord(reply.data?.status) ? reply.data.status : {};
  }

  /** The receiver app, started when it does not run. */
  async #ensureApp(): Promise<CastApp> {
    const chosen = this.#options.appId;
    const fallingBack = chosen !== DEFAULT_MEDIA_RECEIVER && this.#failedAt !== undefined && Date.now() - this.#failedAt < FALLBACK_MS;
    const preferred = fallingBack ? DEFAULT_MEDIA_RECEIVER : chosen;
    const status = await this.#receiverStatus();
    let app = running(status, preferred);
    if (!app && preferred !== DEFAULT_MEDIA_RECEIVER) {
      try {
        app = await this.#launch(chosen);
        this.#failedAt = undefined;
      } catch {
        // not registered for this device, or not published: the music plays all the same
        this.#failedAt = Date.now();
      }
    }
    app ??= running(status, DEFAULT_MEDIA_RECEIVER) ?? await this.#launch(DEFAULT_MEDIA_RECEIVER);
    if (app.transportId !== this.#app?.transportId) {
      this.#mediaSessionId = undefined;
      await this.#connection.send(app.transportId, NAMESPACE.connection, { type: "CONNECT" });
      if (this.#options.debug && app.appId !== DEFAULT_MEDIA_RECEIVER) await this.#connection.send(app.transportId, NAMESPACE.jsmusicdb, { type: "debug" });
    }
    this.#app = app;
    return app;
  }

  async #launch(appId: string): Promise<CastApp> {
    const launched = await this.#connection.request(RECEIVER, NAMESPACE.receiver, { type: "LAUNCH", appId }, {
      timeoutMs: this.#options.launchTimeoutMs,
      match: (message) => message.data?.type === "RECEIVER_STATUS" && isRecord(message.data.status) && !!running(message.data.status, appId),
    });
    if (launched.data?.type === "LAUNCH_ERROR") throw new PlaybackError("CAST_ERROR", `The Cast device could not start its media player (${String(launched.data.reason ?? "LAUNCH_ERROR")})`);
    const app = isRecord(launched.data?.status) ? running(launched.data.status, appId) : undefined;
    if (!app) throw new PlaybackError("CAST_ERROR", "The Cast device did not start its media player");
    return app;
  }

  /** Whether the JSMusicDB receiver (or another of our own) plays, not Google's. */
  get #ours(): boolean {
    return this.#app !== undefined && this.#app.appId !== DEFAULT_MEDIA_RECEIVER;
  }

  async setNext(next: NextTrack | undefined): Promise<void> {
    const app = this.#app;
    if (!app || !this.#ours) return;
    await this.#connection.send(app.transportId, NAMESPACE.jsmusicdb, { type: "next", ...(next && { next }) });
  }

  async load(media: RendererMedia): Promise<void> {
    const app = await this.#ensureApp();
    this.#mediaSessionId = undefined;
    this.#durationMs = media.durationMs;
    const reply = await this.#connection.request(app.transportId, NAMESPACE.media, {
      type: "LOAD",
      // without it, each LOAD cancels the one before
      sessionId: app.sessionId,
      autoplay: false,
      currentTime: 0,
      media: {
        contentId: media.url,
        contentUrl: media.url,
        streamType: "BUFFERED",
        contentType: media.mimeType,
        metadata: {
          metadataType: 3, // music
          title: media.title,
          ...(media.artist !== undefined && { artist: media.artist }),
          ...(media.album !== undefined && { albumName: media.album }),
          // the receiver shows the first one large, behind the track's names
          ...(media.artUrl !== undefined && { images: [{ url: media.artUrl }] }),
        },
        ...(media.durationMs !== undefined && { duration: media.durationMs / 1000 }),
        // for the JSMusicDB receiver's screen; the Default Media Receiver ignores it
        ...((media.segment !== undefined || media.next !== undefined) && {
          customData: {
            ...(media.segment !== undefined && { segment: media.segment }),
            ...(media.next !== undefined && { next: media.next }),
          },
        }),
      },
    }, { timeoutMs: this.#options.launchTimeoutMs });
    const entry = this.#entries(reply)[0];
    if (reply.data?.type !== "MEDIA_STATUS" || entry?.mediaSessionId === undefined) {
      const reason = reply.data?.detailedErrorCode ?? reply.data?.reason ?? reply.data?.type ?? "no answer";
      throw new PlaybackError("CAST_ERROR", `The Cast device could not load the media (${String(reason)})`);
    }
    this.#mediaSessionId = entry.mediaSessionId;
  }

  #entries(reply: CastMessage): MediaEntry[] {
    const status = reply.data?.status;
    return Array.isArray(status) ? status.filter(isRecord) as MediaEntry[] : [];
  }

  async #media(type: string, extra: Payload = {}): Promise<void> {
    const app = this.#app;
    const mediaSessionId = this.#mediaSessionId;
    if (!app || mediaSessionId === undefined) throw new PlaybackError("CAST_ERROR", "Nothing is loaded on the Cast device");
    const reply = await this.#connection.request(app.transportId, NAMESPACE.media, { type, mediaSessionId, ...extra });
    const answer = reply.data?.type;
    if (answer === "INVALID_REQUEST" || answer === "INVALID_PLAYER_STATE" || answer === "LOAD_FAILED") {
      throw new PlaybackError("CAST_ERROR", `The Cast device refused ${type} (${String(reply.data?.reason ?? answer)})`);
    }
  }

  play(): Promise<void> {
    return this.#media("PLAY");
  }

  pause(): Promise<void> {
    return this.#media("PAUSE");
  }

  async stop(): Promise<void> {
    if (!this.#app || this.#mediaSessionId === undefined) return;
    await this.#media("STOP");
    this.#mediaSessionId = undefined;
  }

  seek(positionMs: number): Promise<void> {
    return this.#media("SEEK", { currentTime: positionMs / 1000 });
  }

  async setVolume(volume: number): Promise<void> {
    if (!this.capabilities.volume) throw new PlaybackError("UNSUPPORTED_OPERATION", "The Cast device's volume is fixed");
    await this.#connection.request(RECEIVER, NAMESPACE.receiver, { type: "SET_VOLUME", volume: { level: Math.min(1, Math.max(0, volume)) } });
  }

  async setMute(muted: boolean): Promise<void> {
    if (!this.capabilities.mute) throw new PlaybackError("UNSUPPORTED_OPERATION", "The Cast device's volume is fixed");
    await this.#connection.request(RECEIVER, NAMESPACE.receiver, { type: "SET_VOLUME", volume: { muted } });
  }

  async status(): Promise<RendererStatus> {
    const app = this.#app;
    if (!app) return { transport: "idle" };
    const reply = await this.#connection.request(app.transportId, NAMESPACE.media, { type: "GET_STATUS" });
    const entries = this.#entries(reply);
    const entry = entries.find((candidate) => candidate.mediaSessionId === this.#mediaSessionId) ?? entries[0];
    // after the end the receiver forgets the media
    if (!entry) return { transport: this.#mediaSessionId === undefined ? "idle" : "stopped", ...(this.#durationMs !== undefined && { durationMs: this.#durationMs }) };
    if (typeof entry.media?.duration === "number" && Number.isFinite(entry.media.duration)) this.#durationMs = Math.round(entry.media.duration * 1000);
    return {
      transport: transportOf(entry),
      ...(typeof entry.currentTime === "number" && { positionMs: Math.round(entry.currentTime * 1000) }),
      ...(this.#durationMs !== undefined && { durationMs: this.#durationMs }),
    };
  }

  async volume(): Promise<RendererVolume> {
    const status = await this.#receiverStatus();
    const volume = isRecord(status.volume) ? status.volume : {};
    return {
      ...(typeof volume.level === "number" && { volume: volume.level }),
      ...(typeof volume.muted === "boolean" && { muted: volume.muted }),
    };
  }

  /** Lets go of the device: for tests, and a device that is gone. */
  dispose(): void {
    this.#connection.close();
    this.#forget();
  }
}
