import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { readTags } from "../../src/modules/tags.ts";
import { UploadError, UploadStore, type UploadFileRequest, type UploadProgress } from "../../src/modules/uploads.ts";

const scratch = mkdtempSync(path.join(os.tmpdir(), "mp3stream-uploads-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

let music: string;
let data: string;
let store: UploadStore;
let progress: UploadProgress[];
let committed: string[][];
let clock: number;

beforeEach(() => {
  const run = mkdtempSync(path.join(scratch, "run-"));
  music = path.join(run, "music");
  data = path.join(run, "uploads");
  mkdirSync(music);
  progress = [];
  committed = [];
  clock = Date.parse("2026-12-15T12:00:00Z");
  store = new UploadStore(data, {
    musicRoot: () => music,
    maxFileSize: 10_000_000,
    now: () => clock,
    onProgress: (_account, event) => progress.push(event),
    onCommitted: (folders) => {
      committed.push(folders);
    },
  });
});

/** A FLAC file without audio: STREAMINFO for its length, and tags. */
const flac = (tags: Record<string, string> = {}, seconds = 10) => {
  const info = Buffer.alloc(34);
  info.writeUInt16BE(4096, 0);
  info.writeUInt16BE(4096, 2);
  const packed = (44100n << 44n) | (1n << 41n) | (15n << 36n) | BigInt(44100 * seconds);
  info.writeBigUInt64BE(packed, 10);
  const blocks: Buffer[] = [Buffer.from("fLaC")];
  const entries = Object.entries(tags).map(([key, value]) => Buffer.from(`${key}=${value}`));
  const vendor = Buffer.from("test");
  const comment = Buffer.concat([
    Buffer.from(Uint32Array.of(vendor.length).buffer),
    vendor,
    Buffer.from(Uint32Array.of(entries.length).buffer),
    ...entries.flatMap((entry) => [Buffer.from(Uint32Array.of(entry.length).buffer), entry]),
  ]);
  const header = (type: number, length: number, last: boolean) =>
    Buffer.from([(last ? 0x80 : 0) | type, (length >> 16) & 0xff, (length >> 8) & 0xff, length & 0xff]);
  blocks.push(header(0, info.length, false), info, header(4, comment.length, true), comment);
  return Buffer.concat(blocks);
};

const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

const request = (relativePath: string, bytes: Buffer | string, extra: Partial<UploadFileRequest> = {}): UploadFileRequest => ({
  relativePath,
  kind: relativePath.endsWith(".cue") ? "cue" : /\.(jpe?g|png)$/.test(relativePath) ? "art" : "audio",
  size: Buffer.byteLength(bytes),
  sha256: sha(bytes),
  ...extra,
});

const body = (bytes: Buffer | string) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(Buffer.from(bytes)));
      controller.close();
    },
  });

const rejects = async (work: Promise<unknown>, status: number, code: string) => {
  await assert.rejects(work, (error: unknown) => {
    assert.ok(error instanceof UploadError, String(error));
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    return true;
  });
};

/** Starts an upload and sends every file whole. */
const uploaded = async (files: [string, Buffer | string, Partial<UploadFileRequest>?][]) => {
  const upload = await store.create("ann", files.map(([name, bytes, extra]) => request(name, bytes, extra)));
  for (const [index, [, bytes]] of files.entries()) {
    const file = upload.files[index]!;
    if (!file.exists) await store.receive("ann", upload.uploadId, file.fileId, body(bytes));
  }
  return upload;
};

const windowpane = {
  title: "Windowpane",
  artist: "Opeth",
  albumArtist: "Opeth",
  album: "Damnation",
  year: "2003",
  track: 1,
  totalTracks: 8,
  disc: 1,
  totalDiscs: 1,
  releaseMbid: "release-id",
};

