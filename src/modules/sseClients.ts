import type { SSEStreamingApi } from "hono/streaming";
import createLogger from "./logger.ts";

type SseClient = SSEStreamingApi;
const clients = new Set<SseClient>();
const accounts = new Map<SseClient, string | undefined>();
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

export function registerSseClient(client: SseClient, account?: string): () => void {
  clients.add(client);
  accounts.set(client, account);
  return () => {
    clients.delete(client);
    accounts.delete(client);
  };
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
      clients.delete(client);
      accounts.delete(client);
    }
  }));
}
