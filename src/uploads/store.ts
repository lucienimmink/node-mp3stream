import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DEFAULT_SCHEME, formatPath, numbered, parse, type Fields } from "@addasoft/titleformat";
import createLogger from "../platform/logger.ts";
import { isWithin } from "../library/media.ts";
import { forLog } from "../platform/requestPath.ts";
import { readTags, TAG_FIELDS, WRITABLE_TAG_TYPES, writeTags, type TagField, type Tags } from "../library/tags.ts";

const logger = createLogger("uploads");

export const ACCEPTED_TYPES = ["mp3", "flac", "m4a", "ogg"] as const;
const ART_TYPES = ["jpg", "jpeg", "png", "webp"];
const UPLOAD_LIFETIME_MS = 24 * 60 * 60 * 1000;
const REPLACED_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_FILE_SIZE = 2 * 1024 * 1024 * 1024;

export type FileKind = "audio" | "cue" | "art";
export type FieldSource = "tag" | "cue" | "path" | "collection" | "musicbrainz" | "lastfm" | "calculated";
export type Metadata = Partial<Record<TagField, string | number>>;

export interface UploadFileRequest {
  relativePath: string;
  kind: FileKind;
  size: number;
  sha256: string;
  metadata?: Metadata;
  sources?: Partial<Record<TagField, FieldSource>>;
  replaces?: string;
}

interface FileRecord extends UploadFileRequest {
  fileId: string;
  received: number;
  exists: boolean;
  verified: boolean;
}

interface UploadRecord {
  uploadId: string;
  account: string;
  createdAt: string;
  expiresAt: string;
  files: FileRecord[];
}

export interface NamingScheme {
  tracks: string;
  singleFile: string;
  saveOnlineArt?: boolean;
}

export interface TagChange {
  field: TagField;
  value: string;
  source?: FieldSource;
}

export interface CommitFile {
  fileId: string;
  relativePath: string;
  path: string;
  replaces?: string;
  nameTaken?: string;
  tagsAdded: TagChange[];
  warnings: string[];
}

export interface UploadProgress {
  uploadId: string;
  phase: "writing-tags" | "moving" | "done" | "failed";
  done?: number;
  total?: number;
  message?: string;
}

/** An answer the API gives as an error, with its status and code. */
export class UploadError extends Error {
  readonly status: 400 | 403 | 404 | 409 | 413 | 415 | 422 | 507;
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    status: UploadError["status"],
    code: string,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const invalid = (problems: string[]) =>
  new UploadError(400, "UPLOAD_INVALID", "The upload was not started", { problems });

const extensionOf = (file: string) => path.extname(file).slice(1).toLowerCase();

/** A path from the client: relative, with `/`, and never leaving its folder. */
const cleanRelativePath = (raw: string) => {
  const value = raw.replace(/\\/g, "/");
  if (!value || value.includes("\0") || value.startsWith("/") || /^[A-Za-z]:/.test(value)) return undefined;
  const parts = value.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return undefined;
  return parts.join("/");
};

/** The first bytes of a file, against what its extension says it is. */
export const looksLike = (extension: string, head: Uint8Array) => {
  const ascii = (from: number, text: string) =>
    [...text].every((char, index) => head[from + index] === char.charCodeAt(0));
  switch (extension) {
    case "mp3":
      return ascii(0, "ID3") || (head[0] === 0xff && ((head[1] ?? 0) & 0xe0) === 0xe0);
    case "flac":
      return ascii(0, "fLaC");
    case "m4a":
      return ascii(4, "ftyp");
    case "ogg":
      return ascii(0, "OggS");
    case "cue":
      // text: UTF-16 has zero bytes, any other encoding none
      return !!utf16Of(head) || !head.includes(0);
    case "jpg":
    case "jpeg":
      return head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
    case "png":
      return head[0] === 0x89 && ascii(1, "PNG");
    case "webp":
      return ascii(0, "RIFF") && ascii(8, "WEBP");
    default:
      return false;
  }
};

const sha256Of = async (file: string) => {
  const hash = createHash("sha256");
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest("hex");
};

const exists = (file: string) => fsp.access(file).then(() => true, () => false);

/** Moves a file and never overwrites: a link fails when the target exists. */
const moveNew = async (from: string, to: string) => {
  await fsp.mkdir(path.dirname(to), { recursive: true });
  try {
    await fsp.link(from, to);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") throw new UploadError(409, "UPLOAD_PATH_EXISTS", "A file exists at this path already.");
    // another disk, or a file system without hard links
    if (code !== "EXDEV" && code !== "EPERM" && code !== "ENOTSUP") throw error;
    try {
      await fsp.copyFile(from, to, fs.constants.COPYFILE_EXCL);
    } catch (copyError) {
      if ((copyError as NodeJS.ErrnoException).code === "EEXIST") {
        throw new UploadError(409, "UPLOAD_PATH_EXISTS", "A file exists at this path already.");
      }
      throw copyError;
    }
  }
  await fsp.rm(from, { force: true });
};

/**
 * UTF-16, as EAC writes a "Unicode" cue sheet: by its byte order mark, or
 * else by the zero bytes that ASCII text has in every other byte.
 */
const utf16Of = (bytes: Uint8Array) => {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  const sample = bytes.subarray(0, 512);
  if (sample.length < 4) return undefined;
  let even = 0;
  let odd = 0;
  sample.forEach((byte, index) => {
    if (byte === 0) {
      if (index % 2) odd++;
      else even++;
    }
  });
  const half = sample.length / 2;
  if (odd > half * 0.9 && even === 0) return "utf-16le";
  if (even > half * 0.9 && odd === 0) return "utf-16be";
  return undefined;
};

/** Cue sheet text: UTF-16 when it says so, UTF-8 when it decodes as it, else Windows-1252. */
const decodeCue = (bytes: Uint8Array) => {
  const utf16 = utf16Of(bytes);
  if (utf16) return new TextDecoder(utf16).decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^﻿/, "");
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
};