test("an upload is checked before anything is stored", async () => {
  await rejects(store.create("ann", [request("../escape.flac", "x")]), 400, "UPLOAD_INVALID");
  await rejects(store.create("ann", [request("C:/music/a.flac", "x")]), 400, "UPLOAD_INVALID");
  await rejects(store.create("ann", [request("a.wma", "x")]), 415, "UPLOAD_UNSUPPORTED_TYPE");
  await rejects(store.create("ann", [{ ...request("a.flac", "x"), size: 20_000_000 }]), 413, "UPLOAD_TOO_LARGE");
  await rejects(
    store.create("ann", [request("a.flac", "x", { replaces: "not/in/collection.mp3" })]),
    400,
    "UPLOAD_INVALID"
  );
});

test("bytes resume from where they stopped, and are checked when all are in", async () => {
  const bytes = flac({ TITLE: "x" });
  const upload = await store.create("ann", [request("a/1.flac", bytes)]);
  const { uploadId } = upload;
  const half = Math.floor(bytes.length / 2);
  await store.receive("ann", uploadId, "f1", body(bytes.subarray(0, half)), `bytes 0-${half - 1}/${bytes.length}`);
  assert.equal(await store.offset("ann", uploadId, "f1"), half);
  await rejects(
    store.receive("ann", uploadId, "f1", body(bytes.subarray(0, 10)), `bytes 0-9/${bytes.length}`),
    409,
    "UPLOAD_OFFSET_MISMATCH"
  );
  const status = await store.receive(
    "ann",
    uploadId,
    "f1",
    body(bytes.subarray(half)),
    `bytes ${half}-${bytes.length - 1}/${bytes.length}`
  );
  assert.equal(status.received, bytes.length);
  await rejects(store.offset("bob", uploadId, "f1"), 403, "UPLOAD_FORBIDDEN");
});

test("a damaged file or one that is not its type starts over", async () => {
  const bytes = flac();
  const damaged = await store.create("ann", [request("a.flac", bytes)]);
  const broken = Buffer.from(bytes);
  broken[broken.length - 1] = (broken[broken.length - 1] ?? 0) ^ 1;
  await rejects(store.receive("ann", damaged.uploadId, "f1", body(broken)), 422, "UPLOAD_HASH_MISMATCH");
  assert.equal(await store.offset("ann", damaged.uploadId, "f1"), 0);

  const notFlac = Buffer.from("this is not audio at all");
  const fake = await store.create("ann", [request("b.flac", notFlac)]);
  await rejects(store.receive("ann", fake.uploadId, "f1", body(notFlac)), 415, "UPLOAD_UNSUPPORTED_TYPE");
});

test("a dry run shows paths and the tags that will be added, and changes nothing", async () => {
  const bytes = flac({ TITLE: "Windowpane (my edit)", ARTIST: "Opeth" });
  const upload = await uploaded([
    ["Damnation/01.flac", bytes, { metadata: windowpane, sources: { title: "tag", year: "musicbrainz" } }],
  ]);
  const preview = await store.commit("ann", upload.uploadId, true);
  assert.equal(preview.files[0]!.path, "Opeth/Opeth - Damnation/Opeth - Damnation - 01 - Windowpane (my edit).flac");
  const added = Object.fromEntries(preview.files[0]!.tagsAdded.map((change) => [change.field, change.value]));
  // the file's own title and artist stay
  assert.equal(added.title, undefined);
  assert.equal(added.artist, undefined);
  assert.equal(added.album, "Damnation");
  assert.equal(preview.files[0]!.tagsAdded.find((change) => change.field === "year")?.source, "musicbrainz");
  assert.deepEqual(readdirSync(music), []);
});

