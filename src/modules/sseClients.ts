import type { SSEStreamingApi } from "hono/streaming";
import createLogger from "./logger.ts";

type SseClient = SSEStreamingApi;
const clients = new Set<SseClient>();
const logger = createLogger("sse-clients");
let nextEventId = 0;

export interface SseEnvelope<T = unknown> {
  eventId: string;
  timestamp: string;
  data: T;
}

export async function writeSse(
  client: SseClient,
  event: string,
  data: unknown
): Promise<void> {
  const eventId = String(++nextEventId);
  const envelope: SseEnvelope = {
    eventId,
    timestamp: new Date().toISOString(),
    data,
  };
  await client.writeSSE({
    id: eventId,
    event,
    data: JSON.stringify(envelope),
  });
}

export function registerSseClient(client: SseClient): () => void {
  clients.add(client);
  return () => { clients.delete(client); };
}

export function hasSseClients(): boolean {
  return clients.size > 0;
}

export async function publishSse(event: string, data: unknown): Promise<void> {
  await Promise.all([...clients].map(async (client) => {
    try {
      await writeSse(client, event, data);
    } catch (error) {
      logger.warn(
        `Removing disconnected SSE client: ${error instanceof Error ? error.message : String(error)}`
      );
      clients.delete(client);
    }
  }));
}
