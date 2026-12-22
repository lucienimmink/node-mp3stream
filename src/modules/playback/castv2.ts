// The Cast v2 protocol: CastMessage protobufs, each with a 4-byte length in
// front, over TLS to port 8009. Only the fields Cast uses, with JSON payloads.

export const NAMESPACE = {
  connection: "urn:x-cast:com.google.cast.tp.connection",
  heartbeat: "urn:x-cast:com.google.cast.tp.heartbeat",
  receiver: "urn:x-cast:com.google.cast.receiver",
  media: "urn:x-cast:com.google.cast.media",
  /** The JSMusicDB receiver's own messages: the next track, debug. */
  jsmusicdb: "urn:x-cast:org.arielext.jsmusicdb",
} as const;

/** Google's receiver app that plays a media URL: no app ID to register. */
export const DEFAULT_MEDIA_RECEIVER = "CC1AD845";

export interface CastMessage {
  source: string;
  destination: string;
  namespace: string;
  /** The JSON payload; undefined for a binary one. */
  data: Record<string, unknown> | undefined;
}

function varint(value: number): Buffer {
  const bytes: number[] = [];
  let n = value >>> 0;
  while (n > 0x7f) {
    bytes.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  bytes.push(n);
  return Buffer.from(bytes);
}

function field(number: number, value: number | string): Buffer {
  if (typeof value === "number") return Buffer.concat([varint(number << 3), varint(value)]);
  const bytes = Buffer.from(value, "utf8");
  return Buffer.concat([varint((number << 3) | 2), varint(bytes.length), bytes]);
}

/** A message, with its length in front, ready for the socket. */
export function encodeMessage(source: string, destination: string, namespace: string, payload: object): Buffer {
  const body = Buffer.concat([
    field(1, 0), // protocol_version CASTV2_1_0
    field(2, source),
    field(3, destination),
    field(4, namespace),
    field(5, 0), // payload_type STRING
    field(6, JSON.stringify(payload)),
  ]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  return Buffer.concat([length, body]);
}

/** One message, without its length. */
export function decodeMessage(buffer: Buffer): CastMessage {
  const fields = new Map<number, number | string>();
  let at = 0;
  const readVarint = (): number => {
    let value = 0;
    let shift = 0;
    let byte: number;
    do {
      if (at >= buffer.length) throw new Error("Truncated Cast message");
      byte = buffer[at++]!;
      value += (byte & 0x7f) * 2 ** shift;
      shift += 7;
    } while (byte & 0x80);
    return value;
  };
  while (at < buffer.length) {
    const key = readVarint();
    const number = Math.floor(key / 8);
    const wire = key & 7;
    if (wire === 0) fields.set(number, readVarint());
    else if (wire === 2) {
      const length = readVarint();
      if (at + length > buffer.length) throw new Error("Truncated Cast message");
      // a binary payload (field 7) is not read
      if (number !== 7) fields.set(number, buffer.subarray(at, at + length).toString("utf8"));
      at += length;
    } else throw new Error(`Unexpected wire type ${wire} in a Cast message`);
  }
  const text = (number: number) => {
    const value = fields.get(number);
    return typeof value === "string" ? value : "";
  };
  let data: Record<string, unknown> | undefined;
  const payload = fields.get(6);
  if (typeof payload === "string") {
    try {
      const parsed: unknown = JSON.parse(payload);
      if (parsed && typeof parsed === "object") data = parsed as Record<string, unknown>;
    } catch {
      data = undefined;
    }
  }
  return { source: text(2), destination: text(3), namespace: text(4), data };
}

/** Takes the bytes as they come, and gives each whole message once it is there. */
export class MessageReader {
  #pending: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): CastMessage[] {
    this.#pending = this.#pending.length ? Buffer.concat([this.#pending, chunk]) : chunk;
    const messages: CastMessage[] = [];
    while (this.#pending.length >= 4) {
      const length = this.#pending.readUInt32BE(0);
      if (this.#pending.length < 4 + length) break;
      messages.push(decodeMessage(this.#pending.subarray(4, 4 + length)));
      this.#pending = this.#pending.subarray(4 + length);
    }
    return messages;
  }
}
