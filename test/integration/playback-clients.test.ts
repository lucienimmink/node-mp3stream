import test from "node:test";
import { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const storeDirectory = mkdtempSync(path.join(os.tmpdir(), "mp3stream-playback-clients-"));
const musicRoot = path.join(storeDirectory, "music");
mkdirSync(path.join(musicRoot, "Opeth"), { recursive: true });
writeFileSync(path.join(musicRoot, "Opeth", "01 The Leper Affinity.flac"), "media");
process.env.REFRESH_TOKEN_DB = path.join(storeDirectory, "tokens.db");
process.env.USERS_DB = path.join(storeDirectory, "users.db");
process.env.PLUGINS_DIR = path.join(storeDirectory, "plugins");
process.env.UPLOADS_DIR = path.join(storeDirectory, "uploads");
process.env.MUSICPATH = musicRoot;

const [{ app }, refreshTokens, jwt, playback, sse] = await Promise.all([
  import("../../src/app.ts"),
  import("../../src/auth/refreshTokens.ts"),
  import("../../src/auth/jwt.ts"),
  import("../../src/playback/service.ts"),
  import("../../src/platform/events.ts"),
]);

const CLIENT = "k1F3s9aQ";
const TARGET = `jsmusicdb:${CLIENT}`;
let anna: string;
let bert: string;

const request = (token: string, url: string, init: RequestInit = {}) =>
  app.request(url, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...init.headers },
  });

/** Reads events off a stream as they come. */
function events(response: Response) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  return {
    async next(name: string): Promise<any> {
      for (;;) {
        const blocks = buffer.split("\n\n");
        buffer = blocks.pop() ?? "";
        for (const [index, block] of blocks.entries()) {
          const event = /^event: (.+)$/m.exec(block)?.[1];
          const data = /^data: (.+)$/m.exec(block)?.[1];
          if (event === name && data) {
            buffer = blocks.slice(index + 1).join("\n\n") + (blocks.length > index + 1 ? "\n\n" : "") + buffer;
            return JSON.parse(data);
          }
        }
        const { value, done } = await reader.read();
        if (done) throw new Error(`The stream ended before ${name}`);
        buffer += decoder.decode(value, { stream: true });
      }
    },
    cancel: () => reader.cancel(),
  };
}

before(async () => {
  anna = await jwt.generateJwt({ name: "anna" });
  bert = await jwt.generateJwt({ name: "bert" });
  playback.setPlaybackService(new playback.PlaybackService({
    discover: async () => [],
    publish: (event, data, targetId, account) => void sse.publishSse(event, data, account, targetId),
    clients: { has: sse.hasClientStream, send: sse.sendToClient },
    clientGraceMs: 50,
    pollMs: 50,
  }));
});

after(() => {
  playback.setPlaybackService(undefined);
  refreshTokens.closeRefreshTokenStore();
  rmSync(storeDirectory, { recursive: true, force: true });
  for (const name of ["REFRESH_TOKEN_DB", "USERS_DB", "PLUGINS_DIR", "UPLOADS_DIR", "MUSICPATH"]) delete process.env[name];
});

const registration = JSON.stringify({ name: "Desktop", kind: "computer", formats: ["audio/flac"] });

test("a window registers only with its event stream open", async () => {
  const response = await request(anna, `/api/playback/clients/${CLIENT}`, { method: "PUT", body: registration });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, "TARGET_UNAVAILABLE");
});

test("a client id the spec doesn't allow is a bad request", async () => {
  const response = await request(anna, "/api/playback/clients/short", { method: "PUT", body: registration });
  assert.equal(response.status, 400);
});

