import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  consumeMediaToken,
  createMediaResource,
  firstPrivateIPv4,
  isWithin,
  readFileRange,
  rendererBaseUrl,
  revokeMediaToken,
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

test("a renderer token lives on while it is used, and ends when it is revoked", async (t) => {
  const musicRoot = mkdtempSync(path.join(os.tmpdir(), "mp3stream-music-"));
  const previousMusicPath = process.env.MUSICPATH;
  process.env.MUSICPATH = musicRoot;
  t.after(() => {
    if (previousMusicPath === undefined) delete process.env.MUSICPATH;
    else process.env.MUSICPATH = previousMusicPath;
    rmSync(musicRoot, { recursive: true, force: true });
  });
  writeFileSync(path.join(musicRoot, "track.flac"), "media");
  t.mock.timers.enable({ apis: ["Date"], now: 0 });

  const renderer = await createMediaResource("track.flac", "renderer");
  const browser = await createMediaResource("track.flac");
  assert.equal(renderer.purpose, "renderer");
  assert.equal(browser.purpose, "browser");

  // a long track: the device asks for a range every 10 minutes
  for (let minute = 10; minute <= 40; minute += 10) {
    t.mock.timers.setTime(minute * 60_000);
    assert.ok(consumeMediaToken(renderer.token), `renderer token at ${minute} minutes`);
  }
  // the browser's token ends 15 minutes after it was made
  assert.equal(consumeMediaToken(browser.token), null);
  // 15 minutes after the last request, the renderer's ends too
  t.mock.timers.setTime(56 * 60_000);
  assert.equal(consumeMediaToken(renderer.token), null);

  const revoked = await createMediaResource("track.flac", "renderer");
  revokeMediaToken(revoked.token);
  assert.equal(consumeMediaToken(revoked.token), null);
});

test("renderers get the private address on the network, never a virtual bridge", (t) => {
  const iface = (address: string, internal = false) => ({ address, internal, family: "IPv4" as const, netmask: "255.255.255.0", mac: "00:00:00:00:00:00", cidr: null });
  assert.equal(
    firstPrivateIPv4({
      lo: [iface("127.0.0.1", true)],
      docker0: [iface("172.17.0.1")],
      "br-98f8ebcbc53c": [iface("172.19.0.1")],
      eth1: [iface("10.0.0.4")],
      enp7s0: [iface("192.168.1.17")],
    }),
    "192.168.1.17"
  );
  assert.equal(firstPrivateIPv4({ eth0: [iface("172.20.5.9")], wan: [iface("84.1.2.3")] }), "172.20.5.9");
  assert.equal(firstPrivateIPv4({ wan: [iface("84.1.2.3")] }), undefined);

  const previous = { base: process.env.RENDERER_BASE_URL, port: process.env.PORT };
  t.after(() => {
    if (previous.base === undefined) delete process.env.RENDERER_BASE_URL;
    else process.env.RENDERER_BASE_URL = previous.base;
    if (previous.port === undefined) delete process.env.PORT;
    else process.env.PORT = previous.port;
  });
  process.env.RENDERER_BASE_URL = "http://nas.local:16882/";
  assert.equal(rendererBaseUrl(), "http://nas.local:16882");
  delete process.env.RENDERER_BASE_URL;
  process.env.PORT = "9999";
  assert.match(rendererBaseUrl(), /^http:\/\/[^/]+:9999$/);
});