test("a commit writes the tags, moves the files in and rescans", async () => {
  const bytes = flac({ TITLE: "Windowpane" });
  const cover = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16)]);
  const upload = await uploaded([
    ["Damnation/01.flac", bytes, { metadata: windowpane }],
    ["Damnation/folder.jpg", cover],
  ]);
  const result = await store.commit("ann", upload.uploadId, false);
  const saved = path.join(music, ...result.files[0]!.path.split("/"));
  const { tags } = await readTags(saved);
  assert.equal(tags.albumArtist, "Opeth");
  assert.equal(tags.album, "Damnation");
  assert.equal(tags.totalDiscs, "1");
  assert.equal(result.files[1]!.path, "Opeth/Opeth - Damnation/cover.jpg");
  assert.ok(existsSync(path.join(music, "Opeth", "Opeth - Damnation", "cover.jpg")));
  // only the album's folder is scanned again
  assert.deepEqual(committed, [["Opeth/Opeth - Damnation"]]);
  assert.deepEqual(progress.at(-1), { uploadId: upload.uploadId, phase: "done", done: 2, total: 2 });
  await rejects(store.offset("ann", upload.uploadId, "f1"), 404, "UPLOAD_NOT_FOUND");

  // the same file again is known by the hash of the original
  const again = await store.create("ann", [request("elsewhere/01.flac", bytes)]);
  assert.equal(again.files[0]!.exists, true);
  // committing it moves nothing, but scans its folder again: a stopped scan may have missed it
  await store.commit("ann", again.uploadId, false);
  assert.deepEqual(committed.at(-1), ["Opeth/Opeth - Damnation"]);

  // asked to, the server takes it again
  const resend = await store.create("ann", [request("elsewhere/01.flac", bytes)], { sendAll: true });
  assert.equal(resend.files[0]!.exists, false);
  await store.cancel("ann", resend.uploadId);

  // once it is gone from the collection, it is sent again
  rmSync(saved);
  const gone = await store.create("ann", [request("elsewhere/01.flac", bytes)]);
  assert.equal(gone.files[0]!.exists, false);
});

test("measured ReplayGain is written with its peaks; a file keeps its own gain and peak", async () => {
  const measured = { ...windowpane, trackGain: -6.5234, trackPeak: 0.98765432, albumGain: -7.1, albumPeak: 0.999 };
  const sources = { trackGain: "calculated", trackPeak: "calculated", albumGain: "calculated", albumPeak: "calculated" } as const;
  const upload = await uploaded([
    ["a/01.flac", flac({ TITLE: "Windowpane" }), { metadata: measured, sources }],
    ["a/02.flac", flac({ TITLE: "In My Time of Need", REPLAYGAIN_TRACK_GAIN: "-5.00 dB" }), { metadata: { ...measured, title: "In My Time of Need", track: 2 }, sources }],
  ]);
  const result = await store.commit("ann", upload.uploadId, false);
  const first = await readTags(path.join(music, ...result.files[0]!.path.split("/")));
  assert.equal(first.tags.trackGain, "-6.52 dB");
  assert.equal(first.tags.trackPeak, "0.987654");
  assert.equal(first.tags.albumGain, "-7.10 dB");
  assert.equal(first.tags.albumPeak, "0.999000");
  assert.equal(result.files[0]!.tagsAdded.find((change) => change.field === "trackGain")?.source, "calculated");
  const second = await readTags(path.join(music, ...result.files[1]!.path.split("/")));
  assert.equal(second.tags.trackGain, "-5.00 dB");
  assert.equal(second.tags.trackPeak, undefined);
  assert.equal(second.tags.albumGain, "-7.10 dB");
});

test("the server never overwrites a file: a taken name gets (2)", async () => {
  const target = path.join(music, "Opeth", "Opeth - Damnation");
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, "Opeth - Damnation - 01 - Windowpane.flac"), "old");
  writeFileSync(path.join(target, "cover.png"), "old cover");
  const upload = await uploaded([
    ["a/01.flac", flac({ TITLE: "Windowpane" }), { metadata: windowpane }],
    ["a/cover.jpg", Buffer.from([0xff, 0xd8, 0xff, 0])],
  ]);
  const preview = await store.commit("ann", upload.uploadId, true);
  assert.equal(preview.files[0]!.path, "Opeth/Opeth - Damnation/Opeth - Damnation - 01 - Windowpane (2).flac");
  assert.match(preview.files[0]!.warnings.join(), /in your collection already/);
  assert.match(preview.files[1]!.warnings.join(), /cover already/);
  // another copy of a collection track goes next to it
  await store.commit("ann", upload.uploadId, false);
  assert.equal(readFileSync(path.join(target, "Opeth - Damnation - 01 - Windowpane.flac"), "utf8"), "old");
  assert.ok(existsSync(path.join(target, "Opeth - Damnation - 01 - Windowpane (2).flac")));
});