test("a window is played on through its event stream, by its own account only", async () => {
  const stream = await request(anna, `/stream?clientId=${CLIENT}`);
  assert.equal(stream.status, 200);
  const window = events(stream);
  await window.next("library.scan-progress");

  const registered = await request(anna, `/api/playback/clients/${CLIENT}`, { method: "PUT", body: registration });
  assert.equal(registered.status, 204);
  const added = await window.next("playback.target-added");
  assert.equal(added.data.target.id, TARGET);

  const annaTargets = await (await request(anna, "/api/playback/targets")).json();
  assert.deepEqual(annaTargets.targets.map((target: { id: string; kind: string }) => [target.id, target.kind]), [[TARGET, "computer"]]);
  const bertTargets = await (await request(bert, "/api/playback/targets")).json();
  assert.deepEqual(bertTargets.targets, []);
  const bertPlay = await request(bert, `/api/playback/targets/${TARGET}/play`, { method: "POST" });
  assert.equal(bertPlay.status, 404);
  const bertReport = await request(bert, `/api/playback/clients/${CLIENT}/reports`, { method: "POST", body: JSON.stringify({ state: { transport: "idle" } }) });
  assert.equal(bertReport.status, 404);

  const load = request(anna, `/api/playback/targets/${TARGET}/media`, {
    method: "PUT",
    headers: { "X-Client-Name": encodeURIComponent("Android phone") },
    body: JSON.stringify({
      source: { type: "library", path: "Opeth/01 The Leper Affinity.flac" },
      metadata: { id: "t1", title: "The Leper Affinity", durationMs: 60_000 },
    }),
  });
  const command = await window.next("playback.command");
  assert.equal(command.targetId, TARGET);
  assert.equal(command.data.type, "load");
  assert.equal(command.data.from, "Android phone");
  assert.equal(command.data.trackId, "t1");
  assert.match(command.data.mediaPath, /^\/api\/media\//);

  // the window can fetch the audio from its own server address
  const audio = await app.request(command.data.mediaPath);
  assert.equal(audio.status, 200);

  const answered = await request(anna, `/api/playback/clients/${CLIENT}/reports`, {
    method: "POST",
    body: JSON.stringify({ requestId: command.data.requestId, state: { transport: "playing", trackId: "t1", positionMs: 0, durationMs: 60_000 } }),
  });
  assert.equal(answered.status, 204);
  assert.equal((await load).status, 200);

  const takenOver = await request(anna, `/api/playback/clients/${CLIENT}/reports`, {
    method: "POST",
    body: JSON.stringify({ error: { code: "TAKEN_OVER", message: "Taken over" }, state: { transport: "playing", positionMs: 1000 } }),
  });
  assert.equal(takenOver.status, 204);
  let state = await window.next("playback.state");
  while (state.data.reason === undefined) state = await window.next("playback.state");
  assert.deepEqual(state.data, { transport: "stopped", reason: "TAKEN_OVER" });

  const removed = await request(anna, `/api/playback/clients/${CLIENT}`, { method: "DELETE" });
  assert.equal(removed.status, 204);
  assert.equal((await window.next("playback.target-removed")).data.targetId, TARGET);
  await window.cancel();
});

test("a window is followed: what it plays, and its buttons", async () => {
  const window = events(await request(anna, `/stream?clientId=${CLIENT}`));
  const phone = events(await request(anna, "/stream"));
  await phone.next("library.scan-progress");
  const publish = (body: object) => request(anna, `/api/playback/clients/${CLIENT}/now-playing`, { method: "PUT", body: JSON.stringify(body) });
  const remote = (token: string, body: object) => request(token, `/api/playback/targets/${TARGET}/remote`, {
    method: "POST", headers: { "X-Client-Name": encodeURIComponent("Android phone") }, body: JSON.stringify(body),
  });
  assert.equal((await publish({ transport: "idle" })).status, 404);
  assert.equal((await request(anna, `/api/playback/clients/${CLIENT}`, { method: "PUT", body: registration })).status, 204);

  const state = { transport: "paused", trackId: "t1", positionMs: 1000, revision: "q1", index: 0 };
  const queue = { name: "Opeth", trackIds: ["t1", "t2"] };
  const refused = await publish(state);
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).error.code, "QUEUE_CHANGED");
  assert.equal((await publish({ transport: "playing", index: 0 })).status, 400);
  assert.equal((await publish({ ...state, queue })).status, 204);
  const heard = await phone.next("playback.now-playing");
  assert.equal(heard.targetId, TARGET);
  assert.deepEqual(heard.data, state);

  const url = `/api/playback/targets/${TARGET}/now-playing`;
  assert.deepEqual(await (await request(anna, url)).json(), { ...state, queue });
  assert.equal((await request(bert, url)).status, 404);
  assert.deepEqual((await (await request(anna, "/api/playback/targets")).json()).targets[0].nowPlaying, state);

  assert.equal((await remote(anna, { type: "seek" })).status, 400);
  assert.equal((await remote(bert, { type: "next" })).status, 404);
  assert.equal((await remote(anna, { type: "append", trackIds: [] })).status, 400);
  assert.equal((await remote(anna, { type: "append", trackIds: ["t3"] })).status, 422);
  const pressed = remote(anna, { type: "next" });
  const command = await window.next("playback.remote");
  assert.equal(command.data.from, "Android phone");
  assert.deepEqual(command.data.command, { type: "next" });
  await request(anna, `/api/playback/clients/${CLIENT}/reports`, {
    method: "POST", body: JSON.stringify({ requestId: command.data.requestId, state: { transport: "playing" } }),
  });
  assert.equal((await pressed).status, 204);

  const takesMore = JSON.stringify({ ...JSON.parse(registration), append: true });
  assert.equal((await request(anna, `/api/playback/clients/${CLIENT}`, { method: "PUT", body: takesMore })).status, 204);
  const added = remote(anna, { type: "append", trackIds: ["t3"] });
  const append = await window.next("playback.remote");
  assert.deepEqual(append.data.command, { type: "append", trackIds: ["t3"] });
  await request(anna, `/api/playback/clients/${CLIENT}/reports`, {
    method: "POST", body: JSON.stringify({ requestId: append.data.requestId, state: { transport: "playing" } }),
  });
  assert.equal((await added).status, 204);
  await request(anna, `/api/playback/clients/${CLIENT}`, { method: "DELETE" });
  await window.cancel();
  await phone.cancel();
});

