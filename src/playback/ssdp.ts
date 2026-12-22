// Finding DLNA renderers: an SSDP search on the local network, the
// announcements devices make themselves, and the device description each
// one points to. The answers to a search come back by unicast, which a
// firewall or the network may drop; the announcements go to the multicast
// group, which gets through where the search doesn't (as on a NAS).
import dgram from "node:dgram";
import { xmlBlocks, xmlText } from "./xml.ts";

const SSDP_ADDRESS = "239.255.255.250";
const SSDP_PORT = 1900;
export const MEDIA_RENDERER = "urn:schemas-upnp-org:device:MediaRenderer:1";

export interface SsdpResponse {
  location: string;
  usn?: string;
  st?: string;
}

/** Reads the headers of an answer to an M-SEARCH; undefined when it is not one. */
export function parseSsdpResponse(text: string): SsdpResponse | undefined {
  const [status, ...lines] = text.split(/\r?\n/);
  if (!status || !/^HTTP\/1\.[01] 200/i.test(status)) return undefined;
  const headers = new Map<string, string>();
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
  }
  const location = headers.get("location");
  if (!location) return undefined;
  const response: SsdpResponse = { location };
  const usn = headers.get("usn");
  const st = headers.get("st");
  if (usn) response.usn = usn;
  if (st) response.st = st;
  return response;
}

/** A device that says it is there (`ssdp:alive`) or leaves (`ssdp:byebye`). */
export interface SsdpAnnouncement {
  alive: boolean;
  /** The device's own id, from the USN: `uuid:…`. */
  udn: string;
  nt: string;
  /** Only when alive. */
  location?: string;
  /** How long it stays valid, in seconds, from CACHE-CONTROL. */
  maxAgeS?: number;
}

/** Reads a NOTIFY; undefined when it is not one, or has no device id. */
export function parseSsdpNotify(text: string): SsdpAnnouncement | undefined {
  const [request, ...lines] = text.split(/\r?\n/);
  if (!request || !/^NOTIFY \* HTTP\/1\.[01]/i.test(request)) return undefined;
  const headers = new Map<string, string>();
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
  }
  const udn = headers.get("usn")?.split("::")[0];
  const nt = headers.get("nt");
  const nts = headers.get("nts")?.toLowerCase();
  if (!udn?.startsWith("uuid:") || !nt || (nts !== "ssdp:alive" && nts !== "ssdp:byebye")) return undefined;
  const announcement: SsdpAnnouncement = { alive: nts === "ssdp:alive", udn, nt };
  const location = headers.get("location");
  if (announcement.alive && location) announcement.location = location;
  const maxAge = /max-age\s*=\s*(\d+)/i.exec(headers.get("cache-control") ?? "")?.[1];
  if (maxAge) announcement.maxAgeS = Number(maxAge);
  return announcement;
}

/**
 * Listens for the announcements on the multicast group, on port 1900 next
 * to any other UPnP software. Returns a function to stop; when the port
 * can't be shared, it listens to nothing and says so once.
 */
export function listenSsdp(onAnnouncement: (announcement: SsdpAnnouncement) => void, onError?: (error: Error) => void): () => void {
  const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    try {
      socket.close();
    } catch {
      // closed already
    }
  };
  socket.on("message", (message) => {
    const announcement = parseSsdpNotify(message.toString("utf8"));
    if (announcement) onAnnouncement(announcement);
  });
  socket.on("error", (error) => {
    close();
    onError?.(error);
  });
  socket.bind(SSDP_PORT, () => {
    try {
      socket.addMembership(SSDP_ADDRESS);
    } catch (error) {
      close();
      onError?.(error instanceof Error ? error : new Error(String(error)));
    }
  });
  socket.unref();
  return close;
}

