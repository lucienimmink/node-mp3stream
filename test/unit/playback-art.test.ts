import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { didlLite } from "../../src/playback/dlna.ts";
import type { Renderer, RendererMedia } from "../../src/playback/renderer.ts";
import { albumArtUrl } from "../../src/playback/service.ts";
import { PlaybackSession } from "../../src/playback/session.ts";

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
  // the address has when the file last changed, in ms
  utimesSync(path.join(cache, "8f2b7a4e-1c3d-4e5f-9a0b-1c2d3e4f5a6b.jpg"), 1700000000, 1700000000);
  utimesSync(path.join(cache, "3f9a1c0d7e2b4a65 cover.png"), 1700000001, 1700000001);

  assert.equal(
    await albumArtUrl({ albumMbid: "8f2b7a4e-1c3d-4e5f-9a0b-1c2d3e4f5a6b", albumKey: "3f9a1c0d7e2b4a65" }, cache),
    "http://192.168.1.17:16882/data/cache/v1700000000000/8f2b7a4e-1c3d-4e5f-9a0b-1c2d3e4f5a6b.jpg",
  );
  // no art by its ID: by its key, with the name made safe for a URL
  assert.equal(
    await albumArtUrl({ albumMbid: "00000000-0000-0000-0000-000000000000", albumKey: "3f9a1c0d7e2b4a65" }, cache),
    "http://192.168.1.17:16882/data/cache/v1700000001000/3f9a1c0d7e2b4a65%20cover.png",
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

/** A device that only records what it was asked to load. */
function recordingRenderer(internetArt: boolean) {
  const loaded: RendererMedia[] = [];
  const renderer: Renderer = {
    capabilities: { play: true, pause: true, stop: true, seek: true, volume: false, mute: false },
    ...(internetArt && { internetArt }),
    formats: async () => undefined,
    load: async (media) => void loaded.push(media),
    play: async () => {},
    pause: async () => {},
    stop: async () => {},
    seek: async () => {},
    setVolume: async () => {},
    setMute: async () => {},
    status: async () => ({ transport: "playing", positionMs: 0 }),
    volume: async () => ({ volume: 1, muted: false }),
  };
  return { renderer, loaded };
}

/** The art a device gets for one track, with the client's art and the cache's. */
async function artFor(internetArt: boolean, artUrl: string | undefined, cached: string | undefined, publicCached?: string) {
  const { renderer, loaded } = recordingRenderer(internetArt);
  const session = new PlaybackSession({
    targetId: "test:device",
    renderer: () => renderer,
    formats: () => ["audio/flac"],
    publish: () => {},
    createMedia: async () => ({ id: "m1", token: "token-1" }),
    revokeMedia: () => {},
    mediaUrl: (token) => `http://192.168.1.17:16882/api/media/${token}`,
    mimeTypeOf: () => "audio/flac",
    artUrl: async () => cached,
    publicArtUrl: async () => publicCached,
    pollMs: 60_000,
  });
  try {
    await session.load({
      source: { type: "library", path: "/Opeth/Blackwater Park/a.flac" },
      metadata: { id: "a", title: "a", albumKey: "3f9a1c0d7e2b4a65", ...(artUrl && { artUrl }) },
    });
  } finally {
    session.dispose();
  }
  return loaded[0]?.artUrl;
}

test("a Cast device gets the client's art; a DLNA device the cache's, else the client's", async () => {
  const client = "https://coverartarchive.org/release/8f2b7a4e-1c3d-4e5f-9a0b-1c2d3e4f5a6b/front-500";
  const cached = "http://192.168.1.17:16882/data/cache/3f9a1c0d7e2b4a65.jpg";
  // Cast fetches from the internet: the art the client shows
  assert.equal(await artFor(true, client, cached), client);
  // without it, the cache's
  assert.equal(await artFor(true, undefined, cached), cached);
  // DLNA, on the local network: the cache's first
  assert.equal(await artFor(false, client, cached), cached);
  assert.equal(await artFor(false, client, undefined), client);
  assert.equal(await artFor(false, undefined, undefined), undefined);
});

test("a Cast device gets the cache's art at the server's public address first", async () => {
  const client = "https://coverartarchive.org/release/8f2b7a4e-1c3d-4e5f-9a0b-1c2d3e4f5a6b/front-500";
  const cached = "http://192.168.1.17:16882/data/cache/3f9a1c0d7e2b4a65.jpg";
  const own = "https://music.example.org/data/cache/3f9a1c0d7e2b4a65.jpg";
  assert.equal(await artFor(true, client, cached, own), own);
  assert.equal(await artFor(true, undefined, cached, own), own);
  // DLNA stays on the local network
  assert.equal(await artFor(false, client, cached, own), cached);
});

test("the public address is only an https one", async (t) => {
  const { publicBaseUrl } = await import("../../src/library/media.ts");
  const previous = process.env.PUBLIC_BASE_URL;
  t.after(() => {
    if (previous === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = previous;
  });
  delete process.env.PUBLIC_BASE_URL;
  assert.equal(publicBaseUrl(), undefined);
  process.env.PUBLIC_BASE_URL = " https://music.example.org:2443/ ";
  assert.equal(publicBaseUrl(), "https://music.example.org:2443");
  process.env.PUBLIC_BASE_URL = "http://music.example.org";
  assert.equal(publicBaseUrl(), undefined);
  const cache = mkdtempSync(path.join(os.tmpdir(), "mp3stream-art-"));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  writeFileSync(path.join(cache, "3f9a1c0d7e2b4a65.jpg"), "art");
  utimesSync(path.join(cache, "3f9a1c0d7e2b4a65.jpg"), 1700000000, 1700000000);
  assert.equal(
    await albumArtUrl({ albumKey: "3f9a1c0d7e2b4a65" }, cache, "https://music.example.org:2443"),
    "https://music.example.org:2443/data/cache/v1700000000000/3f9a1c0d7e2b4a65.jpg",
  );
});