test("the sound of a target goes to it through its event stream, within its limits", async () => {
  const window = events(await request(anna, `/stream?clientId=${CLIENT}`));
  const register = (extra: object) => request(anna, `/api/playback/clients/${CLIENT}`, {
    method: "PUT", body: JSON.stringify({ ...JSON.parse(registration), ...extra }),
  });
  const put = (token: string, what: string, body: object) => request(token, `/api/playback/targets/${TARGET}/${what}`, { method: "PUT", body: JSON.stringify(body) });
  const answer = (requestId: string) => request(anna, `/api/playback/clients/${CLIENT}/reports`, {
    method: "POST", body: JSON.stringify({ requestId, state: { transport: "playing", trackId: "t1" } }),
  });
  const band = { type: "peak", frequency: 1000, q: 1, gain: -3 };
  const sound = { replayGain: true, balance: 0.5, equalizer: { preamp: -3, bands: [band] } };

  assert.equal((await register({})).status, 204);
  assert.equal((await put(anna, "sound", sound)).status, 422);
  assert.equal((await register({ sound: true })).status, 204);
  assert.equal((await put(bert, "sound", sound)).status, 404);
  for (const wrong of [
    {},
    { replayGain: true, balance: 1.5 },
    { replayGain: true, equalizer: { preamp: 3, bands: [] } },
    { replayGain: true, equalizer: { preamp: 0, bands: [{ ...band, gain: 60 }] } },
    { replayGain: true, equalizer: { preamp: 0, bands: [{ ...band, type: "loud" }] } },
    { replayGain: true, equalizer: { preamp: 0, bands: Array(32).fill(band) } },
  ]) assert.equal((await put(anna, "sound", wrong)).status, 400, JSON.stringify(wrong));

  const loading = put(anna, "media", {
    source: { type: "library", path: "Opeth/01 The Leper Affinity.flac" },
    metadata: { id: "t1", title: "The Leper Affinity", durationMs: 60_000 },
    sound: { replayGain: false },
  });
  const load = await window.next("playback.command");
  assert.deepEqual([load.data.type, load.data.sound], ["load", { replayGain: false }]);
  await answer(load.data.requestId);
  assert.equal((await loading).status, 200);

  const changing = put(anna, "sound", sound);
  const change = await window.next("playback.command");
  assert.deepEqual([change.data.type, change.data.sound], ["sound", sound]);
  await answer(change.data.requestId);
  assert.equal((await changing).status, 204);
  await request(anna, `/api/playback/clients/${CLIENT}`, { method: "DELETE" });
  await window.cancel();
});

test("an app has a target share its device", async () => {
  const window = events(await request(anna, `/stream?clientId=${CLIENT}`));
  const register = (output: object) => request(anna, `/api/playback/clients/${CLIENT}`, {
    method: "PUT", body: JSON.stringify({ ...JSON.parse(registration), output }),
  });
  const put = (token: string, body: object) => request(token, `/api/playback/targets/${TARGET}/output`, { method: "PUT", body: JSON.stringify(body) });
  assert.equal((await register({ mode: "loud" })).status, 400);
  assert.equal((await register({ mode: "exclusive" })).status, 204);
  assert.equal((await put(anna, { mode: "shared" })).status, 422);
  assert.equal((await register({ mode: "exclusive", canSwitch: true })).status, 204);
  assert.equal((await put(bert, { mode: "shared" })).status, 404);
  assert.equal((await put(anna, { mode: "both" })).status, 400);
  const switching = put(anna, { mode: "shared" });
  const command = await window.next("playback.command");
  assert.deepEqual([command.data.type, command.data.mode], ["output", "shared"]);
  await request(anna, `/api/playback/clients/${CLIENT}/reports`, {
    method: "POST", body: JSON.stringify({ requestId: command.data.requestId, state: { transport: "stopped" } }),
  });
  assert.equal((await switching).status, 204);
  await request(anna, `/api/playback/clients/${CLIENT}`, { method: "DELETE" });
  await window.cancel();
});

test("X-Client-Name is allowed across origins", async () => {
  const response = await app.request("/api/playback/targets", { method: "OPTIONS", headers: { Origin: "https://example.org", "Access-Control-Request-Method": "GET" } });
  assert.match(response.headers.get("access-control-allow-headers") ?? "", /X-Client-Name/);
});
