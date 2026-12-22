// A DLNA MediaRenderer for tests: a device description and the SOAP actions
// of AVTransport, RenderingControl and ConnectionManager, with a clock that
// moves while it plays.
import http from "node:http";
import type { AddressInfo } from "node:net";

const TRANSPORT_STATE = {
  playing: "PLAYING",
  paused: "PAUSED_PLAYBACK",
  stopped: "STOPPED",
  idle: "NO_MEDIA_PRESENT",
} as const;

const time = (ms: number) => {
  const total = Math.max(0, Math.floor(ms));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${Math.floor(total / 3_600_000)}:${pad(Math.floor(total / 60_000) % 60)}:${pad(Math.floor(total / 1000) % 60)}.${String(total % 1000).padStart(3, "0")}`;
};
const parseTime = (text: string) => {
  const [h = "0", m = "0", s = "0"] = text.split(":");
  return ((Number(h) * 60 + Number(m)) * 60 + Number(s)) * 1000;
};

export interface FakeDlnaOptions {
  udn?: string;
  name?: string;
  /** The MIME types in its protocol info. */
  sink?: string[];
  /** The track length it reports once a URI is set, in ms. */
  durationMs?: number;
  /** Actions it answers with UPnP error 701. */
  refuse?: string[];
}

export interface FakeDlna {
  location: string;
  calls: { action: string; args: Record<string, string> }[];
  state: { transport: keyof typeof TRANSPORT_STATE; uri?: string | undefined; metadata?: string | undefined; volume: number; muted: boolean };
  positionMs(): number;
  /** Lets the device go quiet: requests hang until the test ends. */
  hang(on: boolean): void;
  close(): Promise<void>;
}

export async function startFakeDlna(options: FakeDlnaOptions = {}): Promise<FakeDlna> {
  const udn = options.udn ?? "uuid:fake-renderer-1";
  const durationMs = options.durationMs ?? 60_000;
  const refuse = new Set(options.refuse ?? []);
  const state: FakeDlna["state"] = { transport: "idle", volume: 40, muted: false };
  let basePositionMs = 0;
  let playingSince: number | undefined;
  let hanging = false;
  const calls: FakeDlna["calls"] = [];

  const positionMs = () => {
    const position = basePositionMs + (playingSince === undefined ? 0 : Date.now() - playingSince);
    if (position >= durationMs && state.transport === "playing") {
      // the track ended: the device stops
      state.transport = "stopped";
      playingSince = undefined;
      basePositionMs = 0;
      return 0;
    }
    return position;
  };

  const description = (port: number) => `<?xml version="1.0"?>
<root xmlns="urn:schemas-upnp-org:device-1-0">
  <specVersion><major>1</major><minor>0</minor></specVersion>
  <device>
    <deviceType>urn:schemas-upnp-org:device:Basic:1</deviceType>
    <friendlyName>Root of the fake</friendlyName>
    <UDN>uuid:fake-root</UDN>
    <deviceList>
      <device>
        <deviceType>urn:schemas-upnp-org:device:MediaRenderer:1</deviceType>
        <friendlyName>${options.name ?? "Living Room &amp; Kitchen"}</friendlyName>
        <manufacturer>Fake</manufacturer>
        <modelName>Renderer 1</modelName>
        <UDN>${udn}</UDN>
        <serviceList>
          <service>
            <serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>
            <controlURL>/AVTransport/control</controlURL>
            <eventSubURL>/AVTransport/event</eventSubURL>
          </service>
          <service>
            <serviceType>urn:schemas-upnp-org:service:RenderingControl:1</serviceType>
            <controlURL>http://127.0.0.1:${port}/RenderingControl/control</controlURL>
          </service>
          <service>
            <serviceType>urn:schemas-upnp-org:service:ConnectionManager:1</serviceType>
            <controlURL>ConnectionManager/control</controlURL>
          </service>
        </serviceList>
      </device>
    </deviceList>
  </device>
</root>`;

  const reply = (res: http.ServerResponse, service: string, action: string, fields: Record<string, string | number> = {}) => {
    res.writeHead(200, { "Content-Type": 'text/xml; charset="utf-8"' });
    res.end(
      `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>` +
        `<u:${action}Response xmlns:u="urn:schemas-upnp-org:service:${service}:1">` +
        Object.entries(fields).map(([name, value]) => `<${name}>${value}</${name}>`).join("") +
        `</u:${action}Response></s:Body></s:Envelope>`
    );
  };
  const fault = (res: http.ServerResponse, code: number, description: string) => {
    res.writeHead(500, { "Content-Type": 'text/xml; charset="utf-8"' });
    res.end(
      `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><s:Fault>` +
        `<faultcode>s:Client</faultcode><faultstring>UPnPError</faultstring><detail>` +
        `<UPnPError xmlns="urn:schemas-upnp-org:control-1-0"><errorCode>${code}</errorCode><errorDescription>${description}</errorDescription></UPnPError>` +
        `</detail></s:Fault></s:Body></s:Envelope>`
    );
  };

  const server = http.createServer((req, res) => {
    if (hanging) return;
    if (req.method === "GET" && req.url === "/description.xml") {
      res.writeHead(200, { "Content-Type": "text/xml" });
      res.end(description((server.address() as AddressInfo).port));
      return;
    }
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const soapAction = String(req.headers.soapaction ?? "").replace(/"/g, "");
      const action = soapAction.split("#")[1] ?? "";
      const args: Record<string, string> = {};
      const inner = /<u:\w+[^>]*>([\s\S]*)<\/u:\w+>/.exec(body)?.[1] ?? "";
      for (const match of inner.matchAll(/<(\w+)>([\s\S]*?)<\/\1>/g)) args[match[1] ?? ""] = match[2] ?? "";
      calls.push({ action, args });
      if (refuse.has(action)) return fault(res, 701, "Transition not available");
      switch (action) {
        case "SetAVTransportURI":
          state.uri = args.CurrentURI?.replace(/&amp;/g, "&");
          state.metadata = args.CurrentURIMetaData;
          state.transport = "stopped";
          basePositionMs = 0;
          playingSince = undefined;
          return reply(res, "AVTransport", action);
        case "Play":
          if (state.transport !== "playing") {
            state.transport = "playing";
            playingSince = Date.now();
          }
          return reply(res, "AVTransport", action);
        case "Pause":
          basePositionMs = positionMs();
          playingSince = undefined;
          state.transport = "paused";
          return reply(res, "AVTransport", action);
        case "Stop":
          basePositionMs = 0;
          playingSince = undefined;
          state.transport = state.uri ? "stopped" : "idle";
          return reply(res, "AVTransport", action);
        case "Seek":
          basePositionMs = parseTime(args.Target ?? "0:00:00");
          if (state.transport === "playing") playingSince = Date.now();
          return reply(res, "AVTransport", action);
        case "GetTransportInfo": {
          positionMs();
          return reply(res, "AVTransport", action, {
            CurrentTransportState: TRANSPORT_STATE[state.transport],
            CurrentTransportStatus: "OK",
            CurrentSpeed: 1,
          });
        }
        case "GetPositionInfo": {
          const position = positionMs();
          return reply(res, "AVTransport", action, {
            Track: 1,
            TrackDuration: state.uri ? time(durationMs) : "0:00:00",
            RelTime: time(position),
            AbsTime: "NOT_IMPLEMENTED",
          });
        }
        case "SetVolume":
          state.volume = Number(args.DesiredVolume);
          return reply(res, "RenderingControl", action);
        case "GetVolume":
          return reply(res, "RenderingControl", action, { CurrentVolume: state.volume });
        case "SetMute":
          state.muted = args.DesiredMute === "1";
          return reply(res, "RenderingControl", action);
        case "GetMute":
          return reply(res, "RenderingControl", action, { CurrentMute: state.muted ? 1 : 0 });
        case "GetProtocolInfo":
          return reply(res, "ConnectionManager", action, {
            Source: "",
            Sink: (options.sink ?? ["audio/mpeg", "audio/x-flac"]).map((type) => `http-get:*:${type}:*`).join(","),
          });
        default:
          return fault(res, 401, "Invalid Action");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    location: `http://127.0.0.1:${port}/description.xml`,
    calls,
    state,
    positionMs,
    hang: (on) => (hanging = on),
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
