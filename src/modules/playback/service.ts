// The playback targets on the network: found by discovery every few minutes,
// each with its session. A target is a device in the house, not an account's.
import type { components } from "../../generated/openapi/schema.d.ts";
import createLogger from "../logger.ts";
import { findCachedArtwork } from "../artwork.ts";
import { createMediaResource, mimeTypeOf, rendererBaseUrl, revokeMediaToken } from "../mediaTokens.ts";
import { publishSse } from "../sseClients.ts";
import { CastRenderer } from "./cast.ts";
import { DlnaRenderer } from "./dlna.ts";
import { PlaybackError } from "./errors.ts";
import type { Renderer } from "./renderer.ts";
import { PlaybackSession } from "./session.ts";
import { searchCast } from "./mdns.ts";
import { fetchDeviceDescription, listenSsdp, searchSsdp, type SsdpAnnouncement } from "./ssdp.ts";

export type PlaybackTarget = components["schemas"]["PlaybackTarget"];

const logger = createLogger("playback");
const DISCOVERY_INTERVAL_MS = 5 * 60 * 1000;
/** Missed rounds before a target is unavailable, and before it is removed. */
const MISSED_UNAVAILABLE = 3;
const MISSED_REMOVED = 6;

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
  publish?: (event: string, data: object, targetId?: string) => void;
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

  constructor(options: PlaybackServiceOptions) {
    this.#options = options;
  }

  #publish(event: string, data: object, targetId?: string): void {
    this.#options.publish?.(event, data, targetId);
  }

  list(): PlaybackTarget[] {
    return [...this.#entries.values()].map((entry) => structuredClone(entry.target));
  }

  /** The session of a target that can be controlled now. */
  session(targetId: string): PlaybackSession {
    const entry = this.#entries.get(targetId);
    if (!entry) throw new PlaybackError("TARGET_NOT_FOUND", "Playback target was not found.");
    if (!entry.target.available) throw new PlaybackError("TARGET_UNAVAILABLE", "Playback target is currently unavailable.");
    return entry.session;
  }

  /** The session of a known target, also an unavailable one: for its state and its log. */
  knownSession(targetId: string): PlaybackSession {
    const entry = this.#entries.get(targetId);
    if (!entry) throw new PlaybackError("TARGET_NOT_FOUND", "Playback target was not found.");
    return entry.session;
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
    for (const entry of this.#entries.values()) entry.session.dispose();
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
      if (seen.has(id)) continue;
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
      ...(this.#options.pollMs !== undefined && { pollMs: this.#options.pollMs }),
    });
    this.#entries.set(device.id, entry);
    logger.info(`Found playback target ${device.name} (${device.id})`);
    this.#publish("playback.target-added", { target: structuredClone(target) }, device.id);
  }
}

/**
 * The album's art in the artwork cache, at the address devices use: the
 * cache is served without signing in. By its MusicBrainz ID, else its key.
 */
export async function albumArtUrl(
  metadata: { albumMbid?: string; albumKey?: string },
  cacheDirectory?: string,
): Promise<string | undefined> {
  for (const id of [metadata.albumMbid, metadata.albumKey]) {
    if (!id) continue;
    const name = await findCachedArtwork(id, undefined, cacheDirectory);
    if (name) return `${rendererBaseUrl()}/data/cache/${encodeURIComponent(name)}`;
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
    discover: discoverAll,
    watch: watchDlna,
    publish: (event, data, targetId) => void publishSse(event, data, undefined, targetId),
  });
  return service;
}

/** For tests: a service with fake devices in place of the network. */
export function setPlaybackService(replacement: PlaybackService | undefined): void {
  service?.stop();
  service = replacement;
}
