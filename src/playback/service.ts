// The playback targets: the devices on the network, found by discovery every
// few minutes, and the JSMusicDB windows that let themselves be played on.
// Each has its session. A device is the house's; a window is its account's.
import type { components } from "../generated/openapi/schema.d.ts";
import createLogger from "../platform/logger.ts";
import { artworkFolder, findCachedArtwork } from "../library/artwork.ts";
import { createMediaResource, mimeTypeOf, publicBaseUrl, rendererBaseUrl, revokeMediaToken } from "../library/media.ts";
import { hasClientStream, publishSse, sendToClient } from "../platform/events.ts";
import { CastRenderer } from "./cast.ts";
import { ClientRenderer, type OutputMode, type ClientReport, type RemoteCommand } from "./client.ts";
import { DlnaRenderer } from "./dlna.ts";
import { PlaybackError } from "./errors.ts";
import type { Renderer } from "./renderer.ts";
import { savedSessionsFile, type SavedSessions } from "./savedSessions.ts";
import { PlaybackSession, type SessionSnapshot } from "./session.ts";
import { searchCast } from "./mdns.ts";
import { fetchDeviceDescription, listenSsdp, searchSsdp, type SsdpAnnouncement } from "./ssdp.ts";

export type PlaybackTarget = components["schemas"]["PlaybackTarget"];
export type ClientRegistration = components["schemas"]["PlaybackClientRegistration"];
export type NowPlaying = components["schemas"]["PlaybackNowPlaying"];
type Queue = components["schemas"]["PlaybackQueue"];

const logger = createLogger("playback");
const DISCOVERY_INTERVAL_MS = 5 * 60 * 1000;
/** Missed rounds before a target is unavailable, and before it is removed. */
const MISSED_UNAVAILABLE = 3;
const MISSED_REMOVED = 6;
/** How long a window stays a target after its last event stream closed: a reload, a short gap. */
const CLIENT_GRACE_MS = 30_000;
/** A window renews its registration every 20 seconds or so: one not heard from in this long is gone. */
const CLIENT_EXPIRY_MS = 90_000;
const CLIENT_SWEEP_MS = 15_000;
/** A window that plays reports every 5 seconds: after a restart of the server it has this long to say so. */
const CLIENT_RESUME_MS = 30_000;

/** A device a discovery round found. */
export interface Discovered {
  id: string;
  type: PlaybackTarget["type"];
  name: string;
  manufacturer?: string;
  model?: string;
  renderer: Renderer;
}

interface Entry {
  target: PlaybackTarget;
  renderer: Renderer;
  session: PlaybackSession;
  missed: number;
  /** A JSMusicDB window: its renderer, and the account it belongs to. */
  client?: {
    renderer: ClientRenderer;
    clientId: string;
    account: string | undefined;
    removal?: NodeJS.Timeout;
    /** Until when it may say that it still plays what it did before the server restarted. */
    resuming?: NodeJS.Timeout;
    /** When the window last registered or reported: its heartbeat. */
    seenAt: number;
    /** What it plays of its own, without the queue, and when it said so; undefined until it does. */
    nowPlaying?: { state: NowPlaying; at: number };
    /** The queue it last sent, by its revision. */
    queue?: { revision: string; queue: Queue };
  };
}

/** How the service reaches JSMusicDB windows: their event streams. */
export interface ClientStreams {
  has: (clientId: string, account: string | undefined) => boolean;
  send: (clientId: string, account: string | undefined, event: string, data: object, targetId: string) => boolean;
}

