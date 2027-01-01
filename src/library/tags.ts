import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

/** The details the server reads and writes, by the names of `UploadMetadata`. */
export const TAG_FIELDS = [
  "title",
  "artist",
  "albumArtist",
  "album",
  "year",
  "genre",
  "disc",
  "totalDiscs",
  "track",
  "totalTracks",
  "releaseMbid",
  "artistMbid",
  "recordingMbid",
  "trackGain",
  "albumGain",
  "trackPeak",
  "albumPeak",
] as const;
export type TagField = (typeof TAG_FIELDS)[number];
export type Tags = Partial<Record<TagField, string>>;

export interface FileTags {
  tags: Tags;
  codec: string;
  bitrate: number | null;
  samplerate: number | null;
  /** In seconds. */
  length: number | null;
}

/** The types whose tags the server writes: the ones the scanner reads. */
export const WRITABLE_TAG_TYPES = ["mp3", "flac", "m4a", "ogg"] as const;

const script = path.join(import.meta.dirname, "tags.py");

const python = () =>
  process.env.PYTHON_EXECUTABLE || (process.platform === "win32" ? "python" : "python3");

export class TagError extends Error {}

const run = async (args: string[], input?: string): Promise<FileTags> => {
  const running = promisify(execFile)(python(), [script, ...args], {
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
    timeout: 60_000,
  });
  if (input !== undefined) running.child.stdin?.end(input);
  // when it fails, what it wrote says why
  const { stdout, message } = await running.then(
    ({ stdout }) => ({ stdout, message: undefined }),
    (error: Error & { stdout?: string }) => ({ stdout: error.stdout ?? "", message: error.message })
  );
  let parsed: (FileTags & { error?: string }) | undefined;
  try {
    parsed = JSON.parse(stdout) as FileTags & { error?: string };
  } catch {
    parsed = undefined;
  }
  if (parsed?.error) throw new TagError(parsed.error);
  if (message !== undefined || !parsed) throw new TagError(message ?? "The tags could not be read");
  return parsed;
};

/** The tags of a file, as the library scanner will read them. */
export const readTags = (file: string) => run(["read", path.resolve(file)]);

/**
 * Writes tags, then reads the file again: every value written must read
 * back the same, or the scan would not see it.
 */
export const writeTags = async (file: string, values: Tags): Promise<FileTags> => {
  const written = await run(["write", path.resolve(file)], JSON.stringify({ set: values }));
  const again = await readTags(file);
  const wrong = (Object.keys(values) as TagField[]).filter(
    (field) => normalise(field, again.tags[field]) !== normalise(field, values[field])
  );
  if (wrong.length) {
    throw new TagError(`These tags did not read back as written: ${wrong.join(", ")}`);
  }
  return written;
};

/** Gains and peaks as written, the rest as trimmed text: `-7.5` is `-7.50 dB`. */
const normalise = (field: TagField, value: string | undefined) => {
  if (value === undefined) return "";
  if (field === "trackGain" || field === "albumGain") return parseFloat(value).toFixed(2);
  if (field === "trackPeak" || field === "albumPeak") return parseFloat(value).toFixed(6);
  if (field === "disc" || field === "track" || field === "totalDiscs" || field === "totalTracks") {
    return String(parseInt(value, 10));
  }
  return value.trim();
};
