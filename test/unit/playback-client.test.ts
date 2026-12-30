import test from "node:test";
import { after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = mkdtempSync(path.join(os.tmpdir(), "mp3stream-client-"));
mkdirSync(path.join(root, "Opeth"), { recursive: true });
writeFileSync(path.join(root, "Opeth", "01 The Leper Affinity.flac"), "media");
writeFileSync(path.join(root, "Opeth", "02 Bleak.flac"), "media");
process.env.MUSICPATH = root;

const { PlaybackService } = await import("../../src/playback/service.ts");
const { savedSessionsFile } = await import("../../src/playback/savedSessions.ts");
type SavedSessions = ReturnType<typeof savedSessionsFile>;
const { PlaybackError } = await import("../../src/playback/errors.ts");
type Command = { requestId: string; type: string; mode?: string; from?: string; fromTargetId?: string; playlist?: { name?: string; trackIds: string[]; index: number }; mediaPath?: string; trackId?: string; positionMs?: number; autoplay?: boolean; next?: string[]; segment?: { startMs: number; endMs?: number }; sound?: object };

after(() => rmSync(root, { recursive: true, force: true }));

const CLIENT = "k1F3s9aQ";
const TARGET = `jsmusicdb:${CLIENT}`;
const track = (file: string, id: string, extra: object = {}) => ({
  source: { type: "library" as const, path: `Opeth/${file}`, ...extra },
  metadata: { id, title: file, durationMs: 60_000 },
});

/** A service with one window of account "anna", whose stream is open while `open` is. */
function setup(options: { remoteError?: "QUEUE_CHANGED" | "MEDIA_NOT_FOUND"; answer?: boolean; answerMs?: number; graceMs?: number; resumeMs?: number; saved?: SavedSessions; now?: () => number } = {}) {
  const commands: Command[] = [];
  const remotes: any[] = [];
  const events: { event: string; data: any; targetId?: string; account?: string }[] = [];
  const streams = { open: true };
  const window = { transport: "idle" as string, positionMs: 0 };
  let service!: InstanceType<typeof PlaybackService>;
  service = new PlaybackService({
    discover: async () => [],
    publish: (event, data, targetId, account) => events.push({ event, data, ...(targetId && { targetId }), ...(account !== undefined && { account }) }),
    pollMs: 20,
    clientGraceMs: options.graceMs ?? 50,
    clientAnswerMs: options.answerMs ?? 200,
    ...(options.now && { now: options.now }),
    ...(options.saved && { saved: options.saved }),
    ...(options.resumeMs && { clientResumeMs: options.resumeMs }),
    clients: {
      has: (clientId, account) => streams.open && clientId === CLIENT && account === "anna",
      send: (clientId, account, event, data) => {
        if (!streams.open || clientId !== CLIENT || account !== "anna") return false;
        if (event === "playback.remote") {
          const { requestId } = data as { requestId: string };
          remotes.push(data);
          if (options.answer !== false) queueMicrotask(() => service.reportClient("anna", CLIENT, {
            requestId,
            ...(options.remoteError && { error: { code: options.remoteError, message: "Another queue" } }),
            state: { transport: "paused", trackId: "own", positionMs: 1 },
          }));
          return true;
        }
        if (event !== "playback.command") return false;
        const command = data as Command;
        commands.push(command);
        if (options.answer !== false) {
          if (command.type === "load") window.transport = command.autoplay ? "playing" : "paused";
          if (command.type === "play") window.transport = "playing";
          if (command.type === "pause") window.transport = "paused";
          if (command.type === "stop") window.transport = "stopped";
          if (command.positionMs !== undefined) window.positionMs = command.positionMs;
          queueMicrotask(() => service.reportClient("anna", CLIENT, {
            requestId: command.requestId,
            state: { transport: window.transport as "playing", positionMs: window.positionMs, durationMs: 60_000 },
          }));
        }
        return true;
      },
    },
  });
  return { service, commands, remotes, events, streams, window };
}

const register = (service: InstanceType<typeof PlaybackService>, name = "Desktop") =>
  service.registerClient("anna", CLIENT, { name, kind: "computer", formats: ["audio/flac"] });

test("a window becomes a target of its own account only", async () => {
  const { service, events } = setup();
  await register(service);
  assert.deepEqual(service.list("anna").map((target) => [target.id, target.type, target.name, target.kind]), [[TARGET, "jsmusicdb", "Desktop", "computer"]]);
  assert.deepEqual(service.list("bert"), []);
  assert.throws(() => service.session(TARGET, "bert"), (error: unknown) => error instanceof PlaybackError && error.code === "TARGET_NOT_FOUND");
  assert.throws(() => service.knownSession(TARGET, "bert"), (error: unknown) => error instanceof PlaybackError && error.code === "TARGET_NOT_FOUND");
  assert.deepEqual(events.map((event) => [event.event, event.account]), [["playback.target-added", "anna"]]);
  assert.throws(() => service.reportClient("bert", CLIENT, { state: { transport: "idle" } }), /not found/);
  service.stop();
});

test("a window registers only with its event stream open", async () => {
  const { service, streams } = setup();
  streams.open = false;
  await assert.rejects(register(service), (error: unknown) => error instanceof PlaybackError && error.code === "TARGET_UNAVAILABLE");
  await assert.rejects(service.registerClient("bert", CLIENT, { name: "B", kind: "phone" }), /event stream/);
  service.stop();
});

test("a new name updates the target", async () => {
  const { service, events } = setup();
  await register(service);
  await register(service, "Study");
  assert.equal(service.list("anna")[0]?.name, "Study");
  assert.deepEqual(events.map((event) => event.event), ["playback.target-added", "playback.target-updated"]);
  service.stop();
});

test("loading sends one command with the media path, the track, the next ones and who sent it", async () => {
  const { service, commands, events } = setup();
  await register(service);
  await service.session(TARGET, "anna", "Android phone").load({ ...track("01 The Leper Affinity.flac", "t1"), next: [track("02 Bleak.flac", "t2")], positionMs: 5000 });
  assert.equal(commands.length, 1);
  const [load] = commands;
  assert.equal(load?.type, "load");
  assert.match(load?.mediaPath ?? "", /^\/api\/media\/[\w-]+$/);
  assert.equal(load?.trackId, "t1");
  assert.deepEqual(load?.next, ["t2"]);
  assert.equal(load?.positionMs, 5000);
  assert.equal(load?.autoplay, true);
  assert.equal(load?.from, "Android phone");
  const state = events.find((event) => event.event === "playback.state");
  assert.equal(state?.account, "anna");
  assert.equal(state?.targetId, TARGET);
  await service.session(TARGET, "anna").pause();
  assert.deepEqual(commands.map((command) => [command.type, command.from]), [["load", "Android phone"], ["pause", undefined]]);
  service.stop();
});

test("positions are in the track, also for a track of a cue sheet", async () => {
  const { service, commands } = setup();
  await register(service);
  const session = service.session(TARGET, "anna");
  await session.load({ ...track("01 The Leper Affinity.flac", "t1", { segment: { startMs: 100_000, endMs: 160_000 } }), positionMs: 2000 });
  await session.seek(30_000);
  assert.deepEqual(commands[0]?.segment, { startMs: 100_000, endMs: 160_000 });
  assert.equal(commands[0]?.positionMs, 2000);
  assert.deepEqual([commands[1]?.type, commands[1]?.positionMs], ["seek", 30_000]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const state = session.state();
  assert.ok((state.positionMs ?? 0) >= 30_000 && (state.positionMs ?? 0) < 31_000, String(state.positionMs));
  service.stop();
});

test("tells how far a DAC player has loaded the track, also while it is paused", async () => {
  const { service, events } = setup();
  await register(service);
  const session = service.session(TARGET, "anna");
  await session.load({ ...track("01 The Leper Affinity.flac", "t1", { segment: { startMs: 100_000, endMs: 160_000 } }), next: [track("02 Bleak.flac", "t2")] });
  const report = (state: object) => service.reportClient("anna", CLIENT, { state: { transport: "playing", trackId: "t1", positionMs: 1000, durationMs: 60_000, ...state } });
  const until = async (event: string, bufferedMs: number) => {
    for (let i = 0; i < 100; i++) {
      if (events.some((each) => each.event === event && each.data.bufferedMs === bufferedMs)) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail(`no ${event} with ${bufferedMs}`);
  };
  report({ bufferedMs: 20_000 });
  await until("playback.position", 20_000);
  assert.equal(session.state().bufferedMs, 20_000);
  report({ transport: "paused", bufferedMs: 30_000 });
  await until("playback.state", 30_000);
  report({ transport: "paused", bufferedMs: 60_000 });
  await until("playback.state", 60_000);
  // the next track has loaded nothing until the player says so
  report({ trackId: "t2", positionMs: 0 });
  for (let i = 0; i < 100 && session.state().trackId !== "t2"; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(session.state().trackId, "t2");
  assert.equal(session.state().bufferedMs, undefined);
  service.stop();
});

test("a window that doesn't answer times out", async () => {
  const { service } = setup({ answer: false, answerMs: 30 });
  await register(service);
  await assert.rejects(service.session(TARGET, "anna").play(), (error: unknown) => error instanceof PlaybackError && error.code === "COMMAND_TIMEOUT");
  service.stop();
});

test("a refused command fails with the window's error", async () => {
  const { service } = setup({ answer: false });
  await register(service);
  const play = service.session(TARGET, "anna").play();
  service.reportClient("anna", CLIENT, { requestId: "r1", error: { code: "AUTOPLAY_BLOCKED", message: "Click once" }, state: { transport: "paused" } });
  await assert.rejects(play, (error: unknown) => error instanceof PlaybackError && error.code === "AUTOPLAY_BLOCKED" && error.status === 409);
  service.stop();
});

test("when the track ends, the window gets the next one", async () => {
  const { service, commands, events, window } = setup();
  await register(service);
  await service.session(TARGET, "anna").load({ ...track("01 The Leper Affinity.flac", "t1"), next: [track("02 Bleak.flac", "t2")] });
  service.reportClient("anna", CLIENT, { state: { transport: "playing", positionMs: 58_500, durationMs: 60_000 } });
  await new Promise((resolve) => setTimeout(resolve, 60));
  window.transport = "stopped";
  service.reportClient("anna", CLIENT, { state: { transport: "stopped", positionMs: 59_000, durationMs: 60_000 } });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(commands.map((command) => [command.type, command.trackId]), [["load", "t1"], ["load", "t2"]]);
  assert.ok(events.some((event) => event.event === "playback.ended" && event.data.trackId === "t1"));
  assert.equal(service.knownSession(TARGET, "anna").log()[0]?.trackId, "t1");
  service.stop();
});

test("taking over ends the session, logs what played and says why", async () => {
  const { service, events } = setup();
  await register(service);
  const session = service.session(TARGET, "anna");
  await session.load(track("01 The Leper Affinity.flac", "t1"));
  await new Promise((resolve) => setTimeout(resolve, 60));
  service.reportClient("anna", CLIENT, { error: { code: "TAKEN_OVER", message: "Taken over" }, state: { transport: "playing", positionMs: 3000 } });
  const last = events.filter((event) => event.event === "playback.state").at(-1);
  assert.deepEqual(last?.data, { transport: "stopped", reason: "TAKEN_OVER" });
  assert.equal(session.state().transport, "stopped");
  assert.equal(session.log()[0]?.trackId, "t1");
  service.stop();
});

test("a window goes some time after its stream closed, unless it comes back", async () => {
  const { service, events, streams } = setup({ graceMs: 40 });
  await register(service);
  streams.open = false;
  service.clientStreamClosed("anna", CLIENT);
  await new Promise((resolve) => setTimeout(resolve, 20));
  streams.open = true;
  service.clientStreamOpened("anna", CLIENT);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(service.list("anna").length, 1);
  streams.open = false;
  service.clientStreamClosed("anna", CLIENT);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(service.list("anna"), []);
  assert.deepEqual(events.at(-1), { event: "playback.target-removed", data: { targetId: TARGET }, targetId: TARGET, account: "anna" });
  service.stop();
});

test("unregistering removes the window at once; one that isn't there is no error", async () => {
  const { service } = setup();
  await register(service);
  service.unregisterClient("bert", CLIENT);
  assert.equal(service.list("anna").length, 1);
  service.unregisterClient("anna", CLIENT);
  assert.deepEqual(service.list("anna"), []);
  service.unregisterClient("anna", CLIENT);
  service.stop();
});

test("a discovery round leaves windows alone", async () => {
  const { service } = setup();
  await register(service);
  for (let round = 0; round < 7; round++) await service.discover();
  assert.equal(service.list("anna")[0]?.available, true);
  service.stop();
});

test("a command names the window that sent it, so it isn't played back on", async () => {
  const { service, commands } = setup();
  await register(service);
  await service.session(TARGET, "anna", "Android phone", "p9Xc2LmQ").play();
  await service.session(TARGET, "anna").pause();
  assert.deepEqual(commands.map((command) => command.fromTargetId), ["jsmusicdb:p9Xc2LmQ", undefined]);
  service.stop();
});

test("the whole playlist goes to the window, and so do changes to what follows", async () => {
  const { service, commands } = setup();
  await register(service);
  const playlist = { name: "Opeth", trackIds: ["t0", "t1", "t2"], index: 1 };
  const session = service.session(TARGET, "anna");
  await session.load({ ...track("01 The Leper Affinity.flac", "t1"), next: [track("02 Bleak.flac", "t2")], playlist });
  assert.deepEqual(commands[0]?.playlist, playlist);
  session.setNext([], { trackIds: ["t0", "t1"], index: 1 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(commands[1]?.type, "next");
  assert.deepEqual(commands[1]?.next, []);
  assert.deepEqual(commands[1]?.playlist, { trackIds: ["t0", "t1"], index: 1 });
  service.stop();
});

test("a window that moved on by itself is followed, without loading the track again", async () => {
  const { service, commands, events } = setup();
  await register(service);
  const session = service.session(TARGET, "anna");
  await session.load({ ...track("01 The Leper Affinity.flac", "t1"), next: [track("02 Bleak.flac", "t2")] });
  await new Promise((resolve) => setTimeout(resolve, 60));
  service.reportClient("anna", CLIENT, { state: { transport: "playing", trackId: "t2", positionMs: 300, durationMs: 60_000 } });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(commands.map((command) => command.type), ["load"]);
  assert.ok(events.some((event) => event.event === "playback.ended" && event.data.trackId === "t1"));
  assert.equal(session.log()[0]?.trackId, "t1");
  const state = session.state();
  assert.equal(state.trackId, "t2");
  assert.equal(state.transport, "playing");
  assert.ok((state.positionMs ?? 0) >= 300 && (state.positionMs ?? 0) < 1000, String(state.positionMs));
  // a track it doesn't know is no reason to follow
  service.reportClient("anna", CLIENT, { state: { transport: "playing", trackId: "elsewhere", positionMs: 0 } });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(session.state().trackId, "t2");
  service.stop();
});

test("a window that stops renewing its registration goes, even with its stream open", async () => {
  let now = 0;
  const { service, events } = setup({ now: () => now });
  await register(service);
  now = 60_000;
  service.reportClient("anna", CLIENT, { state: { transport: "idle" } });
  now = 120_000;
  service.sweepClients();
  assert.equal(service.list("anna").length, 1);
  await register(service);
  now = 200_000;
  service.sweepClients();
  assert.equal(service.list("anna").length, 1);
  now = 211_000;
  service.sweepClients();
  assert.deepEqual(service.list("anna"), []);
  assert.equal(events.at(-1)?.event, "playback.target-removed");
  service.stop();
});

const code = (expected: string) => (error: unknown) => error instanceof PlaybackError && error.code === expected;
const playing = { transport: "playing" as const, trackId: "t1", positionMs: 1000, durationMs: 60_000, shuffled: false, revision: "q1", index: 0 };
const queue = { name: "Opeth", trackIds: ["t1", "t2"] };

test("what a window plays goes to its account without the queue, and is there with it", async () => {
  let now = 0;
  const { service, events } = setup({ now: () => now });
  await register(service);
  assert.equal(service.list("anna")[0]?.nowPlaying, undefined);
  assert.throws(() => service.nowPlaying(TARGET, "anna"), code("TARGET_NOT_FOUND"));
  service.publishNowPlaying("anna", CLIENT, { ...playing, queue });
  assert.deepEqual(events.at(-1), { event: "playback.now-playing", data: playing, targetId: TARGET, account: "anna" });
  now = 5000;
  assert.deepEqual(service.list("anna")[0]?.nowPlaying, { ...playing, positionMs: 6000 });
  assert.deepEqual(service.nowPlaying(TARGET, "anna"), { ...playing, positionMs: 6000, queue });
  now = 80_000;
  assert.equal(service.nowPlaying(TARGET, "anna").positionMs, 60_000);
  service.publishNowPlaying("anna", CLIENT, { ...playing, transport: "paused", trackId: "t2", index: 1 });
  now = 90_000;
  assert.deepEqual(service.nowPlaying(TARGET, "anna"), { ...playing, transport: "paused", trackId: "t2", index: 1, queue });
  service.publishNowPlaying("anna", CLIENT, { transport: "idle" });
  assert.equal(service.list("anna")[0]?.nowPlaying, undefined);
  assert.throws(() => service.nowPlaying(TARGET, "anna"), code("TARGET_NOT_FOUND"));
  service.stop();
});

test("a revision whose queue the server doesn't have is refused, and what it had stays", async () => {
  const { service, events } = setup();
  await register(service);
  assert.throws(() => service.publishNowPlaying("anna", CLIENT, playing), code("QUEUE_CHANGED"));
  service.publishNowPlaying("anna", CLIENT, { ...playing, transport: "paused", queue });
  const before = events.length;
  assert.throws(() => service.publishNowPlaying("anna", CLIENT, { ...playing, revision: "q2" }), code("QUEUE_CHANGED"));
  assert.equal(events.length, before);
  assert.equal(service.nowPlaying(TARGET, "anna").revision, "q1");
  service.stop();
});

test("another account neither sees nor controls what a window plays", async () => {
  const { service, remotes } = setup();
  await register(service);
  service.publishNowPlaying("anna", CLIENT, { ...playing, queue });
  assert.throws(() => service.publishNowPlaying("bert", CLIENT, { transport: "idle" }), code("TARGET_NOT_FOUND"));
  assert.throws(() => service.nowPlaying(TARGET, "bert"), code("TARGET_NOT_FOUND"));
  await assert.rejects(service.remote(TARGET, "bert", { type: "pause" }), code("TARGET_NOT_FOUND"));
  assert.deepEqual(remotes, []);
  service.stop();
});

test("renewing a registration keeps what the window plays; removing it doesn't", async () => {
  const { service, events } = setup();
  await register(service);
  service.publishNowPlaying("anna", CLIENT, { ...playing, transport: "paused", queue });
  await register(service, "Study");
  assert.deepEqual(events.at(-1)?.data.target.nowPlaying, undefined);
  assert.equal(service.nowPlaying(TARGET, "anna").trackId, "t1");
  service.unregisterClient("anna", CLIENT);
  await register(service);
  assert.throws(() => service.nowPlaying(TARGET, "anna"), code("TARGET_NOT_FOUND"));
  service.stop();
});

test("a follower's command goes to the window with who sent it, once it can be followed", async () => {
  const { service, remotes } = setup();
  await register(service);
  await assert.rejects(service.remote(TARGET, "anna", { type: "next" }), code("TARGET_UNAVAILABLE"));
  service.publishNowPlaying("anna", CLIENT, { ...playing, queue });
  await service.remote(TARGET, "anna", { type: "next" }, "Android phone");
  await service.remote(TARGET, "anna", { type: "jump", revision: "q1", index: 1 });
  assert.deepEqual(remotes.map(({ requestId: _id, ...rest }) => rest), [
    { from: "Android phone", command: { type: "next" } },
    { command: { type: "jump", revision: "q1", index: 1 } },
  ]);
  service.stop();
});

test("a follower's command fails with the window's error, or without an answer", async () => {
  const refusing = setup({ remoteError: "QUEUE_CHANGED" });
  await register(refusing.service);
  refusing.service.publishNowPlaying("anna", CLIENT, { ...playing, queue });
  await assert.rejects(refusing.service.remote(TARGET, "anna", { type: "jump", revision: "q0", index: 1 }), code("QUEUE_CHANGED"));
  refusing.streams.open = false;
  await assert.rejects(refusing.service.remote(TARGET, "anna", { type: "play" }), code("TARGET_UNAVAILABLE"));
  refusing.service.stop();
  const silent = setup({ answer: false, answerMs: 30 });
  await register(silent.service);
  silent.service.publishNowPlaying("anna", CLIENT, { ...playing, queue });
  await assert.rejects(silent.service.remote(TARGET, "anna", { type: "play" }), code("COMMAND_TIMEOUT"));
  silent.service.stop();
});

test("tracks are added only to a window that said it takes them", async () => {
  const { service, remotes, events } = setup();
  await register(service);
  service.publishNowPlaying("anna", CLIENT, { ...playing, queue });
  assert.ok(!("append" in service.list("anna")[0]!.capabilities));
  await assert.rejects(service.remote(TARGET, "anna", { type: "append", trackIds: ["t8", "t9"] }), code("UNSUPPORTED_OPERATION"));
  assert.deepEqual(remotes, []);

  // updated meanwhile: it registers again, now with append
  await service.registerClient("anna", CLIENT, { name: "Desktop", kind: "computer", formats: ["audio/flac"], append: true });
  assert.equal(events.at(-1)?.event, "playback.target-updated");
  assert.equal(events.at(-1)?.data.target.capabilities.append, true);
  await service.remote(TARGET, "anna", { type: "append", trackIds: ["t8", "t9"] });
  assert.deepEqual(remotes.map(({ command }) => command), [{ type: "append", trackIds: ["t8", "t9"] }]);
  service.stop();
});

test("a window that has none of the added tracks says so", async () => {
  const { service } = setup({ remoteError: "MEDIA_NOT_FOUND" });
  await service.registerClient("anna", CLIENT, { name: "Desktop", kind: "computer", append: true });
  service.publishNowPlaying("anna", CLIENT, { ...playing, queue });
  await assert.rejects(service.remote(TARGET, "anna", { type: "append", trackIds: ["t8"] }), code("MEDIA_NOT_FOUND"));
  service.stop();
});

const loud = { replayGain: false };
const soft = { replayGain: true, balance: -0.25, equalizer: { preamp: -6.4, bands: [{ type: "low-shelf" as const, frequency: 105, q: 0.7, gain: 5.5 }] } };
const registerSound = (service: InstanceType<typeof PlaybackService>, sound = true) =>
  service.registerClient("anna", CLIENT, { name: "Desk", kind: "computer", formats: ["audio/flac"], sound });

test("a target gets its sound with the load, when it changes, and with the next track the server starts", async () => {
  const { service, commands, window } = setup();
  await registerSound(service);
  assert.equal(service.list("anna")[0]!.capabilities.sound, true);
  const session = service.session(TARGET, "anna", "Android phone");
  await session.load({ ...track("01 The Leper Affinity.flac", "t1"), next: [track("02 Bleak.flac", "t2")], sound: loud });
  await session.setSound(soft);
  assert.deepEqual(commands.map(({ type, sound }) => [type, sound]), [["load", loud], ["sound", soft]]);
  assert.equal(commands[1]?.from, "Android phone");

  await new Promise((resolve) => setTimeout(resolve, 60));
  window.transport = "stopped";
  service.reportClient("anna", CLIENT, { state: { transport: "playing", positionMs: 59_000, durationMs: 60_000 } });
  await new Promise((resolve) => setTimeout(resolve, 60));
  service.reportClient("anna", CLIENT, { state: { transport: "stopped", positionMs: 59_900, durationMs: 60_000 } });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual([commands[2]?.type, commands[2]?.trackId, commands[2]?.sound], ["load", "t2", soft]);

  // another app that sends none: what the last one had is gone
  await session.load(track("01 The Leper Affinity.flac", "t1"));
  assert.ok(!("sound" in commands.at(-1)!));
  service.stop();
});

test("a window that keeps its own sound never gets one", async () => {
  const { service, commands } = setup();
  await registerSound(service);
  await registerSound(service, false); // such as a player that now has its device to itself
  assert.ok(!("sound" in service.list("anna")[0]!.capabilities));
  const session = service.session(TARGET, "anna");
  await session.load({ ...track("01 The Leper Affinity.flac", "t1"), sound: soft });
  await assert.rejects(session.setSound(loud), code("UNSUPPORTED_OPERATION"));
  assert.deepEqual(commands.map((command) => [command.type, "sound" in command]), [["load", false]]);
  service.stop();
});

test("a sound for a target that plays nothing isn't sent", async () => {
  const { service, commands } = setup();
  await registerSound(service);
  await service.session(TARGET, "anna").setSound(soft);
  assert.deepEqual(commands, []);
  service.stop();
});

test("a target that can share its device is switched, also while it plays nothing", async () => {
  const { service, commands, events } = setup();
  const as = (output?: { mode: "exclusive" | "shared"; canSwitch?: boolean; problem?: string }) =>
    service.registerClient("anna", CLIENT, { name: "DAC", kind: "computer", ...(output && { output }) });
  await as();
  assert.ok(!("output" in service.list("anna")[0]!));
  await assert.rejects(service.setOutput(TARGET, "anna", "shared"), code("UNSUPPORTED_OPERATION"));
  await as({ mode: "shared" });
  await assert.rejects(service.setOutput(TARGET, "anna", "exclusive"), code("UNSUPPORTED_OPERATION"));
  await as({ mode: "exclusive", canSwitch: true });
  await assert.rejects(service.setOutput(TARGET, "bert", "shared"), code("TARGET_NOT_FOUND"));
  await service.setOutput(TARGET, "anna", "shared", "Phone");
  assert.deepEqual(commands.map(({ type, mode, from }) => [type, mode, from]), [["output", "shared", "Phone"]]);

  const problem = "The audio device is in use by another program.";
  await as({ mode: "exclusive", canSwitch: true, problem });
  assert.equal(events.at(-1)?.event, "playback.target-updated");
  assert.deepEqual(events.at(-1)?.data.target.output, { mode: "exclusive", canSwitch: true, problem });
  service.stop();
});

test("following leaves a session of Play on alone", async () => {
  const { service, events } = setup();
  await register(service);
  const session = service.session(TARGET, "anna");
  await session.load(track("01 The Leper Affinity.flac", "t1"));
  await new Promise((resolve) => setTimeout(resolve, 50));
  service.publishNowPlaying("anna", CLIENT, { ...playing, transport: "paused", queue });
  await service.remote(TARGET, "anna", { type: "pause" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  // the answer said paused, on another track: not the session's state
  assert.equal(session.state().transport, "playing");
  assert.equal(session.state().trackId, "t1");
  assert.ok(!events.some((event) => event.event === "playback.ended"));
  service.stop();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A window plays, and the server restarts: a new service, that knows only what is in the file. */
async function restarted(name: string, options: Parameters<typeof setup>[0] = {}) {
  const file = path.join(root, `${name}.json`);
  const before = setup({ saved: savedSessionsFile(file) });
  await register(before.service);
  const { mediaId } = await before.service.session(TARGET, "anna").load({
    ...track("01 The Leper Affinity.flac", "t1"),
    next: [track("02 Bleak.flac", "t2")],
    positionMs: 5000,
  });
  before.service.reportClient("anna", CLIENT, { state: { transport: "playing", trackId: "t1", positionMs: 5000, durationMs: 60_000 } });
  await sleep(60);
  before.service.stop();
  return { file, mediaId, ...setup({ saved: savedSessionsFile(file), ...options }) };
}

test("a window that plays on while the server restarts is followed again", async () => {
  const { service, events, commands, mediaId } = await restarted("follow");
  await register(service);
  const session = service.session(TARGET, "anna");
  const state = session.state();
  assert.deepEqual([state.transport, state.trackId, state.mediaId], ["playing", "t1", mediaId]);
  assert.ok((state.positionMs ?? 0) >= 5000 && (state.positionMs ?? 0) < 8000, String(state.positionMs));
  // the music wasn't touched
  assert.deepEqual(commands, []);
  await sleep(60);
  assert.ok(events.some(({ event, data }) => event === "playback.position" && data.mediaId === mediaId));

  // and on to the next track, by itself
  service.reportClient("anna", CLIENT, { state: { transport: "playing", trackId: "t2", positionMs: 100, durationMs: 60_000 } });
  await sleep(60);
  assert.ok(events.some(({ event, data }) => event === "playback.ended" && data.mediaId === mediaId));
  assert.equal(session.state().trackId, "t2");
  assert.deepEqual(session.log().map((entry) => entry.trackId), ["t1"]);
  service.stop();
});

test("a window that restarted with the server plays nothing any more", async () => {
  const { service, file } = await restarted("both", { resumeMs: 40 });
  await register(service);
  assert.equal(service.session(TARGET, "anna").state().transport, "playing");
  await sleep(80);
  assert.equal(service.session(TARGET, "anna").state().transport, "stopped");
  service.stop();
  assert.equal(savedSessionsFile(file).get(TARGET)?.snapshot.current, undefined);
});

test("what played is kept for the window's account only, and not after the window went", async () => {
  const { service, file } = await restarted("account");
  assert.equal(savedSessionsFile(file).get(TARGET)?.account, "anna");
  await register(service);
  service.unregisterClient("anna", CLIENT);
  assert.equal(savedSessionsFile(file).get(TARGET), undefined);
  await register(service);
  assert.equal(service.session(TARGET, "anna").state().transport, "idle");
  service.stop();
});

test("what played long ago, or a broken file, is nothing to go on with", async () => {
  const { file } = await restarted("old");
  assert.equal(savedSessionsFile(file, () => Date.now() + 25 * 60 * 60 * 1000).get(TARGET), undefined);
  writeFileSync(file, "{");
  assert.equal(savedSessionsFile(file).get(TARGET), undefined);
});