test("with overwrite, a taken name is taken over and the old file is kept", async () => {
  const target = path.join(music, "Opeth", "Opeth - Damnation");
  mkdirSync(target, { recursive: true });
  const name = "Opeth - Damnation - 01 - Windowpane.flac";
  writeFileSync(path.join(target, name), "old");
  const upload = await uploaded([["a/01.flac", flac({ TITLE: "Windowpane" }), { metadata: windowpane }]]);
  const keep = await store.commit("ann", upload.uploadId, true);
  assert.equal(keep.files[0]!.nameTaken, `Opeth/Opeth - Damnation/${name}`);
  assert.equal(keep.files[0]!.replaces, undefined);
  const preview = await store.commit("ann", upload.uploadId, true, true);
  assert.equal(preview.files[0]!.path, `Opeth/Opeth - Damnation/${name}`);
  assert.equal(preview.files[0]!.replaces, `Opeth/Opeth - Damnation/${name}`);
  assert.match(preview.files[0]!.warnings.join(), /kept for 30 days/);
  assert.equal(readFileSync(path.join(target, name), "utf8"), "old");

  await store.commit("ann", upload.uploadId, false, true);
  assert.deepEqual(readdirSync(target), [name]);
  assert.notEqual(readFileSync(path.join(target, name), "utf8"), "old");
  const replaced = readdirSync(path.join(data, "replaced"));
  assert.equal(readFileSync(path.join(data, "replaced", replaced[0]!, "Opeth", "Opeth - Damnation", name), "utf8"), "old");
});

test("a cue sheet names its file as saved when that file's name is taken", async () => {
  const folder = path.join(music, "Ulver", "Ulver - Shadows");
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, "Album.flac"), "old");
  const cue = 'FILE "Album.flac" WAVE\r\n  TRACK 01 AUDIO\r\n    TITLE "One"\r\n    INDEX 01 00:00:00\r\n';
  const upload = await uploaded([
    ["A/Album.flac", flac({}, 120), { metadata: { album: "Shadows", albumArtist: "Ulver" } }],
    ["A/Album.cue", cue],
  ]);
  const result = await store.commit("ann", upload.uploadId, false);
  assert.deepEqual(
    result.files.map((file) => file.path),
    ["Ulver/Ulver - Shadows/Album (2).flac", "Ulver/Ulver - Shadows/Album.cue"]
  );
  assert.match(readFileSync(path.join(folder, "Album.cue"), "utf8"), /^FILE "Album \(2\).flac" WAVE/m);
});

test("the files of a cue sheet keep their names: the scheme gives their folder", async () => {
  const name = "Ayreon - The Theory Of Everything";
  const cue = [
    `FILE "${name} - SideA.flac" WAVE`,
    '  TRACK 01 AUDIO',
    '    TITLE "Prologue: The Blackboard"',
    "    INDEX 01 00:00:00",
    `FILE "${name} - SideB.flac" WAVE`,
    '  TRACK 02 AUDIO',
    '    TITLE "The Theory of Everything Part 1"',
    "    INDEX 01 00:00:00",
    "",
  ].join("\r\n");
  const metadata = { album: "The Theory Of Everything", albumArtist: "Ayreon" };
  const upload = await uploaded([
    [`${name}/${name} - SideA.flac`, flac({}, 120), { metadata }],
    [`${name}/${name} - SideB.flac`, flac({}, 121), { metadata }],
    [`${name}/${name}.cue`, cue],
  ]);
  const result = await store.commit("ann", upload.uploadId, false);
  assert.deepEqual(
    result.files.map((file) => file.path),
    [`Ayreon/${name}/${name} - SideA.flac`, `Ayreon/${name}/${name} - SideB.flac`, `Ayreon/${name}/${name}.cue`]
  );
  const saved = readFileSync(path.join(music, "Ayreon", name, `${name}.cue`), "utf8");
  assert.match(saved, new RegExp(`^FILE "${name} - SideA.flac" WAVE`, "m"));
  assert.match(saved, new RegExp(`^FILE "${name} - SideB.flac" WAVE`, "m"));
});

