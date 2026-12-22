// Finding Cast devices by mDNS: a question for _googlecast._tcp.local, and
// the devices' answers. The question goes from port 5353, shared with Avahi,
// so the devices answer to the mDNS group: a firewall lets that in (Ubuntu's
// ufw does by default), where it drops an answer sent straight back to
// another port. Where 5353 can't be had, the question goes from another port
// and the devices answer it there (RFC 6762, 6.7).
import dgram from "node:dgram";

export const CAST_SERVICE = "_googlecast._tcp.local";
const MDNS_ADDRESS = "224.0.0.251";
const MDNS_PORT = 5353;

const TYPE = { A: 1, PTR: 12, TXT: 16, SRV: 33 } as const;

export interface CastDevice {
  /** The device's own id, from its TXT record. */
  id: string;
  name: string;
  model?: string;
  host: string;
  port: number;
}

/** A DNS question for the PTR records of a service. */
export function encodeQuery(service = CAST_SERVICE): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(1, 4); // one question
  const labels = service.split(".").map((label) => {
    const bytes = Buffer.from(label, "utf8");
    return Buffer.concat([Buffer.from([bytes.length]), bytes]);
  });
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(TYPE.PTR, 0);
  tail.writeUInt16BE(1, 2); // IN
  return Buffer.concat([header, ...labels, Buffer.from([0]), tail]);
}

interface DnsRecord {
  name: string;
  type: number;
  data: Buffer;
  /** Where the data starts in the message: names in it may point back. */
  offset: number;
}

/** A name at `offset`, following compression pointers; and where it ends. */
function readName(message: Buffer, offset: number): { name: string; end: number } {
  const labels: string[] = [];
  let at = offset;
  let end = -1;
  for (let jumps = 0; jumps < 32; jumps++) {
    const length = message[at];
    if (length === undefined) throw new Error("Truncated DNS name");
    if (length === 0) {
      if (end < 0) end = at + 1;
      return { name: labels.join("."), end };
    }
    if ((length & 0xc0) === 0xc0) {
      const pointer = ((length & 0x3f) << 8) | (message[at + 1] ?? 0);
      if (end < 0) end = at + 2;
      at = pointer;
      continue;
    }
    labels.push(message.subarray(at + 1, at + 1 + length).toString("utf8"));
    at += 1 + length;
  }
  throw new Error("DNS name loops");
}

function parseRecords(message: Buffer): DnsRecord[] {
  if (message.length < 12) return [];
  const questions = message.readUInt16BE(4);
  const count = message.readUInt16BE(6) + message.readUInt16BE(8) + message.readUInt16BE(10);
  let at = 12;
  for (let i = 0; i < questions; i++) at = readName(message, at).end + 4;
  const records: DnsRecord[] = [];
  for (let i = 0; i < count; i++) {
    const { name, end } = readName(message, at);
    const type = message.readUInt16BE(end);
    const length = message.readUInt16BE(end + 8);
    const offset = end + 10;
    records.push({ name, type, data: message.subarray(offset, offset + length), offset });
    at = offset + length;
  }
  return records;
}

function parseTxt(data: Buffer): Record<string, string> {
  const entries: Record<string, string> = {};
  let at = 0;
  while (at < data.length) {
    const length = data[at]!;
    const text = data.subarray(at + 1, at + 1 + length).toString("utf8");
    const equals = text.indexOf("=");
    if (equals > 0) entries[text.slice(0, equals)] = text.slice(equals + 1);
    at += 1 + length;
  }
  return entries;
}

/**
 * The Cast devices in one answer. `from` is the address it came from: the
 * device's own, when the answer has no A record for it.
 */
export function parseCastAnswer(message: Buffer, from: string): CastDevice[] {
  let records: DnsRecord[];
  try {
    records = parseRecords(message);
  } catch {
    return [];
  }
  const lower = (name: string) => name.toLowerCase();
  const instances = records
    .filter((record) => record.type === TYPE.PTR && lower(record.name) === CAST_SERVICE)
    .map((record) => readName(message, record.offset).name);
  const devices: CastDevice[] = [];
  for (const instance of instances) {
    const txt = records.find((record) => record.type === TYPE.TXT && lower(record.name) === lower(instance));
    const srv = records.find((record) => record.type === TYPE.SRV && lower(record.name) === lower(instance));
    const entries = txt ? parseTxt(txt.data) : {};
    const id = entries.id;
    if (!id) continue;
    let host = from;
    let port = 8009;
    if (srv && srv.data.length >= 6) {
      port = srv.data.readUInt16BE(4);
      const target = readName(message, srv.offset + 6).name;
      const a = records.find((record) => record.type === TYPE.A && lower(record.name) === lower(target));
      if (a && a.data.length === 4) host = [...a.data].join(".");
    }
    devices.push({
      id,
      name: entries.fn || instance.split(".")[0] || id,
      ...(entries.md && { model: entries.md }),
      host,
      port,
    });
  }
  return devices;
}

/** Asks the network for Cast devices, and gives the ones that answer in time. */
export async function searchCast(timeoutMs = 3000): Promise<CastDevice[]> {
  try {
    return await search(MDNS_PORT, timeoutMs);
  } catch {
    return search(0, timeoutMs);
  }
}

/** Rejects when the port can't be bound; resolves with what answered. */
function search(port: number, timeoutMs: number): Promise<CastDevice[]> {
  return new Promise((resolve, reject) => {
    const found = new Map<string, CastDevice>();
    const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
    let closed = false;
    const finish = () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      socket.close();
      resolve([...found.values()]);
    };
    const send = (query: Buffer) => {
      if (!closed) socket.send(query, MDNS_PORT, MDNS_ADDRESS, () => {});
    };
    socket.on("message", (message, remote) => {
      for (const device of parseCastAnswer(message, remote.address)) found.set(device.id, device);
    });
    let bound = false;
    socket.on("error", (error) => {
      if (bound) return finish();
      closed = true;
      clearTimeout(timer);
      socket.close();
      reject(error);
    });
    const timer = setTimeout(finish, timeoutMs);
    socket.bind(port, () => {
      bound = true;
      if (port === MDNS_PORT) {
        try {
          socket.addMembership(MDNS_ADDRESS);
          socket.setMulticastTTL(255);
        } catch {
          // the answers to the group don't come then; the ones to us still may
        }
      }
      const query = encodeQuery();
      // twice: one packet may get lost
      send(query);
      setTimeout(() => send(query), 300);
    });
  });
}
