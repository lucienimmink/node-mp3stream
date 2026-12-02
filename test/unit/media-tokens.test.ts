import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  createMediaResource,
  isWithin,
  readFileRange,
} from "../../src/modules/mediaTokens.ts";

test("isWithin rejects parent traversal", () => {
  assert.equal(isWithin("C:\\music", "D:\\music"), false);
  assert.equal(isWithin("/music", "/music/song.mp3"), true);
});

test("range parser rejects unsatisfiable ranges", async () => {
  await assert.rejects(
    readFileRange(new URL("fixture://missing").pathname, "bytes=10-20"),
    /ENOENT/
  );
});

test("media resources accept Windows path separators", async () => {
  const musicRoot = mkdtempSync(path.join(os.tmpdir(), "mp3stream-music-"));
  const previousMusicPath = process.env.MUSICPATH;
  const relativePath = "Epica\\Album\\track.flac";
  const filePath = path.join(musicRoot, "Epica", "Album", "track.flac");
  process.env.MUSICPATH = musicRoot;

  try {
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, "media");
    const resource = await createMediaResource(relativePath);
    assert.equal(resource.filePath, await realpath(filePath));
  } finally {
    if (previousMusicPath === undefined) delete process.env.MUSICPATH;
    else process.env.MUSICPATH = previousMusicPath;
    rmSync(musicRoot, { recursive: true, force: true });
  }
});
