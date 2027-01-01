/**
 * Module: Family Chat SSE Hub
 * Purpose: In-memory pub/sub for live chat updates over Server-Sent Events (SSE).
 *          Delivers lightweight JSON events to connected household members who
 *          participate in the affected conversation.
 * Dependencies: node:http (types only)
 */
import type { ServerResponse } from 'node:http';

const HEARTBEAT_MS = 25_000;

type ClientEntry = {
  res: ServerResponse;
  timer: ReturnType<typeof setInterval>;
};

const clientsByUser = new Map<number, Set<ClientEntry>>();

function writeChunk(res: ServerResponse, chunk: string): boolean {
  if (res.writableEnded || res.destroyed) return false;
  try {
    res.write(chunk);
    return true;
  } catch {
    return false;
  }
}

export function subscribeChatEvents(userId: number, res: ServerResponse): () => void {
  const uid = Number(userId);
  let bucket = clientsByUser.get(uid);
  if (!bucket) {
    bucket = new Set();
    clientsByUser.set(uid, bucket);
  }

  const cleanup = () => {
    clearInterval(entry.timer);
    const set = clientsByUser.get(uid);
    if (set) {
      set.delete(entry);
      if (set.size === 0) clientsByUser.delete(uid);
    }
  };

  const entry: ClientEntry = {
    res,
    timer: setInterval(() => {
      if (!writeChunk(res, ': ping\n\n')) cleanup();
    }, HEARTBEAT_MS),
  };
  entry.timer.unref?.();

  bucket.add(entry);
  writeChunk(res, 'event: connected\ndata: {}\n\n');

  res.on('close', cleanup);
  res.on('error', cleanup);
  return cleanup;
}

export function publishChatEvent(
  recipientUserIds: Iterable<number>,
  event: string,
  payload: Record<string, unknown>,
): void {
  const serialized = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  const seen = new Set<number>();
  for (const rawId of recipientUserIds) {
    const uid = Number(rawId);
    if (!Number.isFinite(uid) || seen.has(uid)) continue;
    seen.add(uid);
    const bucket = clientsByUser.get(uid);
    if (!bucket) continue;
    for (const entry of [...bucket]) {
      if (!writeChunk(entry.res, serialized)) {
        clearInterval(entry.timer);
        bucket.delete(entry);
      }
    }
    if (bucket.size === 0) clientsByUser.delete(uid);
  }
}

