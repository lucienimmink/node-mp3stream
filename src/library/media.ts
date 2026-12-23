import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { trace, type SpanContext } from "@opentelemetry/api";
import { realpath, stat } from "node:fs/promises";

/** Who fetches the media: the browser that asked, or a renderer on the network. */
export type MediaPurpose = "browser" | "renderer";

export interface MediaResource {
  id: string;
  token: string;
  filePath: string;
  purpose: MediaPurpose;
  /** For a renderer it moves on with each request. */
  expiresAt: Date;
  /** The request that made this resource, so the audio requests can join its trace. */
  createdBy?: SpanContext;
}

const resources = new Map<string, MediaResource>();
const lifetimeMs = 15 * 60 * 1000;

export function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

export async function createMediaResource(requestPath: string, purpose: MediaPurpose = "browser"): Promise<MediaResource> {
  if (!requestPath || requestPath.length > 4096 || requestPath.includes("\0")) {
    throw new Error("INVALID_PATH");
  }
  const normalizedRequestPath = requestPath.replace(/\\/g, "/");
  if (normalizedRequestPath.startsWith("//") || /^[A-Za-z]:/.test(normalizedRequestPath)) {
    throw new Error("INVALID_PATH");
  }
  const musicRoot = process.env.MUSICPATH;
  if (!musicRoot) throw new Error("CONFIGURATION_ERROR");
  const root = path.resolve(musicRoot);
  const requested = path.resolve(root, normalizedRequestPath.replace(/^\/+/, ""));
  const realRoot = await realpath(root);
  let realFile: string;
  try {
    realFile = await realpath(requested);
  } catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
      throw new Error("NOT_FOUND");
    }
    throw error;
  }
  if (!isWithin(realRoot, realFile)) throw new Error("FORBIDDEN_PATH");
  const fileStat = await stat(realFile);
  if (!fileStat.isFile()) throw new Error("NOT_FOUND");
  const token = randomBytes(24).toString("base64url");
  const createdBy = trace.getActiveSpan()?.spanContext();
  const resource: MediaResource = {
    id: randomBytes(4).toString("hex"),
    token,
    filePath: realFile,
    purpose,
    expiresAt: new Date(Date.now() + lifetimeMs),
    ...(createdBy && { createdBy }),
  };
  pruneExpired();
  resources.set(token, resource);
  return resource;
}

function pruneExpired(now = Date.now()) {
  for (const [key, resource] of resources) {
    if (resource.expiresAt.getTime() <= now) resources.delete(key);
  }
}

export function mediaTraceParent(token: string): SpanContext | undefined {
  return resources.get(token)?.createdBy;
}

export function consumeMediaToken(token: string): MediaResource | null {
  const resource = resources.get(token);
  if (!resource) return null;
  if (resource.expiresAt.getTime() <= Date.now()) {
    resources.delete(token);
    return null;
  }
  // a device fetches ranges for as long as the track plays: 15 minutes after its last request
  if (resource.purpose === "renderer") resource.expiresAt = new Date(Date.now() + lifetimeMs);
  return resource;
}

export async function readFileRange(filePath: string, rangeHeader: string | undefined) {
  const fileStat = await stat(filePath);
  if (!fileStat.isFile()) throw new Error("NOT_FOUND");
  if (!rangeHeader) return { status: 200 as const, start: 0, end: fileStat.size - 1, size: fileStat.size };
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
  if (!match || (!match[1] && !match[2])) throw new Error("INVALID_RANGE");
  const start = match[1] ? Number(match[1]) : null;
  const requestedEnd = match[2] ? Number(match[2]) : null;
  if ((start !== null && !Number.isSafeInteger(start)) || (requestedEnd !== null && !Number.isSafeInteger(requestedEnd))) throw new Error("INVALID_RANGE");
  const rangeStart = start === null ? Math.max(fileStat.size - (requestedEnd ?? 0), 0) : start;
  const rangeEnd = start === null || requestedEnd === null ? fileStat.size - 1 : Math.min(requestedEnd, fileStat.size - 1);
  if (!Number.isSafeInteger(rangeStart) || !Number.isSafeInteger(rangeEnd) || rangeStart < 0 || rangeStart >= fileStat.size || rangeEnd < rangeStart) throw new Error("INVALID_RANGE");
  return { status: 206 as const, start: rangeStart, end: rangeEnd, size: fileStat.size };
}

/** Ends a token at once, as when its device loads other media. */
export function revokeMediaToken(token: string): void {
  resources.delete(token);
}

const PRIVATE_RANGES: [RegExp, number][] = [
  [/^192\.168\./, 0],
  [/^10\./, 1],
  [/^172\.(1[6-9]|2\d|3[01])\./, 2],
];
// bridges of Docker and virtual machines: devices on the network can't reach them
const VIRTUAL_INTERFACE = /^(docker|br-|veth|virbr|vmnet|vboxnet|tun|tap|wg|zt)/;

/** The server's first private IPv4 address on the local network, by preference 192.168, then 10, then 172.16–31. */
export function firstPrivateIPv4(interfaces = os.networkInterfaces()): string | undefined {
  const candidates = Object.entries(interfaces).flatMap(([name, addresses]) =>
    VIRTUAL_INTERFACE.test(name)
      ? []
      : (addresses ?? []).filter((address) => address.family === "IPv4" && !address.internal).map((address) => address.address)
  );
  const ranked = candidates
    .map((address) => ({ address, rank: PRIVATE_RANGES.find(([range]) => range.test(address))?.[1] }))
    .filter((candidate): candidate is { address: string; rank: number } => candidate.rank !== undefined)
    .sort((a, b) => a.rank - b.rank);
  return ranked[0]?.address;
}

/**
 * Where devices on the network fetch media: RENDERER_BASE_URL, or the server's
 * private address and port. Never the Host of a request, which may be a proxy
 * or localhost.
 */
export function rendererBaseUrl(): string {
  const configured = process.env.RENDERER_BASE_URL?.trim();
  if (configured) return configured.replace(/\/+$/, "");
  return `http://${firstPrivateIPv4() ?? "localhost"}:${process.env.PORT || 16882}`;
}

/**
 * The server's https address on the internet, from PUBLIC_BASE_URL, such as
 * https://music.example.org. A Cast receiver page is https and can't load
 * from the server's http address on the local network; at this address it
 * can. Undefined without one, or when it isn't https.
 */
export function publicBaseUrl(): string | undefined {
  const configured = process.env.PUBLIC_BASE_URL?.trim().replace(/\/+$/, "");
  return configured?.startsWith("https://") ? configured : undefined;
}

export function mimeTypeOf(filePath: string): string {
  switch (path.extname(filePath).toLowerCase()) {
    case ".flac": return "audio/flac";
    case ".m4a": return "audio/mp4";
    case ".wav": return "audio/wav";
    case ".ogg": return "audio/ogg";
    case ".opus": return "audio/opus";
    case ".aac": return "audio/aac";
    case ".aif": case ".aiff": return "audio/aiff";
    case ".ape": return "audio/x-ape";
    case ".wv": return "audio/x-wavpack";
    case ".dsf": return "audio/x-dsf";
    case ".dff": return "audio/x-dff";
    case ".wma": return "audio/x-ms-wma";
    default: return "audio/mpeg";
  }
}
