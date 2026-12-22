import test from "node:test";
import assert from "node:assert/strict";
import { DlnaRenderer } from "../../src/modules/playback/dlna.ts";
import { PlaybackError } from "../../src/modules/playback/errors.ts";
import { PlaybackSession, type QueueItem } from "../../src/modules/playback/session.ts";
import { fetchDeviceDescription } from "../../src/modules/playback/ssdp.ts";
import { startFakeDlna, type FakeDlnaOptions } from "../helpers/fakeDlna.ts";

const POLL_MS = 25;

const item = (id: string, extra: Partial<QueueItem["source"]> = {}, durationMs = 600): QueueItem => ({
  source: { type: "library", path: `/Opeth/Blackwater Park/${id}.flac`, ...extra },
  metadata: { id, title: `Track ${id}`, artist: "Opeth", album: "Blackwater Park", durationMs },
});

async function setup(options: FakeDlnaOptions = {}) {
  const fake = await startFakeDlna(options);
  const device = await fetchDeviceDescription(fake.location);
  assert.ok(device);
  const renderer = new DlnaRenderer(device);
  const formats = await renderer.formats();
  const events: { event: string; data: any }[] = [];
  const revoked: string[] = [];
  let media = 0;
  const session = new PlaybackSession({
    targetId: "dlna:uuid:fake-renderer-1",
    renderer: () => renderer,
    formats: () => formats,
    publish: (event, data) => events.push({ event, data }),
    createMedia: async (path) => {
      if (path.includes("missing")) throw new Error("NOT_FOUND");
      media++;
      return { id: `m${media}`, token: `token-${media}` };
    },
    revokeMedia: (token) => revoked.push(token),
    mediaUrl: (token) => `http://192.168.1.17:16882/api/media/${token}`,
    mimeTypeOf: (path) => (path.endsWith(".flac") ? "audio/flac" : path.endsWith(".ape") ? "audio/x-ape" : "audio/mpeg"),
    pollMs: POLL_MS,
  });
  const waitFor = async (check: () => boolean, timeoutMs = 4000) => {
    const until = Date.now() + timeoutMs;
    while (!check()) {
      if (Date.now() > until) throw new Error(`timed out; events: ${events.map((e) => e.event).join(", ")}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  return { fake, session, events, revoked, waitFor };
}

test("a track plays, ends, and the server plays the next one itself", async (t) => {
  const { fake, session, events, revoked, waitFor } = await setup({ durationMs: 400 });
  t.after(() => {
    session.dispose();
    return fake.close();
  });
  const response = await session.load({ ...item("a"), next: [item("b")] });
  assert.deepEqual(response, { targetId: "dlna:uuid:fake-renderer-1", mediaId: "m1", state: "transitioning" });
  assert.equal(fake.state.uri, "http://192.168.1.17:16882/api/media/token-1");

  await waitFor(() => events.some((e) => e.event === "playback.state" && e.data.transport === "playing" && e.data.trackId === "a"));
  await waitFor(() => events.some((e) => e.event === "playback.ended" && e.data.trackId === "a"));
  assert.deepEqual(events.find((e) => e.event === "playback.ended")?.data, { mediaId: "m1", trackId: "a" });
  // b was loaded by the server, with a token of its own; a's token was revoked
  await waitFor(() => events.some((e) => e.event === "playback.state" && e.data.trackId === "b" && e.data.mediaId === "m2"));
  assert.equal(fake.state.uri, "http://192.168.1.17:16882/api/media/token-2");
  assert.ok(revoked.includes("token-1"));
  assert.ok(events.some((e) => e.event === "playback.position" && e.data.mediaId === "m1"));

  // b ends too, and nothing follows: stopped
  await waitFor(() => events.some((e) => e.event === "playback.ended" && e.data.trackId === "b"));
  await waitFor(() => session.state().transport === "stopped");
  assert.equal(session.state().trackId, undefined);

  const log = session.log();
  assert.deepEqual(log.map((entry) => entry.trackId), ["a", "b"]);
  for (const entry of log) {
    assert.ok(entry.playedMs > 200 && entry.playedMs < 1000, `played ${entry.playedMs} ms`);
    assert.ok(Date.parse(entry.startedAt) > Date.now() - 10_000);
  }
  assert.deepEqual(session.log(new Date(Date.parse(log[0]!.startedAt))).map((entry) => entry.trackId), ["b"]);
});

test("a cue segment starts at its start, and the server stops the device at its end", async (t) => {
  const { fake, session, events, waitFor } = await setup({ durationMs: 60_000 });
  t.after(() => {
    session.dispose();
    return fake.close();
  });
  await session.load(item("cue", { segment: { startMs: 10_000, endMs: 10_400 } }));
  assert.deepEqual(fake.calls.find((call) => call.action === "Seek")?.args.Target, "0:00:10.000");
  await waitFor(() => events.some((e) => e.event === "playback.ended" && e.data.trackId === "cue"));
  assert.ok(fake.calls.some((call) => call.action === "Stop"));
  // positions are in the track, not in the file
  const positions = events.filter((e) => e.event === "playback.position").map((e) => e.data.positionMs as number);
  assert.ok(positions.length > 0 && positions.every((position) => position < 1000), `positions ${positions}`);
  assert.equal(events.find((e) => e.event === "playback.position")?.data.durationMs, 400);
});

test("a stop on the device far from the end is not the end of the track", async (t) => {
  const { fake, session, events, waitFor } = await setup({ durationMs: 60_000 });
  t.after(() => {
    session.dispose();
    return fake.close();
  });
  await session.load({ ...item("a", {}, 60_000), next: [item("b")] });
  await waitFor(() => session.state().transport === "playing");
  // someone presses stop on the TV's remote
  fake.state.transport = "stopped";
  await waitFor(() => session.state().transport === "stopped");
  await new Promise((resolve) => setTimeout(resolve, POLL_MS * 4));
  assert.equal(events.some((e) => e.event === "playback.ended"), false);
  assert.equal(session.state().trackId, "a");
});

test("stop forgets the upcoming tracks; seeking in a segment counts from its start", async (t) => {
  const { fake, session, waitFor } = await setup({ durationMs: 60_000 });
  t.after(() => {
    session.dispose();
    return fake.close();
  });
  await session.load({ ...item("a", { segment: { startMs: 5000, endMs: 50_000 } }, 45_000), next: [item("b")] });
  await waitFor(() => session.state().transport === "playing");
  await session.seek(20_000);
  assert.equal(fake.calls.filter((call) => call.action === "Seek").at(-1)?.args.Target, "0:00:25.000");
  await assert.rejects(session.seek(46_000), (error: unknown) => error instanceof PlaybackError && error.code === "INVALID_POSITION");
  await session.stop();
  assert.equal(session.state().transport, "stopped");
  assert.equal(session.state().mediaId, undefined);
  assert.deepEqual(session.log().map((entry) => entry.trackId), ["a"]);
});

test("formats the device does not play are refused, also among the upcoming tracks", async (t) => {
  const { fake, session } = await setup({ sink: ["audio/mpeg"] });
  t.after(() => {
    session.dispose();
    return fake.close();
  });
  await assert.rejects(session.load(item("a")), (error: unknown) => error instanceof PlaybackError && error.code === "UNSUPPORTED_MEDIA" && error.status === 415);
  const mp3: QueueItem = { source: { type: "library", path: "/a.mp3" }, metadata: { id: "mp3", title: "MP3" } };
  await assert.rejects(session.load({ ...mp3, next: [item("flac")] }), (error: unknown) => error instanceof PlaybackError && error.code === "UNSUPPORTED_MEDIA");
  assert.equal(fake.state.uri, undefined, "nothing was sent to the device");
  await session.load(mp3);
  assert.throws(() => session.setNext([item("flac")]), (error: unknown) => error instanceof PlaybackError && error.code === "UNSUPPORTED_MEDIA");
  session.setNext([mp3]);
  await assert.rejects(session.load({ source: { type: "library", path: "/missing.mp3" }, metadata: { id: "x", title: "X" } }), (error: unknown) =>
    error instanceof PlaybackError && error.code === "MEDIA_NOT_FOUND"
  );
});

test("the volume goes to the device and is reported", async (t) => {
  const { fake, session, events } = await setup();
  t.after(() => {
    session.dispose();
    return fake.close();
  });
  await session.setVolume({ volume: 0.3, muted: true });
  assert.equal(fake.state.volume, 30);
  assert.deepEqual(events.find((e) => e.event === "playback.volume")?.data, { volume: 0.3, muted: true });
  assert.equal(session.state().volume, 0.3);
});

test("a device that stops answering is an error after three tries", async (t) => {
  const { fake, session, events, waitFor } = await setup({ durationMs: 60_000 });
  t.after(() => {
    session.dispose();
    return fake.close();
  });
  await session.load(item("a", {}, 60_000));
  await waitFor(() => session.state().transport === "playing");
  await fake.close();
  await waitFor(() => events.some((e) => e.event === "playback.error"), 8000);
  assert.equal(session.state().transport, "error");
  assert.equal(events.find((e) => e.event === "playback.error")?.data.error.targetId, "dlna:uuid:fake-renderer-1");
});
