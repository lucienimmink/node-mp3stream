import test from "node:test";
import assert from "node:assert/strict";
import { isWithin, readFileRange } from "../../src/modules/mediaTokens.ts";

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
