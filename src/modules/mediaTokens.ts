import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { trace, type SpanContext } from "@opentelemetry/api";
import { realpath, stat } from "node:fs/promises";

export interface MediaResource {
  id: string;
  token: string;
  filePath: string;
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

export async function createMediaResource(requestPath: string): Promise<MediaResource> {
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