const cueFileNames = (text: string) =>
  [...text.matchAll(/^\s*FILE\s+(?:"([^"]*)"|(\S+))/gim)].map((match) => (match[1] ?? match[2] ?? "").replace(/\\/g, "/"));

/** The fields of the naming scheme, from the tags a file will have. */
const schemeFields = (tags: Tags, file: FileRecord, codec: string, bitrate?: number | null, samplerate?: number | null): Fields => ({
  "album artist": tags.albumArtist,
  artist: tags.artist,
  album: tags.album,
  title: tags.title,
  date: tags.year,
  genre: tags.genre,
  tracknumber: tags.track,
  totaltracks: tags.totalTracks,
  discnumber: tags.disc,
  totaldiscs: tags.totalDiscs,
  musicbrainz_albumid: tags.releaseMbid,
  musicbrainz_artistid: tags.artistMbid,
  musicbrainz_trackid: tags.recordingMbid,
  codec: codec.toUpperCase(),
  bitrate: bitrate ? Math.round(bitrate / 1000) : undefined,
  samplerate: samplerate ?? undefined,
  filename: path.posix.basename(file.relativePath, path.posix.extname(file.relativePath)),
});

/** The ReplayGain gain each peak belongs to. */
const PEAK_OF_GAIN: Partial<Record<TagField, TagField>> = {
  trackPeak: "trackGain",
  albumPeak: "albumGain",
};

/** Fields a replacement takes from the collection track, so it stays in its place. */
const REPLACEMENT_FIELDS: TagField[] = [
  "title",
  "artist",
  "albumArtist",
  "album",
  "year",
  "disc",
  "totalDiscs",
  "track",
  "totalTracks",
  "releaseMbid",
  "artistMbid",
  "recordingMbid",
];

/** Measured, not the collection's: a replacement fills them only when empty, as an upload does. */
const REPLAYGAIN_FIELDS: TagField[] = ["trackGain", "trackPeak", "albumGain", "albumPeak"];

const text = (value: string | number | undefined) =>
  value === undefined || value === null ? "" : String(value).trim();

interface Plan {
  file: FileRecord;
  /** Relative to the music folder, with `/`. */
  target: string;
  write: Tags;
  added: TagChange[];
  warnings: string[];
  /** For a cue sheet: its FILE names, and the names they get. */
  cueNames?: Map<string, string>;
  skip?: boolean;
  /** The collection file with the name this file would get. */
  nameTaken?: string;
  /** With overwrite: the collection file it takes the place of. */
  overwrites?: string;
}

export interface UploadStoreOptions {
  musicRoot: () => string | undefined;
  maxFileSize?: number | undefined;
  now?: () => number;
  onProgress?: (account: string, progress: UploadProgress) => void;
  /** After a commit, with the folders it changed, relative to the music folder. */
  onCommitted?: (folders: string[]) => void | Promise<void>;
}

export class UploadStore {
  readonly root: string;
  readonly maxFileSize: number;
  private readonly options: UploadStoreOptions;
  private readonly locks = new Map<string, Promise<unknown>>();
  private hashes: Record<string, string> | undefined;

  constructor(root: string, options: UploadStoreOptions) {
    this.root = path.resolve(root);
    this.options = options;
    this.maxFileSize = options.maxFileSize ?? DEFAULT_MAX_FILE_SIZE;
  }

  private now() {
    return this.options.now?.() ?? Date.now();
  }

  private stagingDir(uploadId: string) {
    return path.join(this.root, "staging", uploadId);
  }

  /** With the file's extension: the tag writer goes by it. */
  private stagedFile(uploadId: string, file: FileRecord) {
    return path.join(this.stagingDir(uploadId), `${file.fileId}.${extensionOf(file.relativePath)}`);
  }

  private musicRoot() {
    const root = this.options.musicRoot();
    if (!root) throw new Error("MUSICPATH is not set");
    return path.resolve(root);
  }

  /** One change at a time per upload. */
  private exclusive<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    const next = previous.then(work, work);
    const settled = next.catch(() => undefined);
    this.locks.set(key, settled);
    void settled.then(() => {
      if (this.locks.get(key) === settled) this.locks.delete(key);
    });
    return next;
  }

  /* ----- records ----- */

  private async load(uploadId: string): Promise<UploadRecord | undefined> {
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(uploadId)) return undefined;
    try {
      return JSON.parse(await fsp.readFile(path.join(this.stagingDir(uploadId), "upload.json"), "utf8")) as UploadRecord;
    } catch {
      return undefined;
    }
  }

  private async save(record: UploadRecord) {
    const file = path.join(this.stagingDir(record.uploadId), "upload.json");
    await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fsp.writeFile(`${file}.tmp`, JSON.stringify(record, null, 2));
    await fsp.rename(`${file}.tmp`, file);
  }

  private async owned(account: string, uploadId: string) {
    const record = await this.load(uploadId);
    if (!record || Date.parse(record.expiresAt) <= this.now()) {
      throw new UploadError(404, "UPLOAD_NOT_FOUND", "Upload was not found.");
    }
    if (record.account !== account) {
      throw new UploadError(403, "UPLOAD_FORBIDDEN", "This upload was started by another account.");
    }
    return record;
  }

  private async knownHashes() {
    if (!this.hashes) {
      try {
        this.hashes = JSON.parse(await fsp.readFile(path.join(this.root, "hashes.json"), "utf8")) as Record<string, string>;
      } catch {
        this.hashes = {};
      }
    }
    return this.hashes;
  }

  private async rememberHashes(entries: [string, string][]) {
    const hashes = await this.knownHashes();
    for (const [hash, target] of entries) hashes[hash] = target;
    await fsp.mkdir(this.root, { recursive: true, mode: 0o700 });
    await fsp.writeFile(path.join(this.root, "hashes.json"), JSON.stringify(hashes));
  }

  static toUpload(record: UploadRecord) {
    return {
      uploadId: record.uploadId,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      files: record.files.map((file) => ({
        fileId: file.fileId,
        relativePath: file.relativePath,
        kind: file.kind,
        size: file.size,
        received: file.received,
        exists: file.exists,
      })),
    };
  }

  /** This account's uploads that are not committed. */
  async list(account: string) {
    let ids: string[] = [];
    try {
      ids = await fsp.readdir(path.join(this.root, "staging"));
    } catch {
      return [];
    }
    const records = await Promise.all(ids.map((id) => this.load(id)));
    return records
      .filter((record): record is UploadRecord => !!record && record.account === account && Date.parse(record.expiresAt) > this.now())
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(UploadStore.toUpload);
  }

  /* ----- creating ----- */

  /** A collection file, inside the music folder: its real path. */
  private async collectionFile(relative: string) {
    const clean = cleanRelativePath(relative.replace(/^[\\/]+/, ""));
    if (!clean) return undefined;
    const root = await fsp.realpath(this.musicRoot());
    try {
      const real = await fsp.realpath(path.resolve(root, clean));
      if (!isWithin(root, real) || !(await fsp.stat(real)).isFile()) return undefined;
      return { real, relative: path.relative(root, real).split(path.sep).join("/") };
    } catch {
      return undefined;
    }
  }

  /** Starts an upload. With `sendAll`, a file the server has taken in before is sent again. */
  async create(account: string, files: UploadFileRequest[], { sendAll = false } = {}) {
    const problems: string[] = [];
    const tooLarge: string[] = [];
    const wrongType: string[] = [];
    const seen = new Set<string>();
    const hashes = await this.knownHashes();
    const records: FileRecord[] = [];
    for (const [index, request] of files.entries()) {
      const at = `files[${index}]`;
      const relativePath = cleanRelativePath(request.relativePath);
      if (!relativePath) {
        problems.push(`${at}.relativePath: must be a relative path without . or .. parts`);
        continue;
      }
      if (seen.has(relativePath.toLowerCase())) problems.push(`${at}.relativePath: ${relativePath} is listed twice`);
      seen.add(relativePath.toLowerCase());
      const extension = extensionOf(relativePath);
      const typeOk =
        request.kind === "audio"
          ? (ACCEPTED_TYPES as readonly string[]).includes(extension)
          : request.kind === "cue"
            ? extension === "cue"
            : ART_TYPES.includes(extension);
      if (!typeOk) wrongType.push(`${relativePath}: the server does not take .${extension} files as ${request.kind}`);
      if (request.size > this.maxFileSize) tooLarge.push(relativePath);
      // only while that file is still in the collection
      const known = hashes[request.sha256];
      let existsAlready = !sendAll && !!known && !!(await this.collectionFile(known));
      if (request.replaces !== undefined) {
        if (request.kind !== "audio") {
          problems.push(`${at}.replaces: only an audio file replaces a collection file`);
        } else {
          const replaced = await this.collectionFile(request.replaces);
          if (!replaced) {
            problems.push(`${at}.replaces: ${request.replaces} is not a file of the collection`);
          } else {
            request.replaces = replaced.relative;
            existsAlready = !sendAll && (await sha256Of(replaced.real)) === request.sha256;
          }
        }
      }
      records.push({
        ...request,
        relativePath,
        fileId: `f${index + 1}`,
        received: existsAlready ? request.size : 0,
        exists: existsAlready,
        verified: existsAlready,
      });
    }
    if (tooLarge.length) {
      throw new UploadError(413, "UPLOAD_TOO_LARGE", `Larger than the server takes: ${tooLarge.join(", ")}`, { files: tooLarge });
    }
    if (wrongType.length) throw new UploadError(415, "UPLOAD_UNSUPPORTED_TYPE", wrongType.join("; "));
    if (problems.length) throw invalid(problems);

    const needed = records.filter((file) => !file.exists).reduce((sum, file) => sum + file.size, 0);
    await fsp.mkdir(path.join(this.root, "staging"), { recursive: true, mode: 0o700 });
    if (needed > (await this.freeBytes(path.join(this.root, "staging")))) {
      throw new UploadError(507, "UPLOAD_INSUFFICIENT_STORAGE", "There is not enough disk space for this upload.");
    }
    const created = this.now();
    const record: UploadRecord = {
      uploadId: randomBytes(16).toString("base64url"),
      account,
      createdAt: new Date(created).toISOString(),
      expiresAt: new Date(created + UPLOAD_LIFETIME_MS).toISOString(),
      files: records,
    };
    await this.save(record);
    logger.info(`${forLog(account)} started upload ${record.uploadId} of ${records.length} files`);
    return UploadStore.toUpload(record);
  }

  private async freeBytes(folder: string) {
    try {
      const stats = await fsp.statfs(folder);
      return Number(stats.bavail) * Number(stats.bsize);
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  }

  /* ----- receiving ----- */

  private fileOf(record: UploadRecord, fileId: string) {
    const file = record.files.find((candidate) => candidate.fileId === fileId);
    if (!file) throw new UploadError(404, "UPLOAD_NOT_FOUND", "There is no such file in this upload.");
    return file;
  }

  async offset(account: string, uploadId: string, fileId: string) {
    const record = await this.owned(account, uploadId);
    return this.fileOf(record, fileId).received;
  }

  /** Stores bytes of a file; once they are all in, checks the file. */
  receive(account: string, uploadId: string, fileId: string, body: ReadableStream<Uint8Array> | null, contentRange?: string) {
    return this.exclusive(uploadId, async () => {
      const record = await this.owned(account, uploadId);
      const file = this.fileOf(record, fileId);
      const status = () => UploadStore.toUpload(record).files.find((entry) => entry.fileId === fileId)!;
      if (file.exists || file.verified) return status();
      let start = 0;
      let end = file.size - 1;
      if (contentRange) {
        const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(contentRange);
        if (!match || Number(match[3]) !== file.size || Number(match[2]) < Number(match[1]) || Number(match[2]) >= file.size) {
          throw new UploadError(400, "INVALID_REQUEST", "Content-Range does not fit this file.");
        }
        start = Number(match[1]);
        end = Number(match[2]);
        if (start !== file.received) {
          throw new UploadError(409, "UPLOAD_OFFSET_MISMATCH", `The server has ${file.received} bytes of this file.`, {
            offset: file.received,
          });
        }
      }
      const expected = file.size === 0 ? 0 : end - start + 1;
      if (expected > (await this.freeBytes(this.stagingDir(uploadId)))) {
        throw new UploadError(507, "UPLOAD_INSUFFICIENT_STORAGE", "There is not enough disk space for this upload.");
      }
      const target = this.stagedFile(uploadId, file);
      let written = 0;
      const limit = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          written += chunk.length;
          if (written > expected) callback(new UploadError(400, "INVALID_REQUEST", "The body is longer than the range."));
          else callback(null, chunk);
        },
      });
      try {
        await pipeline(
          body ? Readable.fromWeb(body as import("node:stream/web").ReadableStream) : Readable.from([]),
          limit,
          fs.createWriteStream(target, { flags: start === 0 ? "w" : "a", mode: 0o600 })
        );
      } finally {
        // what reached the disk counts, so an interrupted body resumes from there
        file.received = (await fsp.stat(target).catch(() => ({ size: 0 }))).size;
        await this.save(record);
      }
      if (written !== expected) {
        throw new UploadError(400, "INVALID_REQUEST", "The body is shorter than the range.");
      }
      if (file.received === file.size) await this.check(record, file, target);
      return status();
    });
  }

  private async check(record: UploadRecord, file: FileRecord, target: string) {
    const reset = async () => {
      await fsp.rm(target, { force: true });
      file.received = 0;
      await this.save(record);
    };
    if ((await sha256Of(target)) !== file.sha256) {
      await reset();
      throw new UploadError(422, "UPLOAD_HASH_MISMATCH", "The file arrived damaged. Send it again.");
    }
    const handle = await fsp.open(target, "r");
    const head = new Uint8Array(8192);
    const { bytesRead } = await handle.read(head, 0, head.length, 0).finally(() => handle.close());
    const extension = extensionOf(file.relativePath);
    if (!looksLike(extension, head.subarray(0, bytesRead))) {
      await reset();
      throw new UploadError(415, "UPLOAD_UNSUPPORTED_TYPE", `${file.relativePath} is not a .${extension} file.`);
    }
    file.verified = true;
    await this.save(record);
  }

  /* ----- committing ----- */

  async namingScheme(): Promise<Required<NamingScheme> & { defaults: Required<NamingScheme> }> {
    const defaults = { ...DEFAULT_SCHEME, saveOnlineArt: false };
    let stored: Partial<NamingScheme> = {};
    try {
      stored = JSON.parse(await fsp.readFile(path.join(this.root, "naming-scheme.json"), "utf8")) as NamingScheme;
    } catch {
      stored = {};
    }
    return {
      tracks: stored.tracks || defaults.tracks,
      singleFile: stored.singleFile || defaults.singleFile,
      saveOnlineArt: stored.saveOnlineArt ?? false,
      defaults,
    };
  }

  async setNamingScheme(scheme: NamingScheme) {
    const problems = [
      ...parse(scheme.tracks).problems.map((problem) => `tracks: ${problem}`),
      ...parse(scheme.singleFile).problems.map((problem) => `singleFile: ${problem}`),
    ];
    if (problems.length) {
      throw new UploadError(400, "UPLOAD_INVALID", "The naming scheme was not saved", { problems });
    }
    await fsp.mkdir(this.root, { recursive: true, mode: 0o700 });
    await fsp.writeFile(
      path.join(this.root, "naming-scheme.json"),
      JSON.stringify({ tracks: scheme.tracks, singleFile: scheme.singleFile, saveOnlineArt: scheme.saveOnlineArt ?? false })
    );
    return this.namingScheme();
  }

  /** The tags a file has: read from the staged copy, or from what the client said came from them. */
  private async currentTags(uploadId: string, file: FileRecord) {
    if (file.verified && !file.exists) {
      const read = await readTags(this.stagedFile(uploadId, file));
      return read;
    }
    const tags: Tags = {};
    for (const field of TAG_FIELDS) {
      if (file.sources?.[field] === "tag" && text(file.metadata?.[field])) tags[field] = text(file.metadata?.[field]);
    }
    return { tags, codec: extensionOf(file.relativePath), bitrate: null, samplerate: null, length: null };
  }

  /** Where each file goes and which tags it gets. Changes nothing. */
  private async plan(record: UploadRecord, overwrite = false): Promise<Plan[]> {
    const scheme = await this.namingScheme();
    const tracksPattern = parse(scheme.tracks);
    const singleFilePattern = parse(scheme.singleFile);
    const files = record.files.filter((file) => !file.exists);
    const byPath = new Map(record.files.map((file) => [file.relativePath.toLowerCase(), file]));

    // which audio files a cue sheet splits
    const cueOf = new Map<FileRecord, FileRecord>();
    const cueAudio = new Map<FileRecord, Map<string, FileRecord | undefined>>();
    for (const cue of files.filter((file) => file.kind === "cue")) {
      const names = new Map<string, FileRecord | undefined>();
      const staged = this.stagedFile(record.uploadId, cue);
      const content = cue.verified ? decodeCue(await fsp.readFile(staged)) : "";
      const folder = path.posix.dirname(cue.relativePath);
      for (const name of cueFileNames(content)) {
        const wanted = path.posix.normalize(folder === "." ? name : `${folder}/${name}`).toLowerCase();
        const stem = wanted.replace(/\.[^./]+$/, "");
        const audio =
          byPath.get(wanted) ??
          [...byPath.values()].find((file) => file.kind === "audio" && file.relativePath.toLowerCase().replace(/\.[^./]+$/, "") === stem);
        names.set(name, audio?.kind === "audio" ? audio : undefined);
        if (audio?.kind === "audio") cueOf.set(audio, cue);
      }
      cueAudio.set(cue, names);
    }

    const plans: Plan[] = [];
    const folders = new Map<string, string>();
    for (const file of files.filter((candidate) => candidate.kind === "audio")) {
      const current = await this.currentTags(record.uploadId, file);
      const write: Tags = {};
      const added: TagChange[] = [];
      const extension = extensionOf(file.relativePath);
      const writable = (WRITABLE_TAG_TYPES as readonly string[]).includes(extension);
      const fields: TagField[] = file.replaces ? [...REPLACEMENT_FIELDS, ...REPLAYGAIN_FIELDS] : [...TAG_FIELDS];
      for (const field of fields) {
        const wanted = text(file.metadata?.[field]);
        if (!wanted) continue;
        // a gain and its peak go together: a file with its own gain keeps both
        const pair = PEAK_OF_GAIN[field];
        const have = text(current.tags[field]) || (pair ? text(current.tags[pair]) : "");
        // a replacement takes the collection's details; an upload, and ReplayGain, fill only what is empty
        const takes = file.replaces && !REPLAYGAIN_FIELDS.includes(field);
        if (takes ? normaliseTag(field, have) === normaliseTag(field, wanted) : have) continue;
        write[field] = wanted;
        added.push({ field, value: wanted, ...(file.sources?.[field] ? { source: file.sources[field] } : {}) });
      }
      const tags = { ...current.tags, ...(writable ? write : {}) };
      const warnings: string[] = [];
      if (!writable && added.length) warnings.push("The server cannot write tags into this type of file.");
      let target: string;
      if (file.replaces) {
        const folder = path.posix.dirname(file.replaces);
        const stem = path.posix.basename(file.replaces, path.posix.extname(file.replaces));
        target = `${folder === "." ? "" : `${folder}/`}${stem}.${extension}`;
      } else {
        const inCue = cueOf.has(file);
        const pattern = inCue ? singleFilePattern : tracksPattern;
        const formatted = formatPath(pattern, schemeFields(tags, file, current.codec, current.bitrate, current.samplerate), extension);
        // a file of a cue sheet keeps its name, which the sheet uses: the pattern gives its folder
        const folder = path.posix.dirname(formatted.path);
        target = inCue ? `${folder === "." ? "" : `${folder}/`}${path.posix.basename(file.relativePath)}` : formatted.path;
        if (formatted.missing.length) {
          warnings.push(`No ${formatted.missing.join(", ")}: the path has _ where ${formatted.missing.length > 1 ? "they go" : "it goes"}.`);
        }
      }
      folders.set(path.posix.dirname(file.relativePath), path.posix.dirname(target));
      plans.push({ file, target, write: writable ? write : {}, added: writable ? added : [], warnings });
    }

    // a cue sheet's files stay together: all go in the folder of its first
    // file, as their tags may give each another one
    for (const names of cueAudio.values()) {
      const inSheet = [...names.values()]
        .map((audio) => plans.find((plan) => plan.file === audio))
        .filter((plan): plan is Plan => !!plan && !plan.file.replaces);
      const folder = inSheet[0] && path.posix.dirname(inSheet[0].target);
      if (folder === undefined) continue;
      for (const plan of inSheet) {
        plan.target = `${folder === "." ? "" : `${folder}/`}${path.posix.basename(plan.target)}`;
        folders.set(path.posix.dirname(plan.file.relativePath), folder);
      }
    }

    // a name that is taken gets ` (2)`: by another file of this upload, or in
    // the collection. Before the cue sheets, whose FILE lines follow.
    const taken = new Set<string>();
    for (const plan of plans) await this.claim(plan, taken, overwrite);

    // a cue sheet keeps its name, next to its audio files; its FILE lines name
    // them as saved, which only changes for a ` (2)` or another extension
    for (const [cue, names] of cueAudio) {
      const renamed = new Map<string, string>();
      let target: string | undefined;
      const warnings: string[] = [];
      for (const [name, audio] of names) {
        const audioPlan = plans.find((plan) => plan.file === audio);
        if (!audioPlan) {
          warnings.push(`${name} is not in this upload: the cue sheet still names it.`);
          continue;
        }
        renamed.set(name, path.posix.basename(audioPlan.target));
        target ??= `${path.posix.dirname(audioPlan.target)}/${path.posix.basename(cue.relativePath)}`;
      }
      if (!cue.verified) warnings.push("The cue sheet is not received yet.");
      target ??= `${folders.get(path.posix.dirname(cue.relativePath)) ?? "Uploads"}/${path.posix.basename(cue.relativePath)}`;
      plans.push({ file: cue, target, write: {}, added: [], warnings, cueNames: renamed });
    }

    // art: one cover per album folder, never over one that is there
    const covered = new Set<string>();
    const art = files
      .filter((file) => file.kind === "art")
      .sort((a, b) => artRank(a.relativePath) - artRank(b.relativePath));
    for (const file of art) {
      const folder = folders.get(path.posix.dirname(file.relativePath));
      const target = `${folder ?? "Uploads"}/cover.${extensionOf(file.relativePath).replace("jpeg", "jpg")}`;
      const skip = !folder || covered.has(folder) || (await this.hasCover(folder));
      if (folder) covered.add(folder);
      plans.push({
        file,
        target,
        write: {},
        added: [],
        warnings: skip ? ["The album folder has a cover already, which stays."] : [],
        skip,
      });
    }

    for (const plan of plans) {
      if (!plan.skip && plan.file.kind !== "audio") await this.claim(plan, taken, overwrite);
    }
    return plans;
  }

  /**
   * Gives a plan a name no other file has, ` (2)` and on; a replacement takes
   * its file's place. With overwrite, a name taken in the collection is taken
   * over: that file is retired, as a replaced one.
   */
  private async claim(plan: Plan, taken: Set<string>, overwrite: boolean) {
    const wanted = plan.target;
    if (!plan.file.replaces && !taken.has(wanted.toLowerCase()) && (await exists(await this.absolute(wanted)))) {
      plan.nameTaken = wanted;
      if (overwrite) {
        plan.overwrites = wanted;
        plan.warnings.push("Takes the place of the file with this name in your collection, which is kept for 30 days.");
        taken.add(wanted.toLowerCase());
        return;
      }
    }
    let target = wanted;
    let inCollection = false;
    for (let count = 2; ; count++) {
      const onDisk = !plan.file.replaces && (await exists(await this.absolute(target)));
      if (!taken.has(target.toLowerCase()) && !onDisk) break;
      inCollection ||= onDisk;
      target = numbered(wanted, count);
    }
    if (inCollection) {
      plan.warnings.push(`A file with this name is in your collection already: this one is saved as ${path.posix.basename(target)}.`);
    }
    plan.target = target;
    taken.add(target.toLowerCase());
  }

  private async hasCover(folder: string) {
    try {
      const entries = await fsp.readdir(path.join(this.musicRoot(), folder));
      return entries.some((entry) => /^(cover|folder|front)\.(jpe?g|png|webp)$/i.test(entry));
    } catch {
      return false;
    }
  }

  /** The absolute path of a target, which must stay inside the music folder. */
  private async absolute(target: string) {
    const root = await fsp.realpath(this.musicRoot());
    const absolute = path.resolve(root, ...target.split("/"));
    let existing = path.dirname(absolute);
    while (!(await exists(existing))) existing = path.dirname(existing);
    if (!isWithin(root, absolute) || !isWithin(root, await fsp.realpath(existing))) {
      throw new UploadError(400, "UPLOAD_INVALID", "A path leaves the music folder", { problems: [target] });
    }
    return absolute;
  }

  /** What a commit does. With `dryRun` it changes nothing. */
  commit(account: string, uploadId: string, dryRun: boolean, overwrite = false) {
    return this.exclusive(uploadId, async () => {
      const record = await this.owned(account, uploadId);
      if (!dryRun) {
        const missing = record.files.filter((file) => !file.exists && !file.verified);
        if (missing.length) {
          throw new UploadError(409, "UPLOAD_INCOMPLETE", "Not every file was received.", {
            files: missing.map((file) => file.fileId),
          });
        }
      }
      const plans = await this.plan(record, overwrite);
      for (const plan of plans) {
        if (plan.skip) continue;
        const absolute = await this.absolute(plan.target);
        if (!plan.file.replaces && !plan.overwrites && (await exists(absolute))) {
          if (!dryRun) {
            throw new UploadError(409, "UPLOAD_PATH_EXISTS", "A file exists at this path already.", { path: plan.target });
          }
          plan.warnings.push("A file exists at this path already: saving would stop here.");
        }
      }
      const result = {
        dryRun,
        files: plans.map(
          (plan): CommitFile => ({
            fileId: plan.file.fileId,
            relativePath: plan.file.relativePath,
            path: plan.target,
            ...(plan.file.replaces || plan.overwrites ? { replaces: plan.file.replaces ?? plan.overwrites } : {}),
            ...(plan.nameTaken ? { nameTaken: plan.nameTaken } : {}),
            tagsAdded: plan.added,
            warnings: plan.warnings,
          })
        ),
      };
      if (dryRun) return result;
      await this.apply(record, plans);
      return result;
    });
  }

  private progress(record: UploadRecord, progress: Omit<UploadProgress, "uploadId">) {
    this.options.onProgress?.(record.account, { uploadId: record.uploadId, ...progress });
  }

  private async apply(record: UploadRecord, plans: Plan[]) {
    const active = plans.filter((plan) => !plan.skip);
    try {
      const writing = active.filter((plan) => Object.keys(plan.write).length);
      for (const [index, plan] of writing.entries()) {
        this.progress(record, { phase: "writing-tags", done: index, total: writing.length });
        await writeTags(this.stagedFile(record.uploadId, plan.file), plan.write);
      }
      for (const plan of active.filter((candidate) => candidate.cueNames)) {
        await this.rewriteCue(record, plan, plans);
      }
      const moved: [string, string][] = [];
      for (const [index, plan] of active.entries()) {
        this.progress(record, { phase: "moving", done: index, total: active.length });
        const absolute = await this.absolute(plan.target);
        const replaced = plan.file.replaces ?? plan.overwrites;
        if (replaced) await this.retire(replaced);
        await moveNew(this.stagedFile(record.uploadId, plan.file), absolute);
        moved.push([plan.file.sha256, plan.target]);
      }
      await this.rememberHashes(moved);
      await fsp.rm(this.stagingDir(record.uploadId), { recursive: true, force: true });
      this.progress(record, { phase: "done", done: active.length, total: active.length });
      logger.info(`${forLog(record.account)} saved upload ${record.uploadId}: ${active.length} files`);
      // the files the server had are scanned too: a stopped scan may have missed them
      const hashes = await this.knownHashes();
      const had = record.files.filter((file) => file.exists).map((file) => file.replaces ?? hashes[file.sha256]);
      const folders = new Set(
        [...active.flatMap((plan) => [plan.target, ...(plan.file.replaces ? [plan.file.replaces] : [])]), ...had]
          .filter((file): file is string => !!file)
          .map((file) => path.posix.dirname(file))
      );
      await this.options.onCommitted?.([...folders]);
    } catch (error) {
      this.progress(record, { phase: "failed", message: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  /** The cue sheet's FILE lines name the files as saved; missing details are added. */
  private async rewriteCue(record: UploadRecord, plan: Plan, plans: Plan[]) {
    const staged = this.stagedFile(record.uploadId, plan.file);
    let content = decodeCue(await fsp.readFile(staged));
    for (const [from, to] of plan.cueNames ?? []) {
      content = content.replace(
        /^(\s*FILE\s+)(?:"[^"]*"|\S+)/gim,
        (line, start: string) => (cueFileNames(line)[0] === from ? `${start}"${to}"` : line)
      );
    }
    const audio = plans.find((candidate) => plan.cueNames && [...plan.cueNames.values()].includes(path.posix.basename(candidate.target)) && candidate.file.kind === "audio");
    const metadata = audio?.file.metadata ?? {};
    const head: string[] = [];
    const has = (pattern: RegExp) => pattern.test(content.split(/^\s*FILE\s/im)[0] ?? "");
    if (text(metadata.year) && !has(/^\s*REM\s+DATE\s/im)) head.push(`REM DATE ${text(metadata.year)}`);
    if (text(metadata.releaseMbid) && !has(/^\s*REM\s+MUSICBRAINZ_ALBUMID\s/im)) head.push(`REM MUSICBRAINZ_ALBUMID ${text(metadata.releaseMbid)}`);
    const performer = text(metadata.albumArtist) || text(metadata.artist);
    if (performer && !has(/^\s*PERFORMER\s/im)) head.push(`PERFORMER "${performer.replace(/"/g, "'")}"`);
    if (text(metadata.album) && !has(/^\s*TITLE\s/im)) head.push(`TITLE "${text(metadata.album).replace(/"/g, "'")}"`);
    if (head.length) content = `${head.join("\r\n")}\r\n${content}`;
    await fsp.writeFile(staged, content, "utf8");
  }

  /** Moves a replaced collection file out of the music folder, kept for 30 days. */
  private async retire(relative: string) {
    const file = await this.collectionFile(relative);
    if (!file) return;
    const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, "-");
    const target = path.join(this.root, "replaced", `${stamp}-${randomBytes(3).toString("hex")}`, ...file.relative.split("/"));
    await moveNew(file.real, target);
    logger.info(`Replaced ${forLog(file.relative)}; the old file is kept in ${forLog(path.relative(this.root, target))}`);
  }

  cancel(account: string, uploadId: string) {
    return this.exclusive(uploadId, async () => {
      await this.owned(account, uploadId);
      await fsp.rm(this.stagingDir(uploadId), { recursive: true, force: true });
    });
  }

  /** Removes uploads after 24 hours, and replaced files after 30 days. */
  async cleanup() {
    const now = this.now();
    for (const id of await fsp.readdir(path.join(this.root, "staging")).catch(() => [] as string[])) {
      const record = await this.load(id);
      if (!record || Date.parse(record.expiresAt) <= now) {
        await this.exclusive(id, () => fsp.rm(this.stagingDir(id), { recursive: true, force: true }));
      }
    }
    await this.removeReplaced(REPLACED_LIFETIME_MS);
  }

  /** The replaced collection files that are kept, oldest first. */
  async listReplaced(): Promise<ReplacedEntry[]> {
    const entries: ReplacedEntry[] = [];
    for (const id of await fsp.readdir(path.join(this.root, "replaced")).catch(() => [] as string[])) {
      const folder = path.join(this.root, "replaced", id);
      const stats = await fsp.stat(folder).catch(() => undefined);
      if (!stats?.isDirectory()) continue;
      const files: string[] = [];
      let size = 0;
      for (const entry of await fsp.readdir(folder, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const absolute = path.join(entry.parentPath, entry.name);
        files.push(path.relative(folder, absolute).split(path.sep).join("/"));
        size += (await fsp.stat(absolute).catch(() => undefined))?.size ?? 0;
      }
      entries.push({ id, replacedAt: new Date(stats.mtimeMs).toISOString(), ageMs: this.now() - stats.mtimeMs, files, size });
    }
    return entries.sort((a, b) => b.ageMs - a.ageMs);
  }

  /** Removes the replaced files kept for longer than `olderThanMs`; 0 removes them all. */
  async removeReplaced(olderThanMs = 0): Promise<ReplacedEntry[]> {
    const removed: ReplacedEntry[] = [];
    for (const entry of await this.listReplaced()) {
      if (entry.ageMs < olderThanMs) continue;
      await fsp.rm(path.join(this.root, "replaced", entry.id), { recursive: true, force: true });
      removed.push(entry);
    }
    return removed;
  }
}

export interface ReplacedEntry {
  /** The folder in `replaced/` that holds the files. */
  id: string;
  replacedAt: string;
  ageMs: number;
  /** Paths as they were in the music folder. */
  files: string[];
  size: number;
}

const artRank = (file: string) => {
  const name = path.posix.basename(file).toLowerCase();
  const order = ["cover", "folder", "front"];
  const index = order.findIndex((prefix) => name.startsWith(`${prefix}.`));
  return index === -1 ? order.length : index;
};

const normaliseTag = (field: TagField, value: string) => {
  if (!value) return "";
  if (field === "disc" || field === "track" || field === "totalDiscs" || field === "totalTracks") return String(parseInt(value, 10));
  return value;
};

let defaultStore: UploadStore | undefined;

export function defaultUploadsRoot() {
  return process.env.UPLOADS_DIR || path.resolve("./public/data/secure/uploads");
}

export function setUploadStore(store: UploadStore | undefined) {
  defaultStore = store;
}

export function getUploadStore(options?: Partial<UploadStoreOptions>) {
  defaultStore ??= new UploadStore(defaultUploadsRoot(), {
    musicRoot: () => process.env.MUSICPATH,
    maxFileSize: Number(process.env.UPLOAD_MAX_FILE_SIZE) || undefined,
    ...options,
  });
  return defaultStore;
}
