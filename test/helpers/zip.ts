import zlib from "node:zlib";

export interface ZipEntryInput {
  name: string;
  data?: string | Uint8Array;
  /** Unix mode, file type included, stored in the external attributes. */
  mode?: number;
  /** The uncompressed size written in the headers, when it should differ from the truth. */
  declaredSize?: number;
}

/** Writes a zip the way a hostile client could, so tests can make entries real tools refuse to. */
export function buildZip(entries: ZipEntryInput[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const isDirectory = entry.name.endsWith("/");
    const data = Buffer.from(entry.data ?? "");
    const compressed = isDirectory ? Buffer.alloc(0) : zlib.deflateRawSync(data);
    const method = isDirectory ? 0 : 8;
    const crc = zlib.crc32(data);
    const size = entry.declaredSize ?? data.length;
    const mode = entry.mode ?? (isDirectory ? 0o040755 : 0o100644);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26);
    localParts.push(local, name, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);

    offset += local.length + name.length + compressed.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralDirectory, end]);
}

export function manifest(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id: "lyrics",
    name: "Lyrics",
    version: "1.0.0",
    description: "Shows synced lyrics for the playing track.",
    jsmusicdb: "^4.6",
    entry: "lyrics.js",
    ...overrides,
  });
}

/** A plugin that passes every check. */
export function validPluginZip(overrides: Record<string, unknown> = {}, extra: ZipEntryInput[] = []): Buffer {
  return buildZip([
    { name: "plugin.json", data: manifest({ icon: "icon.svg", ...overrides }) },
    { name: "lyrics.js", data: "export default function activate() {}\n" },
    { name: "icon.svg", data: '<svg xmlns="http://www.w3.org/2000/svg"/>' },
    { name: "pages/", data: "" },
    { name: "pages/lyrics-page.js", data: "export const page = 1;\n" },
    ...extra,
  ]);
}