test("the files of a cue sheet stay in one folder, also when their tags differ", async () => {
  const cue = 'FILE "One.flac" WAVE\r\n  TRACK 01 AUDIO\r\n    INDEX 01 00:00:00\r\nFILE "Two.flac" WAVE\r\n  TRACK 02 AUDIO\r\n    INDEX 01 00:00:00\r\n';
  const upload = await uploaded([
    ["A/One.flac", flac({}, 120), { metadata: { album: "Shadows", albumArtist: "Ulver" } }],
    ["A/Two.flac", flac({}, 121), { metadata: { album: "Shadows", albumArtist: "Ulver Live" } }],
    ["A/Album.cue", cue],
  ]);
  const result = await store.commit("ann", upload.uploadId, false);
  assert.deepEqual(
    result.files.map((file) => file.path),
    ["Ulver/Ulver - Shadows/One.flac", "Ulver/Ulver - Shadows/Two.flac", "Ulver/Ulver - Shadows/Album.cue"]
  );
  const saved = readFileSync(path.join(music, "Ulver", "Ulver - Shadows", "Album.cue"), "utf8");
  assert.match(saved, /^FILE "One.flac" WAVE/m);
  assert.match(saved, /^FILE "Two.flac" WAVE/m);
});

test("a UTF-16 cue sheet claims its file", async () => {
  const cue = 'FILE "Album.flac" WAVE\r\n  TRACK 01 AUDIO\r\n    TITLE "Café"\r\n    INDEX 01 00:00:00\r\n';
  const upload = await uploaded([
    ["A/Album.flac", flac({}, 120), { metadata: { album: "Shadows", albumArtist: "Ulver" } }],
    ["A/Album.cue", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(cue, "utf16le")])],
  ]);
  const result = await store.commit("ann", upload.uploadId, false);
  assert.deepEqual(
    result.files.map((file) => file.path),
    ["Ulver/Ulver - Shadows/Album.flac", "Ulver/Ulver - Shadows/Album.cue"]
  );
  const saved = readFileSync(path.join(music, "Ulver", "Ulver - Shadows", "Album.cue"), "utf8");
  assert.match(saved, /^FILE "Album.flac" WAVE/m);
  assert.match(saved, /TITLE "Café"/);
});

test("two files with the same path get (2)", async () => {
  const upload = await uploaded([
    ["a/1.flac", flac({ TITLE: "Same", ALBUM: "A", ARTIST: "X", TRACKNUMBER: "1" })],
    ["b/1.flac", flac({ TITLE: "Same", ALBUM: "A", ARTIST: "X", TRACKNUMBER: "1" }, 11)],
  ]);
  const preview = await store.commit("ann", upload.uploadId, true);
  assert.deepEqual(
    preview.files.map((file) => file.path),
    ["X/X - A/X - A - 01 - Same.flac", "X/X - A/X - A - 01 - Same (2).flac"]
  );
});

test("a replacement takes the old file's place and details, and keeps the old file", async () => {
  const folder = path.join(music, "Opeth", "Damnation");
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, "01 - Windowpane.mp3"), "old mp3");
  const bytes = flac({ TITLE: "windowpane (remaster)", REPLAYGAIN_TRACK_GAIN: "-6.00 dB" });
  const upload = await uploaded([
    ["drop/01.flac", bytes, { metadata: windowpane, replaces: "Opeth/Damnation/01 - Windowpane.mp3" }],
  ]);
  const result = await store.commit("ann", upload.uploadId, false);
  assert.equal(result.files[0]!.path, "Opeth/Damnation/01 - Windowpane.flac");
  assert.equal(result.files[0]!.replaces, "Opeth/Damnation/01 - Windowpane.mp3");
  assert.deepEqual(committed, [["Opeth/Damnation"]]);
  assert.deepEqual(readdirSync(folder), ["01 - Windowpane.flac"]);
  const { tags } = await readTags(path.join(folder, "01 - Windowpane.flac"));
  assert.equal(tags.title, "Windowpane");
  assert.equal(tags.trackGain, "-6.00 dB");
  const replaced = readdirSync(path.join(data, "replaced"));
  assert.equal(replaced.length, 1);
  assert.equal(readFileSync(path.join(data, "replaced", replaced[0]!, "Opeth", "Damnation", "01 - Windowpane.mp3"), "utf8"), "old mp3");

  // the same file is nothing to replace
  writeFileSync(path.join(folder, "02.flac"), bytes);
  const same = await store.create("ann", [request("drop/02.flac", bytes, { replaces: "Opeth/Damnation/02.flac" })]);
  assert.equal(same.files[0]!.exists, true);
});

