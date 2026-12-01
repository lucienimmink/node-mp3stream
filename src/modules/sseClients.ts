import type { SSEStreamingApi } from "hono/streaming";

type SseClient = SSEStreamingApi;
const clients = new Set<SseClient>();

export function registerSseClient(client: SseClient): () => void {
  clients.add(client);
  return () => { clients.delete(client); };
}

export function hasSseClients(): boolean {
  return clients.size > 0;
}

export async function publishSse(event: string, data: string): Promise<void> {
  await Promise.all([...clients].map(async (client) => {
    try {
      await client.writeSSE({ event, data });
    } catch {
      // A broken connection is removed from the active client set.
      clients.delete(client);
    }
  }));
}
