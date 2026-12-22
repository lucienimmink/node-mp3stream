// Finding DLNA renderers: an SSDP search on the local network, and the
// device description each one points to.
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