test("a replacement fills measured ReplayGain only where the file has none", async () => {
  const folder = path.join(music, "Opeth", "Damnation");
  mkdirSync(folder, { recursive: true });
  const original = flac({ TITLE: "Windowpane" });
  writeFileSync(path.join(folder, "01.flac"), original);
  writeFileSync(path.join(folder, "02.flac"), flac({ TITLE: "In My Time of Need", REPLAYGAIN_TRACK_GAIN: "-5.00 dB" }));
  const measured = { trackGain: -6.5234, trackPeak: 0.98765432, albumGain: -7.1, albumPeak: 0.999 };
  const sources = { trackGain: "calculated", trackPeak: "calculated", albumGain: "calculated", albumPeak: "calculated" } as const;
  // the collection's own files, sent again: the same bytes are sent when asked
  const files = [
    request("Opeth/Damnation/01.flac", original, { metadata: { ...windowpane, ...measured }, sources, replaces: "Opeth/Damnation/01.flac" }),
    request("Opeth/Damnation/02.flac", readFileSync(path.join(folder, "02.flac")), {
      metadata: { ...windowpane, title: "In My Time of Need", track: 2, ...measured },
      sources,
      replaces: "Opeth/Damnation/02.flac",
    }),
  ];
  assert.equal((await store.create("ann", files)).files[0]!.exists, true, "nothing to send unless asked");
  const upload = await store.create("ann", files, { sendAll: true });
  for (const [index, file] of upload.files.entries()) {
    assert.equal(file.exists, false);
    await store.receive("ann", upload.uploadId, file.fileId, body(readFileSync(path.join(folder, index ? "02.flac" : "01.flac"))));
  }
  const result = await store.commit("ann", upload.uploadId, false);
  assert.deepEqual(result.files.map((file) => file.path), ["Opeth/Damnation/01.flac", "Opeth/Damnation/02.flac"]);
  assert.deepEqual(readdirSync(folder).sort(), ["01.flac", "02.flac"]);

  const first = (await readTags(path.join(folder, "01.flac"))).tags;
  assert.equal(first.title, "Windowpane");
  assert.equal(first.trackGain, "-6.52 dB");
  assert.equal(first.trackPeak, "0.987654");
  assert.equal(first.albumGain, "-7.10 dB");
  assert.equal(first.albumPeak, "0.999000");
  assert.equal(result.files[0]!.tagsAdded.find((change) => change.field === "trackGain")?.source, "calculated");

  // its own track gain stays, with no peak; the album's is filled
  const second = (await readTags(path.join(folder, "02.flac"))).tags;
  assert.equal(second.trackGain, "-5.00 dB");
  assert.equal(second.trackPeak, undefined);
  assert.equal(second.albumGain, "-7.10 dB");

  // both files as they were are kept for 30 days
  const replaced = readdirSync(path.join(data, "replaced"));
  assert.equal(replaced.length, 2);
  assert.ok(
    replaced.some((entry) => {
      const kept = path.join(data, "replaced", entry, "Opeth", "Damnation", "01.flac");
      return existsSync(kept) && readFileSync(kept).equals(original);
    })
  );
});

