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

const { PlaybackService } = await import("../../src/modules/playback/service.ts");
const { PlaybackError } = await import("../../src/modules/playback/errors.ts");
type Command = { requestId: string; type: string; from?: string; fromTargetId?: string; playlist?: { name?: string; trackIds: string[]; index: number }; mediaPath?: string; trackId?: string; positionMs?: number; autoplay?: boolean; next?: string[]; segment?: { startMs: number; endMs?: number } };

after(() => rmSync(root, { recursive: true, force: true }));

const CLIENT = "k1F3s9aQ";
const TARGET = `jsmusicdb:${CLIENT}`;
const track = (file: string, id: string, extra: object = {}) => ({
  source: { type: "library" as const, path: `Opeth/${file}`, ...extra },
  metadata: { id, title: file, durationMs: 60_000 },
});

/** A service with one window of account "anna", whose stream is open while `open` is. */
function setup(options: { answer?: boolean; answerMs?: number; graceMs?: number; now?: () => number } = {}) {
  const commands: Command[] = [];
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
    clients: {
      has: (clientId, account) => streams.open && clientId === CLIENT && account === "anna",
      send: (clientId, account, event, data) => {
        if (!streams.open || clientId !== CLIENT || account !== "anna" || event !== "playback.command") return false;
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
  return { service, commands, events, streams, window };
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