export interface PlaybackServiceOptions {
  /** Finds the devices on the network; each round of discovery calls it. */
  discover: () => Promise<Discovered[]>;
  /**
   * Watches for devices that announce themselves, from start: calls back
   * when one comes or goes, for a round of discovery now. Returns a function
   * to stop.
   */
  watch?: (changed: () => void) => () => void;
  /** To every signed-in client, or with an account to that account's only. */
  publish?: (event: string, data: object, targetId?: string, account?: string) => void;
  clients?: ClientStreams;
  clientGraceMs?: number;
  /** How long a window may go without a registration or report. */
  clientExpiryMs?: number;
  clientSweepMs?: number;
  clientResumeMs?: number;
  /** What the windows played, kept over a restart of the server. */
  saved?: SavedSessions;
  now?: () => number;
  /** How long a window has to answer a command. */
  clientAnswerMs?: number;
  pollMs?: number;
}

export class PlaybackService {
  readonly #options: PlaybackServiceOptions;
  readonly #entries = new Map<string, Entry>();
  #discovering: Promise<void> | undefined;
  #timer: NodeJS.Timeout | undefined;
  #unwatch: (() => void) | undefined;
  /** A round asked for while one runs: it runs after, to see the newest. */
  #again = false;
  /** Removes the windows that stopped renewing their registration. */
  #sweep: NodeJS.Timeout | undefined;

  constructor(options: PlaybackServiceOptions) {
    this.#options = options;
  }

