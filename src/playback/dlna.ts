// A DLNA/UPnP AV MediaRenderer, controlled with SOAP: AVTransport for the
// music, RenderingControl for the volume, ConnectionManager for the formats.
import { PlaybackError } from "./errors.ts";
import { deviceCall } from "./spans.ts";
import type { Capabilities, Renderer, RendererMedia, RendererStatus, RendererVolume, Transport } from "./renderer.ts";
import { normalizeMimeType } from "./renderer.ts";
import type { DlnaDevice, UpnpService } from "./ssdp.ts";
import { escapeXml, xmlText } from "./xml.ts";

const COMMAND_TIMEOUT_MS = 5000;
/** Loading and starting: a TV that wakes up or fetches the file first takes longer to answer. */
const LOAD_TIMEOUT_MS = 20_000;

/** `H+:MM:SS[.mmm]` in ms; undefined for NOT_IMPLEMENTED and the like. */
export function parseUpnpTime(text: string | undefined): number | undefined {
  const match = /^(\d+):(\d{1,2}):(\d{1,2})(?:\.(\d+))?$/.exec(text?.trim() ?? "");
  if (!match) return undefined;
  const [, hours, minutes, seconds, fraction] = match;
  const ms = fraction ? Math.round(Number(`0.${fraction}`) * 1000) : 0;
  return ((Number(hours) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000 + ms;
}

/** Ms as `H:MM:SS.mmm`. */
export function formatUpnpTime(ms: number): string {
  const total = Math.max(0, Math.round(ms));
  const hours = Math.floor(total / 3_600_000);
  const minutes = Math.floor(total / 60_000) % 60;
  const seconds = Math.floor(total / 1000) % 60;
  const millis = total % 1000;
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  return `${hours}:${pad(minutes)}:${pad(seconds)}.${pad(millis, 3)}`;
}

const TRANSPORT: Record<string, Transport> = {
  PLAYING: "playing",
  PAUSED_PLAYBACK: "paused",
  PAUSED_RECORDING: "paused",
  STOPPED: "stopped",
  TRANSITIONING: "transitioning",
  NO_MEDIA_PRESENT: "idle",
};

/** The DIDL-Lite a renderer shows: title, artist, album and the resource. */
export function didlLite(media: RendererMedia): string {
  const duration = media.durationMs ? ` duration="${formatUpnpTime(media.durationMs)}"` : "";
  return (
    '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" ' +
    'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">' +
    '<item id="0" parentID="-1" restricted="1">' +
    `<dc:title>${escapeXml(media.title)}</dc:title>` +
    (media.artist ? `<upnp:artist>${escapeXml(media.artist)}</upnp:artist><dc:creator>${escapeXml(media.artist)}</dc:creator>` : "") +
    (media.album ? `<upnp:album>${escapeXml(media.album)}</upnp:album>` : "") +
    (media.artUrl ? `<upnp:albumArtURI>${escapeXml(media.artUrl)}</upnp:albumArtURI>` : "") +
    "<upnp:class>object.item.audioItem.musicTrack</upnp:class>" +
    `<res protocolInfo="http-get:*:${escapeXml(media.mimeType)}:*"${duration}>${escapeXml(media.url)}</res>` +
    "</item></DIDL-Lite>"
  );
}

/** The MIME types in a ConnectionManager `Sink`, such as `http-get:*:audio/flac:*,…`. */
export function parseProtocolInfo(sink: string): string[] {
  const types = sink
    .split(",")
    .map((entry) => entry.trim().split(":"))
    .filter((parts) => parts[0] === "http-get" && parts[2])
    .map((parts) => normalizeMimeType(parts[2] ?? ""));
  return [...new Set(types)].filter(Boolean);
}

export class DlnaRenderer implements Renderer {
  readonly capabilities: Capabilities;
  readonly #device: DlnaDevice;
  readonly #timeoutMs: number;
  readonly #loadTimeoutMs: number;

  constructor(device: DlnaDevice, timeoutMs = COMMAND_TIMEOUT_MS, loadTimeoutMs = LOAD_TIMEOUT_MS) {
    this.#device = device;
    this.#timeoutMs = timeoutMs;
    this.#loadTimeoutMs = loadTimeoutMs;
    const volume = !!device.renderingControl;
    this.capabilities = { play: true, pause: true, stop: true, seek: true, volume, mute: volume };
  }

  /** Calls an action; resolves with the response body, rejects with a PlaybackError. */
  async soap(service: UpnpService | undefined, action: string, args: Record<string, string | number>, timeoutMs = this.#timeoutMs): Promise<string> {
    return deviceCall("dlna", action, this.#device.name, () => this.#soap(service, action, args, timeoutMs));
  }

  async #soap(service: UpnpService | undefined, action: string, args: Record<string, string | number>, timeoutMs: number): Promise<string> {
    if (!service) throw new PlaybackError("UNSUPPORTED_OPERATION", `The renderer has no service for ${action}`);
    const body =
      '<?xml version="1.0" encoding="utf-8"?>' +
      '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
      `<s:Body><u:${action} xmlns:u="${service.type}">` +
      Object.entries(args).map(([name, value]) => `<${name}>${escapeXml(String(value))}</${name}>`).join("") +
      `</u:${action}></s:Body></s:Envelope>`;
    let response: Response;
    try {
      response = await fetch(service.controlUrl, {
        method: "POST",
        headers: { "Content-Type": 'text/xml; charset="utf-8"', SOAPACTION: `"${service.type}#${action}"` },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
        throw new PlaybackError("COMMAND_TIMEOUT", "Playback target did not respond.");
      }
      throw new PlaybackError("TARGET_UNAVAILABLE", "Playback target is currently unavailable.");
    }
    const text = await response.text();
    if (!response.ok) {
      const code = xmlText(text, "errorCode");
      const description = xmlText(text, "errorDescription");
      throw new PlaybackError("UPNP_ERROR", `The renderer refused ${action}${code ? ` (UPnP ${code}${description ? `: ${description}` : ""})` : ""}`);
    }
    return text;
  }

  async formats(): Promise<string[] | undefined> {
    if (!this.#device.connectionManager) return undefined;
    const response = await this.soap(this.#device.connectionManager, "GetProtocolInfo", {});
    const formats = parseProtocolInfo(xmlText(response, "Sink") ?? "");
    return formats.length ? formats : undefined;
  }

  async load(media: RendererMedia): Promise<void> {
    await this.soap(this.#device.avTransport, "SetAVTransportURI", {
      InstanceID: 0,
      CurrentURI: media.url,
      CurrentURIMetaData: didlLite(media),
    }, this.#loadTimeoutMs);
  }

  async play(): Promise<void> {
    await this.soap(this.#device.avTransport, "Play", { InstanceID: 0, Speed: 1 }, this.#loadTimeoutMs);
  }

  async pause(): Promise<void> {
    await this.soap(this.#device.avTransport, "Pause", { InstanceID: 0 });
  }

  async stop(): Promise<void> {
    await this.soap(this.#device.avTransport, "Stop", { InstanceID: 0 });
  }

  async seek(positionMs: number): Promise<void> {
    await this.soap(this.#device.avTransport, "Seek", { InstanceID: 0, Unit: "REL_TIME", Target: formatUpnpTime(positionMs) });
  }

  async setVolume(volume: number): Promise<void> {
    await this.soap(this.#device.renderingControl, "SetVolume", {
      InstanceID: 0,
      Channel: "Master",
      DesiredVolume: Math.round(Math.min(1, Math.max(0, volume)) * 100),
    });
  }

  async setMute(muted: boolean): Promise<void> {
    await this.soap(this.#device.renderingControl, "SetMute", { InstanceID: 0, Channel: "Master", DesiredMute: muted ? 1 : 0 });
  }

  async status(): Promise<RendererStatus> {
    const [transportInfo, positionInfo] = await Promise.all([
      this.soap(this.#device.avTransport, "GetTransportInfo", { InstanceID: 0 }),
      this.soap(this.#device.avTransport, "GetPositionInfo", { InstanceID: 0 }),
    ]);
    const status: RendererStatus = { transport: TRANSPORT[xmlText(transportInfo, "CurrentTransportState") ?? ""] ?? "unknown" };
    const positionMs = parseUpnpTime(xmlText(positionInfo, "RelTime"));
    const durationMs = parseUpnpTime(xmlText(positionInfo, "TrackDuration"));
    if (positionMs !== undefined) status.positionMs = positionMs;
    if (durationMs) status.durationMs = durationMs;
    return status;
  }

  async volume(): Promise<RendererVolume> {
    if (!this.#device.renderingControl) return {};
    const [volume, mute] = await Promise.all([
      this.soap(this.#device.renderingControl, "GetVolume", { InstanceID: 0, Channel: "Master" }),
      this.soap(this.#device.renderingControl, "GetMute", { InstanceID: 0, Channel: "Master" }),
    ]);
    const result: RendererVolume = {};
    const level = Number(xmlText(volume, "CurrentVolume"));
    if (Number.isFinite(level)) result.volume = Math.min(1, Math.max(0, level / 100));
    const muted = xmlText(mute, "CurrentMute");
    if (muted !== undefined) result.muted = muted === "1" || muted.toLowerCase() === "true";
    return result;
  }
}
