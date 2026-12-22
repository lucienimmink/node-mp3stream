import test from "node:test";
import { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { startFakeDlna, type FakeDlna } from "../helpers/fakeDlna.ts";

const storeDirectory = mkdtempSync(path.join(os.tmpdir(), "mp3stream-playback-api-"));
const musicRoot = path.join(storeDirectory, "music");
mkdirSync(path.join(musicRoot, "Opeth", "Blackwater Park"), { recursive: true });
writeFileSync(path.join(musicRoot, "Opeth", "Blackwater Park", "01 The Leper Affinity.flac"), "media");
writeFileSync(path.join(musicRoot, "Opeth", "Blackwater Park", "02 Bleak.ape"), "media");
process.env.REFRESH_TOKEN_DB = path.join(storeDirectory, "tokens.db");
process.env.USERS_DB = path.join(storeDirectory, "users.db");
process.env.PLUGINS_DIR = path.join(storeDirectory, "plugins");
process.env.UPLOADS_DIR = path.join(storeDirectory, "uploads");
process.env.MUSICPATH = musicRoot;
process.env.RENDERER_BASE_URL = "http://192.168.1.17:16882";

const [{ app }, refreshTokens, jwt, playback, dlna, ssdp] = await Promise.all([
  import("../../src/app.ts"),
  import("../../src/modules/refreshTokens.ts"),
  import("../../src/modules/jwt.ts"),
  import("../../src/modules/playback/service.ts"),
  import("../../src/modules/playback/dlna.ts"),
  import("../../src/modules/playback/ssdp.ts"),
]);

const TARGET = "dlna:uuid:fake-renderer-1";
const target = encodeURIComponent(TARGET);
let fake: FakeDlna;
let token: string;

const request = (url: string, init: RequestInit = {}) =>
  app.request(url, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...init.headers },
  });

const track = (file: string, id: string) => ({
  source: { type: "library", path: `Opeth/Blackwater Park/${file}` },
  metadata: { id, title: file, artist: "Opeth", album: "Blackwater Park", durationMs: 60_000 },
});

before(async () => {
  token = await jwt.generateJwt({ name: "test-user" });
  fake = await startFakeDlna({ durationMs: 60_000 });
  const device = await ssdp.fetchDeviceDescription(fake.location);
  assert.ok(device);
  const service = new playback.PlaybackService({
    discover: async () => [{ id: TARGET, type: "dlna", name: "Fake renderer", renderer: new dlna.DlnaRenderer(device) }],
    pollMs: 50,
  });
  playback.setPlaybackService(service);
  await service.discover();
});

after(async () => {
  playback.setPlaybackService(undefined);
  await fake.close();
  refreshTokens.closeRefreshTokenStore();
  rmSync(storeDirectory, { recursive: true, force: true });
  for (const name of ["REFRESH_TOKEN_DB", "USERS_DB", "PLUGINS_DIR", "UPLOADS_DIR", "MUSICPATH", "RENDERER_BASE_URL", "REMOTE_PLAYBACK"]) {
    delete process.env[name];
  }
});

test("playback routes need a signed-in user", async () => {
  const response = await app.request("/api/playback/targets");
  assert.equal(response.status, 401);
});

test("the targets list has the discovered renderer", async () => {
  const response = await request("/api/playback/targets");
  assert.equal(response.status, 200);
  const { targets } = await response.json();
  assert.equal(targets.length, 1);
  assert.equal(targets[0].id, TARGET);
  assert.equal(targets[0].type, "dlna");
  assert.equal(targets[0].available, true);
});

test("an unknown target is 404 with its id", async () => {
  const response = await request("/api/playback/targets/dlna%3Auuid%3Anope/play", { method: "POST" });
  assert.equal(response.status, 404);
  const { error } = await response.json();
  assert.equal(error.code, "TARGET_NOT_FOUND");
  assert.equal(error.targetId, "dlna:uuid:nope");
});

test("loading media checks the body and the format", async () => {
  const invalid = await request(`/api/playback/targets/${target}/media`, {
    method: "PUT",
    body: JSON.stringify({ source: { type: "library" } }),
  });
  assert.equal(invalid.status, 400);

  const unsupported = await request(`/api/playback/targets/${target}/media`, {
    method: "PUT",
    body: JSON.stringify(track("02 Bleak.ape", "t2")),
  });
  assert.equal(unsupported.status, 415);
  assert.equal((await unsupported.json()).error.code, "UNSUPPORTED_MEDIA");
});

test("media loads on the renderer with a renderer URL, and the log records the play", async () => {
  const startedBefore = new Date(Date.now() - 1000).toISOString();
  const load = await request(`/api/playback/targets/${target}/media`, {
    method: "PUT",
    body: JSON.stringify({ ...track("01 The Leper Affinity.flac", "t1"), autoplay: true }),
  });
  assert.equal(load.status, 200);
  const loaded = await load.json();
  assert.equal(loaded.targetId, TARGET);
  assert.ok(loaded.mediaId);
  const uri = fake.calls.find((call) => call.action === "SetAVTransportURI")?.args.CurrentURI ?? "";
  assert.match(uri, /http:\/\/192\.168\.1\.17:16882\/api\/media\//);

  const next = await request(`/api/playback/targets/${target}/next`, {
    method: "PUT",
    body: JSON.stringify({ next: [track("01 The Leper Affinity.flac", "t3")] }),
  });
  assert.equal(next.status, 204);

  const state = await request(`/api/playback/targets/${target}/state`);
  assert.equal(state.status, 200);
  assert.equal((await state.json()).trackId, "t1");

  // a few polls see it playing before it stops
  await new Promise((resolve) => setTimeout(resolve, 250));
  const stop = await request(`/api/playback/targets/${target}/stop`, { method: "POST" });
  assert.equal(stop.status, 204);

  const log = await request(`/api/playback/targets/${target}/log?since=${encodeURIComponent(startedBefore)}`);
  assert.equal(log.status, 200);
  const { entries } = await log.json();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].trackId, "t1");

  const badSince = await request(`/api/playback/targets/${target}/log?since=yesterday-ish`);
  assert.equal(badSince.status, 400);
});

test("a renderer media resource uses the renderer base URL", async () => {
  const response = await request("/api/media", {
    method: "POST",
    body: JSON.stringify({ path: "Opeth/Blackwater Park/01 The Leper Affinity.flac", purpose: "renderer", targetId: TARGET }),
  });
  assert.equal(response.status, 201);
  const { url } = await response.json();
  assert.match(url, /^http:\/\/192\.168\.1\.17:16882\/api\/media\//);
});

test("with remote playback turned off, the routes answer 501", async () => {
  process.env.REMOTE_PLAYBACK = "false";
  try {
    const response = await request("/api/playback/targets");
    assert.equal(response.status, 501);
    assert.equal((await response.json()).error.code, "UNSUPPORTED_OPERATION");
  } finally {
    delete process.env.REMOTE_PLAYBACK;
  }
});