/** Sends an M-SEARCH and collects the answers for `timeoutMs`, one per location. */
export function searchSsdp(searchTarget = MEDIA_RENDERER, timeoutMs = 3000): Promise<SsdpResponse[]> {
  return new Promise((resolve) => {
    const found = new Map<string, SsdpResponse>();
    const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
    const finish = () => {
      try {
        socket.close();
      } catch {
        // closed already, after an error
      }
      resolve([...found.values()]);
    };
    socket.on("message", (message) => {
      const response = parseSsdpResponse(message.toString("utf8"));
      if (response && !found.has(response.location)) found.set(response.location, response);
    });
    socket.on("error", finish);
    socket.bind(0, () => {
      const search = Buffer.from(
        "M-SEARCH * HTTP/1.1\r\n" +
          `HOST: ${SSDP_ADDRESS}:${SSDP_PORT}\r\n` +
          'MAN: "ssdp:discover"\r\n' +
          `MX: ${Math.max(1, Math.floor(timeoutMs / 1000) - 1)}\r\n` +
          `ST: ${searchTarget}\r\n\r\n`
      );
      // UDP may drop one: send it twice
      socket.send(search, SSDP_PORT, SSDP_ADDRESS);
      setTimeout(() => socket.send(search, SSDP_PORT, SSDP_ADDRESS), 250).unref();
    });
    setTimeout(finish, timeoutMs).unref();
  });
}

export interface UpnpService {
  type: string;
  controlUrl: string;
  eventSubUrl?: string;
}

export interface DlnaDevice {
  udn: string;
  name: string;
  manufacturer?: string;
  model?: string;
  location: string;
  avTransport: UpnpService;
  renderingControl?: UpnpService;
  connectionManager?: UpnpService;
}

/**
 * The media renderer in a device description: the root device, or one in its
 * device list. Undefined when there is none with an AVTransport service.
 */
export function parseDeviceDescription(xml: string, location: string): DlnaDevice | undefined {
  const base = xmlText(xml, "URLBase") || location;
  // each <device> up to the next one: its own fields come before its devices
  const parts = xml.split(/<(?:[\w.-]+:)?device(?:\s[^>]*)?>/i).slice(1);
  for (const part of parts) {
    const own = part.split(/<(?:[\w.-]+:)?deviceList(?:\s[^>]*)?>/i)[0] ?? part;
    const deviceType = xmlText(own, "deviceType") ?? "";
    if (!/:MediaRenderer:/i.test(deviceType)) continue;
    const services = xmlBlocks(own, "service").flatMap((block): UpnpService[] => {
      const type = xmlText(block, "serviceType");
      const controlUrl = xmlText(block, "controlURL");
      if (!type || !controlUrl) return [];
      const service: UpnpService = { type, controlUrl: new URL(controlUrl, base).href };
      const eventSubUrl = xmlText(block, "eventSubURL");
      if (eventSubUrl) service.eventSubUrl = new URL(eventSubUrl, base).href;
      return [service];
    });
    const find = (name: string) => services.find((service) => service.type.includes(`:service:${name}:`));
    const avTransport = find("AVTransport");
    const udn = xmlText(own, "UDN");
    if (!avTransport || !udn) continue;
    const device: DlnaDevice = {
      udn,
      name: xmlText(own, "friendlyName") || "DLNA renderer",
      location,
      avTransport,
    };
    const manufacturer = xmlText(own, "manufacturer");
    const model = xmlText(own, "modelName");
    const renderingControl = find("RenderingControl");
    const connectionManager = find("ConnectionManager");
    if (manufacturer) device.manufacturer = manufacturer;
    if (model) device.model = model;
    if (renderingControl) device.renderingControl = renderingControl;
    if (connectionManager) device.connectionManager = connectionManager;
    return device;
  }
  return undefined;
}

/** Reads the description a search answer points to. */
export async function fetchDeviceDescription(location: string, timeoutMs = 3000): Promise<DlnaDevice | undefined> {
  const response = await fetch(location, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) return undefined;
  return parseDeviceDescription(await response.text(), location);
}