  #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  #publish(event: string, data: object, targetId?: string, account?: string): void {
    this.#options.publish?.(event, data, targetId, account);
  }

  /** About a target: a window's events go to its account only. */
  #publishFor(entry: Entry, event: string, data: object): void {
    if (entry.client) this.#publish(event, data, entry.target.id, entry.client.account ?? "");
    else this.#publish(event, data, entry.target.id);
  }

  /** The targets this account sees: every device, and its own windows. */
  list(account?: string): PlaybackTarget[] {
    return [...this.#entries.values()]
      .filter((entry) => this.#sees(entry, account))
      .map((entry) => {
        const nowPlaying = this.#nowPlaying(entry);
        return { ...structuredClone(entry.target), ...(nowPlaying && { nowPlaying }) };
      });
  }

  /** What a window plays of its own, its position moved on by the time since; undefined when nothing. */
  #nowPlaying(entry: Entry): NowPlaying | undefined {
    const known = entry.client?.nowPlaying;
    if (!known || known.state.transport === "idle") return undefined;
    const { state, at } = known;
    if (state.transport !== "playing" || state.positionMs === undefined) return { ...state };
    return { ...state, positionMs: Math.min(state.positionMs + this.#now() - at, state.durationMs ?? Infinity) };
  }

  #sees(entry: Entry, account: string | undefined): boolean {
    return !entry.client || entry.client.account === account;
  }

  /** A target this account sees; another account's window is not found, as if it weren't there. */
  #find(targetId: string, account: string | undefined): Entry {
    const entry = this.#entries.get(targetId);
    if (!entry || !this.#sees(entry, account)) throw new PlaybackError("TARGET_NOT_FOUND", "Playback target was not found.");
    return entry;
  }

  /**
   * The session of a target that can be controlled now. `clientName` is the
   * name of the window that controls it, for a window that is controlled.
   */
  session(targetId: string, account?: string, clientName?: string, clientId?: string): PlaybackSession {
    const entry = this.#find(targetId, account);
    if (!entry.target.available) throw new PlaybackError("TARGET_UNAVAILABLE", "Playback target is currently unavailable.");
    if (entry.client) {
      entry.client.renderer.controller = clientName;
      entry.client.renderer.controllerTargetId = clientId === undefined ? undefined : clientTargetId(clientId);
    }
    return entry.session;
  }

  /** The session of a known target, also an unavailable one: for its state and its log. */
  knownSession(targetId: string, account?: string): PlaybackSession {
    return this.#find(targetId, account).session;
  }

  /** A window lets itself be played on, or changed its name: it must have its event stream open. */
  async registerClient(account: string | undefined, clientId: string, registration: ClientRegistration): Promise<void> {
    if (!this.#options.clients?.has(clientId, account)) {
      throw new PlaybackError("TARGET_UNAVAILABLE", "Open the event stream with this client id first.");
    }
    const id = clientTargetId(clientId);
    const existing = this.#entries.get(id);
    if (existing && existing.client?.account !== account) {
      throw new PlaybackError("TARGET_UNAVAILABLE", "This client id is in use.");
    }
    const target: PlaybackTarget = {
      id,
      type: "jsmusicdb",
      name: registration.name,
      kind: registration.kind,
      available: true,
      capabilities: { play: true, pause: true, stop: true, seek: true, volume: false, mute: false, ...(registration.append && { append: true }), ...(registration.sound && { sound: true }) },
      ...(registration.output && { output: { ...registration.output } }),
      ...(registration.formats !== undefined && { formats: [...registration.formats] }),
    };
    if (existing?.client) {
      existing.client.seenAt = this.#now();
      existing.client.renderer.setFormats(target.formats);
      existing.client.renderer.capabilities = target.capabilities;
      const changed = JSON.stringify(existing.target) !== JSON.stringify(target);
      existing.target = target;
      if (changed) this.#publishFor(existing, "playback.target-updated", { target: structuredClone(target) });
      return;
    }
    const { clients, saved } = this.#options;
    const before = saved?.get(id);
    const renderer = new ClientRenderer({
      send: (command) => clients.send(clientId, account, "playback.command", command, id),
      sendRemote: (event) => clients.send(clientId, account, "playback.remote", event, id),
      capabilities: target.capabilities,
      formats: target.formats,
      ...(this.#options.clientAnswerMs !== undefined && { answerMs: this.#options.clientAnswerMs }),
    });
    const entry: Entry = {
      target,
      renderer,
      missed: 0,
      session: undefined as unknown as PlaybackSession,
      client: { renderer, clientId, account, seenAt: this.#now() },
    };
    entry.session = new PlaybackSession({
      targetId: id,
      renderer: () => entry.renderer,
      formats: () => entry.target.formats,
      publish: (event, data) => this.#publishFor(entry, event, data),
      createMedia: (path) => createMediaResource(path, "renderer"),
      revokeMedia: revokeMediaToken,
      // the window puts its own server address before it
      mediaUrl: (token) => `/api/media/${token}`,
      mimeTypeOf,
      ...(saved && {
        save: (snapshot) => {
          if (snapshot) saved.set(id, { ...(account !== undefined && { account }), snapshot });
          else saved.delete(id);
        },
      }),
      ...(this.#options.pollMs !== undefined && { pollMs: this.#options.pollMs }),
    });
    this.#entries.set(id, entry);
    this.#startSweep();
    logger.info(`A JSMusicDB window lets itself be played on: ${registration.name} (${id})`);
    // first, so that whoever hears of the window can ask what it plays
    if (before && before.account === account) await this.#resume(entry, before.snapshot);
    if (this.#entries.get(id) !== entry) return;
    this.#publishFor(entry, "playback.target-added", { target: structuredClone(entry.target) });
  }

  /** The server restarted while the window played: its session goes on. */
  async #resume(entry: Entry, snapshot: SessionSnapshot): Promise<void> {
    const { client, session } = entry;
    if (!client) return;
    const { transport, positionMs, durationMs } = snapshot.state;
    const { current } = snapshot;
    client.renderer.resume({
      transport,
      ...(current && { trackId: current.item.metadata.id }),
      ...(positionMs !== undefined && { positionMs }),
      ...(durationMs !== undefined && { durationMs }),
    }, snapshot.savedAt, current?.item.source.segment?.startMs ?? 0);
    if (!(await session.restore(snapshot)) || transport === "paused") return;
    // one that restarted too plays nothing, and doesn't say so
    client.resuming = setTimeout(() => {
      if (!client.renderer.hasReported) session.end();
    }, this.#options.clientResumeMs ?? CLIENT_RESUME_MS);
    client.resuming.unref();
  }

  /** A window no longer lets itself be played on. One that isn't there is no error. */
  unregisterClient(account: string | undefined, clientId: string): void {
    const entry = this.#entries.get(clientTargetId(clientId));
    if (!entry?.client || entry.client.account !== account) return;
    this.#removeClient(entry);
  }

  /** A window's answer to a command, or its state; TAKEN_OVER ends the session. */
  reportClient(account: string | undefined, clientId: string, report: ClientReport): void {
    const entry = this.#entries.get(clientTargetId(clientId));
    if (!entry?.client || entry.client.account !== account) {
      throw new PlaybackError("TARGET_NOT_FOUND", "Playback target was not found.");
    }
    entry.client.seenAt = this.#now();
    entry.client.renderer.report(report);
    if (report.error?.code === "TAKEN_OVER" && report.requestId === undefined) entry.session.end("TAKEN_OVER");
  }

  /** What a window plays of its own, for the account's windows to follow. */
  publishNowPlaying(account: string | undefined, clientId: string, { queue, ...state }: NowPlaying): void {
    const entry = this.#entries.get(clientTargetId(clientId));
    if (!entry?.client || entry.client.account !== account) {
      throw new PlaybackError("TARGET_NOT_FOUND", "Playback target was not found.");
    }
    const { client } = entry;
    client.seenAt = this.#now();
    if (state.revision !== undefined) {
      if (queue) client.queue = { revision: state.revision, queue };
      else if (client.queue?.revision !== state.revision) throw new PlaybackError("QUEUE_CHANGED", "Send the queue of this revision.");
    }
    client.nowPlaying = { state, at: this.#now() };
    this.#publishFor(entry, "playback.now-playing", state);
  }

  /** What a window plays of its own, with its queue: for one that follows it. */
  nowPlaying(targetId: string, account?: string): NowPlaying {
    const entry = this.#find(targetId, account);
    const state = this.#nowPlaying(entry);
    if (!state) throw new PlaybackError("TARGET_NOT_FOUND", "The target plays nothing that can be followed.");
    const known = entry.client?.queue;
    // a dropped file alone has no queue
    return { ...state, queue: known && known.revision === state.revision ? known.queue : { trackIds: [] } };
  }

  /** A button of a window, pressed on one that follows it. */
  async remote(targetId: string, account: string | undefined, command: RemoteCommand, from?: string): Promise<void> {
    const { client, target } = this.#find(targetId, account);
    if (!client) throw new PlaybackError("UNSUPPORTED_OPERATION", "Only a JSMusicDB window can be followed.");
    if (!client.nowPlaying) throw new PlaybackError("TARGET_UNAVAILABLE", "This JSMusicDB window can't be followed.");
    // an older JSMusicDB wouldn't know the command
    if (command.type === "append" && !target.capabilities.append) {
      throw new PlaybackError("UNSUPPORTED_OPERATION", "This JSMusicDB window can't add to what it plays.");
    }
    await client.renderer.remote(command, from);
  }

  /** Has a target use its audio device alone, or share it: also when it plays nothing. */
  async setOutput(targetId: string, account: string | undefined, mode: OutputMode, from?: string): Promise<void> {
    const { client, target } = this.#find(targetId, account);
    if (!client || !target.output?.canSwitch) {
      throw new PlaybackError("UNSUPPORTED_OPERATION", "The target can't use its audio device in another way.");
    }
    client.renderer.controller = from;
    await client.renderer.setOutput(mode);
  }

  /** A window's event stream opened: it stays. */
  clientStreamOpened(account: string | undefined, clientId: string): void {
    const client = this.#entries.get(clientTargetId(clientId))?.client;
    if (!client || client.account !== account || !client.removal) return;
    clearTimeout(client.removal);
    delete client.removal;
  }

  /** A window's event stream closed: it goes when it has none open again in time. */
  clientStreamClosed(account: string | undefined, clientId: string): void {
    const entry = this.#entries.get(clientTargetId(clientId));
    const client = entry?.client;
    if (!entry || !client || client.account !== account || client.removal) return;
    if (this.#options.clients?.has(clientId, account)) return;
    client.removal = setTimeout(() => {
      delete client.removal;
      if (this.#options.clients?.has(clientId, account)) return;
      if (this.#entries.get(entry.target.id) === entry) this.#removeClient(entry);
    }, this.#options.clientGraceMs ?? CLIENT_GRACE_MS);
    client.removal.unref();
  }

  /** Every so often while there are windows: those not heard from in a while go. */
  #startSweep(): void {
    if (this.#sweep) return;
    this.#sweep = setInterval(() => this.sweepClients(), this.#options.clientSweepMs ?? CLIENT_SWEEP_MS);
    this.#sweep.unref();
  }

  /** Removes the windows that went without renewing their registration, also with a stream that looks open. */
  sweepClients(): void {
    const oldest = this.#now() - (this.#options.clientExpiryMs ?? CLIENT_EXPIRY_MS);
    for (const entry of [...this.#entries.values()]) {
      if (entry.client && entry.client.seenAt < oldest) this.#removeClient(entry);
    }
    if (![...this.#entries.values()].some((entry) => entry.client)) this.#stopSweep();
  }

  #stopSweep(): void {
    if (this.#sweep) clearInterval(this.#sweep);
    this.#sweep = undefined;
  }

  #removeClient(entry: Entry): void {
    clearTimeout(entry.client?.removal);
    clearTimeout(entry.client?.resuming);
    entry.session.dispose();
    this.#options.saved?.delete(entry.target.id);
    entry.client?.renderer.dispose();
    this.#entries.delete(entry.target.id);
    logger.info(`A JSMusicDB window is no longer played on: ${entry.target.name} (${entry.target.id})`);
    this.#publishFor(entry, "playback.target-removed", { targetId: entry.target.id });
  }

  /** Discovers now and every 5 minutes. */
  start(intervalMs = DISCOVERY_INTERVAL_MS): void {
    if (this.#timer) return;
    void this.discover();
    this.#timer = setInterval(() => void this.discover(), intervalMs);
    this.#timer.unref();
    this.#unwatch = this.#options.watch?.(() => this.#rediscover());
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    this.#unwatch?.();
    this.#unwatch = undefined;
    this.#stopSweep();
    for (const entry of this.#entries.values()) {
      clearTimeout(entry.client?.removal);
      clearTimeout(entry.client?.resuming);
      entry.session.dispose();
      entry.client?.renderer.dispose();
    }
  }

  /** A device came or went: a round now, or right after the one that runs. */
  #rediscover(): void {
    if (this.#discovering) this.#again = true;
    else void this.discover();
  }

  /** One round of discovery; a round asked for while one runs joins it. */
  discover(): Promise<void> {
    this.#discovering ??= this.#discoverRound().finally(() => {
      this.#discovering = undefined;
      if (!this.#again) return;
      this.#again = false;
      void this.discover();
    });
    return this.#discovering;
  }

  async #discoverRound(): Promise<void> {
    let found: Discovered[];
    try {
      found = await this.#options.discover();
    } catch (error) {
      logger.warn(`Discovery of playback targets failed: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    const seen = new Set<string>();
    for (const device of found) {
      seen.add(device.id);
      await this.#upsert(device);
    }
    for (const [id, entry] of this.#entries) {
      // a window isn't discovered: it registers
      if (seen.has(id) || entry.client) continue;
      entry.missed++;
      if (entry.missed >= MISSED_REMOVED) {
        entry.session.dispose();
        this.#entries.delete(id);
        this.#publish("playback.target-removed", { targetId: id }, id);
      } else if (entry.missed >= MISSED_UNAVAILABLE && entry.target.available) {
        entry.target.available = false;
        this.#publish("playback.target-updated", { target: structuredClone(entry.target) }, id);
      }
    }
  }

  async #upsert(device: Discovered): Promise<void> {
    const existing = this.#entries.get(device.id);
    if (existing?.client) return;
    const formats = await device.renderer.formats().catch(() => undefined);
    const target: PlaybackTarget = {
      id: device.id,
      type: device.type,
      name: device.name,
      available: true,
      capabilities: { ...device.renderer.capabilities },
      ...(device.manufacturer !== undefined && { manufacturer: device.manufacturer }),
      ...(device.model !== undefined && { model: device.model }),
      ...(formats !== undefined && { formats }),
    };
    if (existing) {
      // its address may have changed: the session uses the renderer found last
      existing.renderer = device.renderer;
      existing.missed = 0;
      const changed = JSON.stringify(existing.target) !== JSON.stringify(target);
      existing.target = target;
      if (changed) this.#publish("playback.target-updated", { target: structuredClone(target) }, device.id);
      return;
    }
    const entry: Entry = {
      target,
      renderer: device.renderer,
      missed: 0,
      session: undefined as unknown as PlaybackSession,
    };
    entry.session = new PlaybackSession({
      targetId: device.id,
      renderer: () => entry.renderer,
      formats: () => entry.target.formats,
      publish: (event, data) => this.#publish(event, data, device.id),
      createMedia: (path) => createMediaResource(path, "renderer"),
      revokeMedia: revokeMediaToken,
      mediaUrl: (token) => `${rendererBaseUrl()}/api/media/${token}`,
      mimeTypeOf,
      artUrl: (metadata) => albumArtUrl(metadata),
      publicArtUrl: (metadata) => {
        const base = publicBaseUrl();
        return base ? albumArtUrl(metadata, undefined, base) : Promise.resolve(undefined);
      },
      ...(this.#options.pollMs !== undefined && { pollMs: this.#options.pollMs }),
    });
    this.#entries.set(device.id, entry);
    logger.info(`Found playback target ${device.name} (${device.id})`);
    this.#publish("playback.target-added", { target: structuredClone(target) }, device.id);
  }
}

export const clientTargetId = (clientId: string): string => `jsmusicdb:${clientId}`;

/**
 * The album's art in the artwork cache, at the address devices use (or at
 * base): the cache is served without signing in. By its MusicBrainz ID,
 * else its key.
 */
export async function albumArtUrl(
  metadata: { albumMbid?: string; albumKey?: string },
  cacheDirectory?: string,
  base = rendererBaseUrl(),
): Promise<string | undefined> {
  for (const id of [metadata.albumMbid, metadata.albumKey]) {
    if (!id) continue;
    const name = await findCachedArtwork(id, undefined, cacheDirectory);
    if (name) {
      const folder = await artworkFolder(name, cacheDirectory);
      return `${base}${folder}/${encodeURIComponent(name)}`;
    }
  }
  return undefined;
}

/** How long an announcement counts without a max-age: UPnP's least is 30 minutes. */
const DEFAULT_MAX_AGE_S = 1800;

/** The renderers that announced themselves, by device id, until their max-age runs out. */
const announced = new Map<string, { location: string; expiresAt: number }>();

/**
 * Keeps or forgets a device by its announcement. True when that changes
 * which devices there are: a new one, one at a new address, or one that left.
 */
export function rememberAnnouncement(announcement: SsdpAnnouncement, now = Date.now()): boolean {
  const known = announced.get(announcement.udn);
  if (!announcement.alive) return announced.delete(announcement.udn);
  // a device announces each of its types: only its renderer counts
  if (!/:device:MediaRenderer:/i.test(announcement.nt) || !announcement.location) return false;
  announced.set(announcement.udn, {
    location: announcement.location,
    expiresAt: now + (announcement.maxAgeS ?? DEFAULT_MAX_AGE_S) * 1000,
  });
  return known?.location !== announcement.location;
}

/** The addresses of the announced renderers that still count. */
export function announcedLocations(now = Date.now()): string[] {
  for (const [udn, device] of announced) if (device.expiresAt <= now) announced.delete(udn);
  return [...announced.values()].map((device) => device.location);
}

/** For tests: forgets every announcement. */
export function forgetAnnouncements(): void {
  announced.clear();
}

/** Listens for renderers that announce themselves; `changed` when one comes or goes. */
export function watchDlna(changed: () => void): () => void {
  let warned = false;
  return listenSsdp(
    (announcement) => {
      if (rememberAnnouncement(announcement)) changed();
    },
    (error) => {
      if (warned) return;
      warned = true;
      logger.warn(`Listening for DLNA announcements failed, searching only: ${error.message}`);
    },
  );
}

/** The DLNA renderers on the network: those that answer a search, and those that announced themselves. */
export async function discoverDlna(): Promise<Discovered[]> {
  const responses = await searchSsdp();
  const locations = new Set([...responses.map((response) => response.location), ...announcedLocations()]);
  const devices = await Promise.allSettled([...locations].map((location) => fetchDeviceDescription(location)));
  const found = new Map<string, Discovered>();
  for (const result of devices) {
    if (result.status !== "fulfilled" || !result.value) continue;
    const device = result.value;
    const id = `dlna:${device.udn}`;
    if (found.has(id)) continue;
    found.set(id, {
      id,
      type: "dlna",
      name: device.name,
      ...(device.manufacturer !== undefined && { manufacturer: device.manufacturer }),
      ...(device.model !== undefined && { model: device.model }),
      renderer: new DlnaRenderer(device),
    });
  }
  return [...found.values()];
}

/**
 * The Cast devices' renderers, by device id: a renderer keeps its connection
 * to the device, so a round of discovery finds it again rather than anew.
 */
const castRenderers = new Map<string, CastRenderer>();

/** The Cast devices on the network, by mDNS. */
export async function discoverCast(): Promise<Discovered[]> {
  const devices = await searchCast();
  return Promise.all(devices.map(async (device) => {
    let renderer = castRenderers.get(device.id);
    if (renderer) renderer.update(device);
    else {
      renderer = new CastRenderer(device, castOptions());
      castRenderers.set(device.id, renderer);
      // whether its volume is fixed, before it is listed
      await renderer.probe();
    }
    return {
      id: `cast:${device.id}`,
      type: "cast" as const,
      name: device.name,
      ...(device.model !== undefined && { model: device.model }),
      renderer,
    };
  }));
}

/** The devices of every kind; one kind that fails leaves the others. */
export async function discoverAll(): Promise<Discovered[]> {
  const kinds = await Promise.allSettled([discoverDlna(), discoverCast()]);
  return kinds.flatMap((kind) => {
    if (kind.status === "fulfilled") return kind.value;
    logger.warn(`Discovery failed: ${kind.reason instanceof Error ? kind.reason.message : String(kind.reason)}`);
    return [];
  });
}

let service: PlaybackService | undefined;

/** Remote playback is on unless REMOTE_PLAYBACK is false. */
/** CAST_APP_ID: the receiver app Cast devices play in; CAST_DEBUG=true: its debug overlay. */
export function castOptions(): { appId?: string; debug?: boolean } {
  const appId = process.env.CAST_APP_ID?.trim();
  return { ...(appId && { appId }), ...(process.env.CAST_DEBUG === "true" && { debug: true }) };
}

export const remotePlaybackEnabled = (): boolean => process.env.REMOTE_PLAYBACK !== "false";

export function getPlaybackService(): PlaybackService {
  service ??= new PlaybackService({
    saved: savedSessionsFile(),
    discover: discoverAll,
    watch: watchDlna,
    publish: (event, data, targetId, account) => void publishSse(event, data, account, targetId),
    clients: {
      has: hasClientStream,
      send: (clientId, account, event, data, targetId) => sendToClient(clientId, account, event, data, targetId),
    },
  });
  return service;
}

/** For tests: a service with fake devices in place of the network. */
export function setPlaybackService(replacement: PlaybackService | undefined): void {
  service?.stop();
  service = replacement;
}
