import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const maxFileSize = 5 * 1024 * 1024;
const extensionsByMime: Record<string, string> = {
  "image/gif": "gif",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

export class ArtworkUploadError extends Error {
  readonly statusCode: 400 | 413 | 415;

  constructor(
    message: string,
    statusCode: 400 | 413 | 415
  ) {
    super(message);
    this.statusCode = statusCode;
  }
}

function detectImageExtension(bytes: Uint8Array): string | null {
  if (
    bytes.length >= 8 &&
    Buffer.from(bytes.subarray(0, 8)).equals(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    )
  ) {
    return "png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "jpg";
  }
  if (
    bytes.length >= 6 &&
    ["GIF87a", "GIF89a"].includes(Buffer.from(bytes.subarray(0, 6)).toString("ascii"))
  ) {
    return "gif";
  }
  if (
    bytes.length >= 12 &&
    Buffer.from(bytes.subarray(0, 4)).toString("ascii") === "RIFF" &&
    Buffer.from(bytes.subarray(8, 12)).toString("ascii") === "WEBP"
  ) {
    return "webp";
  }
  return null;
}

export async function cacheArtwork(
  filename: string,
  mimeType: string,
  bytes: Uint8Array,
  cacheDirectory = path.resolve("./public/data/cache")
): Promise<string> {
  const extension = extensionsByMime[mimeType];
  const parsedName = path.parse(filename);
  if (
    !extension ||
    !/^[A-Za-z0-9_.-]{1,200}$/.test(filename) ||
    parsedName.name === "." ||
    parsedName.name === ".."
  ) {
    throw new ArtworkUploadError("Unsupported image name or type", 400);
  }
  if (bytes.byteLength > maxFileSize) {
    throw new ArtworkUploadError("Image exceeds upload size limit", 413);
  }

  const detectedExtension = detectImageExtension(bytes);
  if (!detectedExtension || detectedExtension !== extension) {
    throw new ArtworkUploadError("Image content does not match its MIME type", 415);
  }

  await fs.mkdir(cacheDirectory, { recursive: true });
  const cacheName = `${parsedName.name}.${detectedExtension}`;
  const temporaryPath = path.join(cacheDirectory, `.upload-${randomUUID()}`);
  try {
    await fs.writeFile(temporaryPath, bytes, { flag: "wx", mode: 0o600 });
    await fs.rename(temporaryPath, path.join(cacheDirectory, cacheName));
  } catch (error) {
    try {
      await fs.unlink(temporaryPath);
    } catch (cleanupError) {
      if ((cleanupError as NodeJS.ErrnoException).code !== "ENOENT") {
        throw cleanupError;
      }
    }
    throw error;
  }
  return cacheName;
}

export async function findCachedArtwork(
  mbid: string | undefined,
  imageUrl: string | undefined,
  cacheDirectory = path.resolve("./public/data/cache")
): Promise<string | null> {
  if (!mbid && !imageUrl) return null;

  let cacheName: string | undefined;
  if (imageUrl && !mbid) {
    cacheName = imageUrl.replace(/^https?:\/\//, "").replace(/\//g, "_");
  }

  try {
    const files = await fs.readdir(cacheDirectory, { withFileTypes: true });
    const match = mbid
      ? files.find((file) => file.isFile() && file.name.includes(mbid))
      : files.find((file) => file.isFile() && file.name === cacheName);
    return match?.name ?? null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * The folder in the address of cached art, with when the file last changed.
 * Browsers and image services keep art for a year, so art that is replaced
 * under the same name needs another address.
 */
export async function artworkFolder(
  name: string,
  cacheDirectory = path.resolve("./public/data/cache")
): Promise<string> {
  try {
    const { mtimeMs } = await fs.stat(path.join(cacheDirectory, name));
    return `/data/cache/v${Math.trunc(mtimeMs)}`;
  } catch {
    // just removed: the address without a version answers 404 too
    return "/data/cache";
  }
}

/** Where art-downloader puts art of at most 400 by 400 pixels, as WebP. */
const thumbnailFolder = "400";

/**
 * The path of the thumbnail of cached art, with its version. None when there
 * is none, or when the art was replaced after it was made: art-downloader then
 * makes another one the next time it runs.
 */
export async function findArtworkThumbnail(
  name: string,
  cacheDirectory = path.resolve("./public/data/cache")
): Promise<string | null> {
  const thumbnail = `${path.parse(name).name}.webp`;
  try {
    const [art, small] = await Promise.all([
      fs.stat(path.join(cacheDirectory, name)),
      fs.stat(path.join(cacheDirectory, thumbnailFolder, thumbnail)),
    ]);
    if (!small.isFile() || small.mtimeMs < art.mtimeMs) return null;
    return `/data/cache/v${Math.trunc(small.mtimeMs)}/${thumbnailFolder}/${thumbnail}`;
  } catch {
    return null;
  }
}

/** The path of the file itself, for a path with a version from the functions above. */
export const withoutArtworkVersion = (requestPath: string): string =>
  requestPath.replace(/^\/data\/cache\/v\d+\/(?=(?:400\/)?[^/]+$)/, "/data/cache/");
