// A Cast device for tests, on a plain TCP socket in place of TLS: the
// receiver (status, launching the Default Media Receiver, volume) and its
// media player, which plays in real time and ends at durationMs.
import net from "node:net";
import type { AddressInfo } from "node:net";
import { DEFAULT_MEDIA_RECEIVER, encodeMessage, MessageReader, NAMESPACE } from "../../src/modules/playback/castv2.ts";

export interface FakeCastOptions {
  durationMs?: number;
  /** The volume can't be set, as on a TV streamer. */
  fixedVolume?: boolean;
  /** Content types its player fails to load. */
  refuses?: string[];
  /** Receiver apps it starts besides the Default Media Receiver; others fail, as when not registered. */
  apps?: string[];
}

export interface FakeCast {
  port: number;
  /** Every message it got, by its type. */
  received: { namespace: string; type: string; payload: Record<string, unknown> }[];
  state: { app?: { appId: string; transportId: string; sessionId: string } | undefined; contentId?: string; volume: number; muted: boolean };
  /** The user closes the media player on the TV. */
  closeApp(): void;
  close(): Promise<void>;
}

export async function startFakeCast(options: FakeCastOptions = {}): Promise<FakeCast> {
  const durationMs = options.durationMs ?? 60_000;
  const received: FakeCast["received"] = [];
  const state: FakeCast["state"] = { volume: 0.5, muted: false };
  const sockets = new Set<net.Socket>();
  let media: { id: number; playerState: string; idleReason?: string; baseMs: number; startedAt?: number | undefined; reported?: boolean } | undefined;
  let mediaSessionId = 0;
  let sessions = 0;

  const positionMs = () => {
    if (!media) return 0;
    const elapsed = media.playerState === "PLAYING" && media.startedAt !== undefined ? Date.now() - media.startedAt : 0;
    return Math.min(durationMs, media.baseMs + elapsed);
  };
  const tick = () => {
    if (media?.playerState === "PLAYING" && positionMs() >= durationMs) {
      media.baseMs = durationMs;
      media.playerState = "IDLE";
      media.idleReason = "FINISHED";
      media.startedAt = undefined;
    }
  };
  const receiverStatus = () => ({
    applications: state.app ? [{ displayName: "Receiver", ...state.app }] : [],
    volume: { level: state.volume, muted: state.muted, controlType: options.fixedVolume ? "fixed" : "attenuation" },
  });
  const mediaStatus = () => {
    tick();
    if (!media) return [];
    // after the end the player forgets the media: once IDLE(FINISHED), then nothing
    if (media.playerState === "IDLE") {
      if (media.reported) return [];
      media.reported = true;
    }
    return [{
      mediaSessionId: media.id,
      playerState: media.playerState,
      ...(media.idleReason && { idleReason: media.idleReason }),
      currentTime: positionMs() / 1000,
      media: { duration: durationMs / 1000 },
    }];
  };

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    const reader = new MessageReader();
    const reply = (to: string, from: string, namespace: string, payload: object) =>
      socket.write(encodeMessage(from, to, namespace, payload));
    socket.on("data", (chunk: Buffer) => {
      for (const message of reader.push(chunk)) {
        const payload = message.data ?? {};
        const type = String(payload.type ?? "");
        received.push({ namespace: message.namespace, type, payload });
        const requestId = payload.requestId;
        const answer = (namespace: string, body: object) => reply(message.source, message.destination, namespace, { ...body, requestId });
        if (message.namespace === NAMESPACE.heartbeat && type === "PING") reply(message.source, message.destination, NAMESPACE.heartbeat, { type: "PONG" });
        if (message.namespace === NAMESPACE.receiver) {
          if (type === "GET_STATUS") answer(NAMESPACE.receiver, { type: "RECEIVER_STATUS", status: receiverStatus() });
          if (type === "LAUNCH") {
            const appId = String(payload.appId);
            if (appId !== DEFAULT_MEDIA_RECEIVER && !options.apps?.includes(appId)) {
              answer(NAMESPACE.receiver, { type: "LAUNCH_ERROR", reason: "NOT_FOUND" });
              continue;
            }
            sessions++;
            state.app = { appId, transportId: `web-${sessions}`, sessionId: `session-${sessions}` };
            media = undefined;
            // the status comes without the request's id, as from a real device
            setTimeout(() => reply(message.source, "receiver-0", NAMESPACE.receiver, { type: "RECEIVER_STATUS", requestId: 0, status: receiverStatus() }), 20);
          }
          if (type === "SET_VOLUME") {
            const volume = payload.volume as { level?: number; muted?: boolean };
            if (typeof volume.level === "number") state.volume = volume.level;
            if (typeof volume.muted === "boolean") state.muted = volume.muted;
            answer(NAMESPACE.receiver, { type: "RECEIVER_STATUS", status: receiverStatus() });
          }
        }
        if (message.namespace === NAMESPACE.media && state.app && message.destination === state.app.transportId) {
          if (type === "LOAD") {
            const content = payload.media as { contentId: string; contentType: string };
            if (options.refuses?.includes(content.contentType)) {
              answer(NAMESPACE.media, { type: "LOAD_FAILED", detailedErrorCode: 104 });
              continue;
            }
            state.contentId = content.contentId;
            media = { id: ++mediaSessionId, playerState: payload.autoplay ? "PLAYING" : "PAUSED", baseMs: Number(payload.currentTime ?? 0) * 1000 };
            if (payload.autoplay) media.startedAt = Date.now();
            answer(NAMESPACE.media, { type: "MEDIA_STATUS", status: mediaStatus() });
            continue;
          }
          if (type !== "GET_STATUS" && (!media || payload.mediaSessionId !== media.id)) {
            answer(NAMESPACE.media, { type: "INVALID_REQUEST", reason: "INVALID_MEDIA_SESSION_ID" });
            continue;
          }
          if (media && type === "PLAY" && media.playerState !== "PLAYING") {
            media.playerState = "PLAYING";
            media.startedAt = Date.now();
          }
          if (media && type === "PAUSE" && media.playerState === "PLAYING") {
            media.baseMs = positionMs();
            media.playerState = "PAUSED";
            media.startedAt = undefined;
          }
          if (media && type === "SEEK") {
            media.baseMs = Number(payload.currentTime) * 1000;
            if (media.playerState === "PLAYING") media.startedAt = Date.now();
          }
          if (media && type === "STOP") {
            media.playerState = "IDLE";
            media.idleReason = "CANCELLED";
            media.startedAt = undefined;
          }
          answer(NAMESPACE.media, { type: "MEDIA_STATUS", status: mediaStatus() });
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    received,
    state,
    closeApp: () => {
      const app = state.app;
      if (!app) return;
      state.app = undefined;
      media = undefined;
      for (const socket of sockets) socket.write(encodeMessage(app.transportId, "sender-0", NAMESPACE.connection, { type: "CLOSE" }));
    },
    close: () => new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}
