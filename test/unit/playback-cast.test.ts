import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { CastRenderer } from "../../src/modules/playback/cast.ts";
import { decodeMessage, encodeMessage, MessageReader, NAMESPACE } from "../../src/modules/playback/castv2.ts";
import { PlaybackError } from "../../src/modules/playback/errors.ts";
import { CAST_SERVICE, encodeQuery, parseCastAnswer } from "../../src/modules/playback/mdns.ts";
import { PlaybackSession, type QueueItem } from "../../src/modules/playback/session.ts";
import { startFakeCast, type FakeCastOptions } from "../helpers/fakeCast.ts";

const media = (title = "The Leper Affinity") => ({
  url: "http://192.168.1.17:16882/api/media/token-1",
  mimeType: "audio/flac",
  title,
  artist: "Opeth",
  album: "Blackwater Park",
  durationMs: 60_000,
});

async function setup(options: FakeCastOptions = {}) {
  const fake = await startFakeCast(options);
  const renderer = new CastRenderer(
    { host: "127.0.0.1", port: fake.port },
    { connect: (host, port) => net.connect({ host, port }), timeoutMs: 1000, launchTimeoutMs: 1000 },
  );
  return { fake, renderer };
}

const isCode = (code: string) => (error: unknown) => error instanceof PlaybackError && error.code === code;

test("a Cast message goes out and comes back the same, also in pieces", () => {
  const frame = encodeMessage("sender-0", "receiver-0", NAMESPACE.receiver, { type: "GET_STATUS", requestId: 300 });
  assert.equal(frame.readUInt32BE(0), frame.length - 4);
  assert.deepEqual(decodeMessage(frame.subarray(4)), {
    source: "sender-0",
    destination: "receiver-0",
    namespace: NAMESPACE.receiver,
    data: { type: "GET_STATUS", requestId: 300 },
  });
  const reader = new MessageReader();
  const two = Buffer.concat([frame, encodeMessage("a", "b", NAMESPACE.media, { type: "PLAY" })]);
  assert.deepEqual(reader.push(two.subarray(0, 7)), []);
  const messages = reader.push(two.subarray(7));
  assert.deepEqual(messages.map((message) => message.data?.type), ["GET_STATUS", "PLAY"]);
});

/** An mDNS answer as a Chromecast sends it, with names that point back. */
function castAnswer(): Buffer {
  const name = (labels: string[]) => Buffer.concat([...labels.map((label) => Buffer.concat([Buffer.from([label.length]), Buffer.from(label)])), Buffer.from([0])]);
  const pointer = (offset: number) => Buffer.from([0xc0 | (offset >> 8), offset & 0xff]);
  const record = (owner: Buffer, type: number, data: Buffer) => {
    const fixed = Buffer.alloc(10);
    fixed.writeUInt16BE(type, 0);
    fixed.writeUInt16BE(0x8001, 2);
    fixed.writeUInt32BE(120, 4);
    fixed.writeUInt16BE(data.length, 8);
    return Buffer.concat([owner, fixed, data]);
  };
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0x8400, 2);
  header.writeUInt16BE(1, 6); // one answer
  header.writeUInt16BE(3, 10); // three additional
  const serviceName = name(["_googlecast", "_tcp", "local"]); // at 12
  const instanceAt = 12 + serviceName.length + 10;
  const label = "Google-TV-Streamer-ab12";
  const instance = Buffer.concat([Buffer.from([label.length]), Buffer.from(label), pointer(12)]);
  const ptr = record(serviceName, 12, instance);
  const txt = (entries: string[]) => Buffer.concat(entries.map((entry) => Buffer.concat([Buffer.from([entry.length]), Buffer.from(entry)])));
  const srvData = Buffer.alloc(6);
  srvData.writeUInt16BE(8009, 4);
  const target = name(["ab12", "local"]);
  const srv = record(pointer(instanceAt), 33, Buffer.concat([srvData, target]));
  const targetAt = 12 + ptr.length + 2 + 10 + 6;
  const txtRecord = record(pointer(instanceAt), 16, txt(["id=ab12cd34", "md=Google TV Streamer", "fn=Living room", "ca=465413"]));
  const a = record(pointer(targetAt), 1, Buffer.from([192, 168, 1, 172]));
  return Buffer.concat([header, ptr, srv, txtRecord, a]);
}

