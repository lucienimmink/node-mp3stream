import type { SSEStreamingApi } from "hono/streaming";
import createLogger from "./logger.ts";

type SseClient = SSEStreamingApi;
const clients = new Set<SseClient>();
const accounts = new Map<SseClient, string | undefined>();
/** The JSMusicDB window a stream belongs to, by the client id it opened with. */
const clientIds = new Map<SseClient, string>();
const logger = createLogger("sse-clients");
let nextEventId = 0;

export interface SseEnvelope<T = unknown> {
  eventId: string;
  timestamp: string;
  /** The playback target a `playback.*` event is about. */
  targetId?: string;
  data: T;
}

export async function writeSse(
  client: SseClient,
  event: string,
  data: unknown,
  targetId?: string
): Promise<void> {
  const eventId = String(++nextEventId);
  const envelope: SseEnvelope = {
    eventId,
    timestamp: new Date().toISOString(),
    ...(targetId !== undefined && { targetId }),
    data,
  };
  await client.writeSSE({
    id: eventId,
    event,
    data: JSON.stringify(envelope),
  });
}

export function registerSseClient(client: SseClient, account?: string, clientId?: string): () => void {
  clients.add(client);
  accounts.set(client, account);
  if (clientId !== undefined) clientIds.set(client, clientId);
  return () => forget(client);
}

function forget(client: SseClient): void {
  clients.delete(client);
  accounts.delete(client);
  clientIds.delete(client);
}

function streamsOf(clientId: string, account: string | undefined): SseClient[] {
  return [...clients].filter((client) => clientIds.get(client) === clientId && accounts.get(client) === account);
}

/** Whether the window has an event stream open, signed in to this account. */
export function hasClientStream(clientId: string, account: string | undefined): boolean {
  return streamsOf(clientId, account).length > 0;
}

/** Sends an event to one window only; false when it has no stream open. */
export function sendToClient(clientId: string, account: string | undefined, event: string, data: unknown, targetId?: string): boolean {
  const streams = streamsOf(clientId, account);
  for (const client of streams) {
    writeSse(client, event, data, targetId).catch((error: unknown) => {
      logger.warn(`Removing disconnected SSE client: ${error instanceof Error ? error.message : String(error)}`);
      forget(client);
    });
  }
  return streams.length > 0;
}

export function hasSseClients(): boolean {
  return clients.size > 0;
}

export async function publishSse(event: string, data: unknown, account?: string, targetId?: string): Promise<void> {
  const targets = [...clients].filter((client) => account === undefined || accounts.get(client) === account);
  await Promise.all(targets.map(async (client) => {
    try {
      await writeSse(client, event, data, targetId);
    } catch (error) {
      logger.warn(
        `Removing disconnected SSE client: ${error instanceof Error ? error.message : String(error)}`
      );
      forget(client);
    }
  }));
}
