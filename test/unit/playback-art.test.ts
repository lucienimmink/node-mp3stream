import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { didlLite } from "../../src/modules/playback/dlna.ts";
import { albumArtUrl } from "../../src/modules/playback/service.ts";

test("the album's art is found in the cache by its MusicBrainz ID, else its key", async (t) => {
  const cache = mkdtempSync(path.join(os.tmpdir(), "mp3stream-art-"));
  const previous = process.env.RENDERER_BASE_URL;
  process.env.RENDERER_BASE_URL = "http://192.168.1.17:16882";
  t.after(() => {
    rmSync(cache, { recursive: true, force: true });
    if (previous === undefined) delete process.env.RENDERER_BASE_URL;
    else process.env.RENDERER_BASE_URL = previous;
  });
  writeFileSync(path.join(cache, "8f2b7a4e-1c3d-4e5f-9a0b-1c2d3e4f5a6b.jpg"), "art");
  writeFileSync(path.join(cache, "3f9a1c0d7e2b4a65 cover.png"), "art");

  assert.equal(
    await albumArtUrl({ albumMbid: "8f2b7a4e-1c3d-4e5f-9a0b-1c2d3e4f5a6b", albumKey: "3f9a1c0d7e2b4a65" }, cache),
    "http://192.168.1.17:16882/data/cache/8f2b7a4e-1c3d-4e5f-9a0b-1c2d3e4f5a6b.jpg",
  );
  // no art by its ID: by its key, with the name made safe for a URL
  assert.equal(
    await albumArtUrl({ albumMbid: "00000000-0000-0000-0000-000000000000", albumKey: "3f9a1c0d7e2b4a65" }, cache),
    "http://192.168.1.17:16882/data/cache/3f9a1c0d7e2b4a65%20cover.png",
  );
  assert.equal(await albumArtUrl({ albumKey: "ffffffffffffffff" }, cache), undefined);
  assert.equal(await albumArtUrl({}, cache), undefined);
});

test("a DLNA device gets the album's art as upnp:albumArtURI", () => {
  const media = { url: "http://192.168.1.17:16882/api/media/t", mimeType: "audio/flac", title: "Bleak" };
  assert.ok(!didlLite(media).includes("albumArtURI"));
  assert.ok(
    didlLite({ ...media, artUrl: "http://192.168.1.17:16882/data/cache/a&b.jpg" }).includes(
      "<upnp:albumArtURI>http://192.168.1.17:16882/data/cache/a&amp;b.jpg</upnp:albumArtURI>",
    ),
  );
});