test("mDNS finds a Cast device by its answer: its id, name, model and address", () => {
  const query = encodeQuery();
  assert.equal(query.readUInt16BE(4), 1);
  assert.ok(query.includes(Buffer.from("_googlecast")));
  assert.deepEqual(parseCastAnswer(castAnswer(), "192.168.1.99"), [
    { id: "ab12cd34", name: "Living room", model: "Google TV Streamer", host: "192.168.1.172", port: 8009 },
  ]);
  assert.equal(CAST_SERVICE, "_googlecast._tcp.local");
  // an answer of another service, or garbage, finds nothing
  assert.deepEqual(parseCastAnswer(Buffer.from([1, 2, 3]), "192.168.1.99"), []);
});

test("load starts the media player, with the session id, and the track plays", async (t) => {
  const { fake, renderer } = await setup();
  t.after(() => {
    renderer.dispose();
    return fake.close();
  });
  await renderer.load(media());
  assert.ok(fake.received.some((message) => message.type === "LAUNCH"));
  const load = fake.received.find((message) => message.type === "LOAD");
  assert.equal(load?.payload.sessionId, "session-1");
  assert.equal(load?.payload.autoplay, false);
  assert.equal(fake.state.contentId, media().url);
  assert.equal((await renderer.status()).transport, "paused");

  await renderer.play();
  const playing = await renderer.status();
  assert.equal(playing.transport, "playing");
  assert.equal(playing.durationMs, 60_000);

  await renderer.seek(30_000);
  assert.ok(((await renderer.status()).positionMs ?? 0) >= 30_000);
  await renderer.pause();
  assert.equal((await renderer.status()).transport, "paused");

  // the next load uses the player that runs
  await renderer.load(media("Bleak"));
  assert.equal(fake.received.filter((message) => message.type === "LAUNCH").length, 1);
});

test("the volume is set on the device, unless it is fixed", async (t) => {
  const { fake, renderer } = await setup();
  const fixed = await setup({ fixedVolume: true });
  t.after(async () => {
    renderer.dispose();
    fixed.renderer.dispose();
    await fake.close();
    await fixed.fake.close();
  });
  await renderer.probe();
  assert.equal(renderer.capabilities.volume, true);
  await renderer.setVolume(0.25);
  await renderer.setMute(true);
  assert.deepEqual(await renderer.volume(), { volume: 0.25, muted: true });

  await fixed.renderer.probe();
  assert.equal(fixed.renderer.capabilities.volume, false);
  assert.equal(fixed.renderer.capabilities.mute, false);
  await assert.rejects(fixed.renderer.setVolume(0.5), isCode("UNSUPPORTED_OPERATION"));
});

test("media the player can't load is a Cast error", async (t) => {
  const { fake, renderer } = await setup({ refuses: ["audio/flac"] });
  t.after(() => {
    renderer.dispose();
    return fake.close();
  });
  await assert.rejects(renderer.load(media()), isCode("CAST_ERROR"));
});

test("the player closed on the TV starts again on the next load", async (t) => {
  const { fake, renderer } = await setup();
  t.after(() => {
    renderer.dispose();
    return fake.close();
  });
  await renderer.load(media());
  fake.closeApp();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal((await renderer.status()).transport, "idle");
  await renderer.load(media("Bleak"));
  assert.equal(fake.received.filter((message) => message.type === "LAUNCH").length, 2);
  assert.equal(fake.received.filter((message) => message.type === "LOAD").at(-1)?.payload.sessionId, "session-2");
});