test("a cue sheet goes next to its audio file, and names it as saved", async () => {
  const cue = 'FILE "Album.wav" WAVE\r\n  TRACK 01 AUDIO\r\n    TITLE "One"\r\n    INDEX 01 00:00:00\r\n';
  const upload = await uploaded([
    ["A/Album.flac", flac({}, 120), { metadata: { album: "Shadows", albumArtist: "Ulver", year: "2007" } }],
    ["A/Album.cue", cue],
  ]);
  const result = await store.commit("ann", upload.uploadId, false);
  assert.deepEqual(
    result.files.map((file) => file.path),
    ["Ulver/Ulver - Shadows/Album.flac", "Ulver/Ulver - Shadows/Album.cue"]
  );
  const saved = readFileSync(path.join(music, "Ulver", "Ulver - Shadows", "Album.cue"), "utf8");
  // the sheet said .wav: it names the file that is there
  assert.match(saved, /^FILE "Album.flac" WAVE/m);
  assert.match(saved, /^REM DATE 2007/m);
  assert.match(saved, /^PERFORMER "Ulver"/m);
  assert.match(saved, /^TITLE "Shadows"/m);
});

test("uploads that are not committed go after a day, replaced files after 30 days", async () => {
  const upload = await store.create("ann", [request("a.flac", flac())]);
  assert.equal((await store.list("ann")).length, 1);
  assert.equal((await store.list("bob")).length, 0);
  clock += 25 * 60 * 60 * 1000;
  await store.cleanup();
  assert.equal(existsSync(path.join(data, "staging", upload.uploadId)), false);

  const cancelled = await store.create("ann", [request("b.flac", flac())]);
  await rejects(store.cancel("bob", cancelled.uploadId), 403, "UPLOAD_FORBIDDEN");
  await store.cancel("ann", cancelled.uploadId);
  assert.equal(existsSync(path.join(data, "staging", cancelled.uploadId)), false);
});

test("replaced files are listed, and removed by age or all at once", async () => {
  const keep = (id: string, file: string, content: string, daysAgo: number) => {
    const folder = path.join(data, "replaced", id);
    mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
    writeFileSync(path.join(folder, file), content);
    const when = new Date(clock - daysAgo * 24 * 60 * 60 * 1000);
    utimesSync(folder, when, when);
  };
  assert.deepEqual(await store.listReplaced(), []);
  keep("new", "Opeth/Damnation/01.mp3", "12345", 2);
  keep("old", "Opeth/Blackwater Park/01.flac", "1234567890", 20);

  const listed = await store.listReplaced();
  assert.deepEqual(listed.map((entry) => [entry.id, entry.files, entry.size]), [
    ["old", ["Opeth/Blackwater Park/01.flac"], 10],
    ["new", ["Opeth/Damnation/01.mp3"], 5],
  ]);

  assert.deepEqual((await store.removeReplaced(10 * 24 * 60 * 60 * 1000)).map((entry) => entry.id), ["old"]);
  assert.deepEqual(readdirSync(path.join(data, "replaced")), ["new"]);
  await store.cleanup();
  assert.deepEqual(readdirSync(path.join(data, "replaced")), ["new"]);
  assert.deepEqual((await store.removeReplaced()).map((entry) => entry.id), ["new"]);
  assert.deepEqual(readdirSync(path.join(data, "replaced")), []);
});

test("the naming scheme is checked before it is saved", async () => {
  const defaults = await store.namingScheme();
  assert.equal(defaults.tracks, defaults.defaults.tracks);
  await rejects(store.setNamingScheme({ tracks: "$nope(%title%)", singleFile: "%album%" }), 400, "UPLOAD_INVALID");
  const saved = await store.setNamingScheme({ tracks: "%artist%/%title%", singleFile: "%album%", saveOnlineArt: true });
  assert.equal(saved.tracks, "%artist%/%title%");
  assert.equal(saved.saveOnlineArt, true);
  const upload = await uploaded([["x.flac", flac({ ARTIST: "A", TITLE: "B" })]]);
  assert.equal((await store.commit("ann", upload.uploadId, true)).files[0]!.path, "A/B.flac");
});