test("a device that is not there is unavailable", async () => {
  const closed = await startFakeCast();
  const port = closed.port;
  await closed.close();
  const renderer = new CastRenderer({ host: "127.0.0.1", port }, { connect: (host, p) => net.connect({ host, port: p }), timeoutMs: 500 });
  await assert.rejects(renderer.load(media()), isCode("TARGET_UNAVAILABLE"));
  renderer.dispose();
});

test("a session plays on a Cast device to the end, and the next track after", async (t) => {
  const { fake, renderer } = await setup({ durationMs: 400 });
  const events: { event: string; data: any }[] = [];
  let tokens = 0;
  const session = new PlaybackSession({
    targetId: "cast:ab12cd34",
    renderer: () => renderer,
    formats: () => ["audio/mpeg", "audio/flac"],
    publish: (event, data) => events.push({ event, data }),
    createMedia: async () => ({ id: `m${++tokens}`, token: `token-${tokens}` }),
    revokeMedia: () => {},
    mediaUrl: (token) => `http://192.168.1.17:16882/api/media/${token}`,
    mimeTypeOf: () => "audio/flac",
    artUrl: async (metadata) => (metadata.albumKey ? `http://192.168.1.17:16882/data/cache/${metadata.albumKey}.jpg` : undefined),
    pollMs: 25,
  });
  t.after(() => {
    session.dispose();
    renderer.dispose();
    return fake.close();
  });
  const item = (id: string): QueueItem => ({
    source: { type: "library", path: `/Opeth/Blackwater Park/${id}.flac` },
    metadata: { id, title: id, durationMs: 400, albumKey: "3f9a1c0d7e2b4a65" },
  });
  const waitFor = async (check: () => boolean) => {
    const until = Date.now() + 5000;
    while (!check()) {
      if (Date.now() > until) throw new Error(`timed out; events: ${events.map((e) => `${e.event}:${e.data.transport ?? e.data.trackId ?? ""}`).join(", ")}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  await session.load({ ...item("a"), next: [item("b")] });
  await waitFor(() => events.some((e) => e.event === "playback.ended" && e.data.trackId === "a"));
  await waitFor(() => events.some((e) => e.event === "playback.state" && e.data.trackId === "b" && e.data.transport === "playing"));
  assert.equal(fake.state.contentId, "http://192.168.1.17:16882/api/media/token-2");
  await waitFor(() => events.some((e) => e.event === "playback.ended" && e.data.trackId === "b"));
  assert.deepEqual(session.log().map((entry) => entry.trackId), ["a", "b"]);
  // both tracks, also the one the server started by itself, showed the art
  const images = fake.received
    .filter((message) => message.type === "LOAD")
    .map((message) => (message.payload.media as { metadata: { images?: { url: string }[] } }).metadata.images?.[0]?.url);
  assert.deepEqual(images, [
    "http://192.168.1.17:16882/data/cache/3f9a1c0d7e2b4a65.jpg",
    "http://192.168.1.17:16882/data/cache/3f9a1c0d7e2b4a65.jpg",
  ]);
});

test("the album's art goes with the track, so the TV shows it", async (t) => {
  const { fake, renderer } = await setup();
  t.after(() => {
    renderer.dispose();
    return fake.close();
  });
  await renderer.load({ ...media(), artUrl: "http://192.168.1.17:16882/data/cache/abc.jpg" });
  const load = fake.received.find((message) => message.type === "LOAD");
  const metadata = (load?.payload.media as { metadata: Record<string, unknown> }).metadata;
  assert.deepEqual(metadata.images, [{ url: "http://192.168.1.17:16882/data/cache/abc.jpg" }]);
  // without art, no images at all
  await renderer.load(media("Bleak"));
  const second = fake.received.filter((message) => message.type === "LOAD").at(-1);
  assert.equal((second?.payload.media as { metadata: Record<string, unknown> }).metadata.images, undefined);
});

test("the chosen receiver app plays, and gets the next track and the cue sheet's times", async (t) => {
  const fake = await startFakeCast({ apps: ["5E0F9A2B"] });
  const renderer = new CastRenderer(
    { host: "127.0.0.1", port: fake.port },
    { appId: "5E0F9A2B", debug: true, connect: (host, port) => net.connect({ host, port }), timeoutMs: 1000, launchTimeoutMs: 1000 },
  );
  t.after(() => {
    renderer.dispose();
    return fake.close();
  });
  await renderer.load({ ...media(), segment: { startMs: 120_000, endMs: 300_000 }, next: { title: "Bleak", artist: "Opeth" } });
  assert.equal(fake.state.app?.appId, "5E0F9A2B");
  const load = fake.received.find((message) => message.type === "LOAD");
  assert.deepEqual((load?.payload.media as { customData?: unknown }).customData, {
    segment: { startMs: 120_000, endMs: 300_000 },
    next: { title: "Bleak", artist: "Opeth" },
  });
  await renderer.setNext({ title: "Harvest" });
  await renderer.setNext(undefined);
  const own = () => fake.received.filter((message) => message.namespace === NAMESPACE.jsmusicdb).map((message) => message.payload);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(own(), [{ type: "debug" }, { type: "next", next: { title: "Harvest" } }, { type: "next" }]);
});

test("a receiver app the device can't start falls back to the Default Media Receiver", async (t) => {
  const { fake } = await setup();
  const renderer = new CastRenderer(
    { host: "127.0.0.1", port: fake.port },
    { appId: "5E0F9A2B", connect: (host, port) => net.connect({ host, port }), timeoutMs: 1000, launchTimeoutMs: 1000 },
  );
  t.after(() => {
    renderer.dispose();
    return fake.close();
  });
  await renderer.load(media());
  assert.equal(fake.state.app?.appId, "CC1AD845");
  assert.equal(fake.state.contentId, media().url);
  // not tried again on each track, and nothing of ours goes to Google's app
  await renderer.load(media("Bleak"));
  await renderer.setNext({ title: "Harvest" });
  const launches = fake.received.filter((message) => message.type === "LAUNCH").map((message) => message.payload.appId);
  assert.deepEqual(launches, ["5E0F9A2B", "CC1AD845"]);
  assert.equal(fake.received.some((message) => message.namespace === NAMESPACE.jsmusicdb), false);
});

test("a session tells the device the next track, also when the list changes", async (t) => {
  const loads: { title: string; next?: unknown; segment?: unknown }[] = [];
  const nexts: unknown[] = [];
  const renderer = {
    capabilities: { play: true, pause: true, stop: true, seek: true, volume: false, mute: false },
    formats: async () => undefined,
    load: async (loaded: { title: string; next?: unknown; segment?: unknown }) => void loads.push(loaded),
    play: async () => {},
    pause: async () => {},
    stop: async () => {},
    seek: async () => {},
    setVolume: async () => {},
    setMute: async () => {},
    status: async () => ({ transport: "playing" as const, positionMs: 0 }),
    volume: async () => ({ volume: 1, muted: false }),
    setNext: async (next: unknown) => void nexts.push(next),
  };
  const session = new PlaybackSession({
    targetId: "cast:ab12cd34",
    renderer: () => renderer,
    formats: () => undefined,
    publish: () => {},
    createMedia: async () => ({ id: "m1", token: "token-1" }),
    revokeMedia: () => {},
    mediaUrl: (token) => `http://192.168.1.17:16882/api/media/${token}`,
    mimeTypeOf: () => "audio/flac",
    pollMs: 60_000,
  });
  t.after(() => session.dispose());
  const item = (id: string, artist?: string): QueueItem => ({
    source: { type: "library", path: "/Opeth/Blackwater Park.flac", segment: { startMs: 1000, endMs: 5000 } },
    metadata: { id, title: id, ...(artist && { artist }) },
  });
  await session.load({ ...item("a"), next: [item("b", "Opeth")] });
  assert.deepEqual(loads[0], { ...loads[0], segment: { startMs: 1000, endMs: 5000 }, next: { title: "b", artist: "Opeth" } });
  session.setNext([item("c")]);
  session.setNext([]);
  assert.deepEqual(nexts, [{ title: "c" }, undefined]);
});
