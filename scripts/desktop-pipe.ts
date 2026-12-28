import { MessageChannel } from 'node:worker_threads';
import type { Readable, Writable } from 'node:stream';
import { desktopRequests, type Rpc } from '../src/adapters/desktop/desktop-requests.ts';

export type DesktopPipe = {
  rpc: Rpc; signal: AbortSignal; close(): void;
  onDetached?(handler: (sessionId: string) => void): () => void;
  isDetached?(sessionId: string): boolean;
};

// Chrome DevTools pipe transport uses NUL-terminated JSON in both directions.
// Only the parent and the specific child it launched own these handles.
export const desktopRequestTimeoutMs = 3500;
export function desktopPipe(write: Writable, read: Readable): DesktopPipe {
  const channel = new AbortController();
  const listeners = new Set<(sessionId: string) => void>();
  const { rpc, reply, detached, isDetached } = desktopRequests(channel.signal, desktopRequestTimeoutMs, message => {
    if (!write.writable) throw new Error('Disconnected');
    write.write(JSON.stringify(message) + '\0');
  }, sessionId => {
    for (const listener of listeners) listener(sessionId);
  });
  const limit = 8 * 1024 * 1024;
  let bytes = 0;
  let parts: Buffer[] = [];
  // Disconnecting the physical debugging pipe can quit Electron. Stop
  // decoding on protocol failure but drain the stream until its owner exits.
  function fail() {
    if (channel.signal.aborted) return;
    channel.abort();
    listeners.clear();
    parts = [];
  }
  function close() {
    fail();
    write.destroy();
    read.destroy();
  }
  for (const stream of [write, read]) {
    stream.on('error', fail);
    stream.once('close', fail);
  }
  read.once('end', fail);
  read.on('data', (chunk: Buffer) => {
    if (channel.signal.aborted) return;
    for (let start = 0; start < chunk.length;) {
      const end = chunk.indexOf(0, start);
      const part = chunk.subarray(start, end < 0 ? undefined : end);
      bytes += part.length;
      if (bytes > limit) return fail();
      parts.push(part);
      if (end < 0) return;
      const frame = Buffer.concat(parts, bytes);
      bytes = 0;
      parts = [];
      start = end + 1;
      if (!frame.length) continue;
      let message;
      try { message = JSON.parse(frame.toString('utf8')); }
      catch { return fail(); }
      if (message?.method === 'Target.detachedFromTarget' && message.sessionId === undefined &&
          message.id === undefined && typeof message.params?.sessionId === 'string' &&
          message.params.sessionId.length <= 256) {
        detached(message.params.sessionId);
        continue;
      }
      if (!message || !Number.isSafeInteger(message.id)) continue;
      reply(message.id, message.error ? undefined : message.result, message.sessionId,
        message.result === undefined ? message.error?.code : undefined);
    }
  });
  return { rpc, signal: channel.signal, close, isDetached,
    onDetached(handler) {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
  };
}

// A worker only sees its own attached page sessions. Closing a failed release
// must not close the browser transport or detach the replacement's targets.
export function releaseChannel(pipe: DesktopPipe, permit?: (method: string) => boolean) {
  const { port1, port2 } = new MessageChannel();
  const sessions = new Set<string>();
  const unsubscribe = pipe.onDetached?.(sessionId => {
    if (sessions.delete(sessionId)) port1.postMessage({ detached: sessionId });
  });
  let closed = false;
  const detach = (sessionId: string) =>
    pipe.rpc('Target.detachFromTarget', { sessionId }).catch(() => {});
  function close() {
    if (closed) return;
    closed = true;
    unsubscribe?.();
    pipe.signal.removeEventListener('abort', close);
    port1.close();
    for (const id of sessions) void detach(id);
    sessions.clear();
  }
  port1.on('close', close);
  port1.on('message', async packet => {
    if (closed || !packet || typeof packet !== 'object') return;
    const { id, method, params, sessionId } = packet;
    try {
      if (permit && !permit(method)) throw new Error('Operation not available during preparation');
      if ((sessionId && !sessions.has(sessionId)) ||
          (method === 'Target.detachFromTarget' && !sessions.has(params?.sessionId))) throw new Error('Wrong scope');
      const value = await pipe.rpc<{ sessionId?: string }>(method, params, sessionId);
      if (method === 'Target.attachToTarget' && value.sessionId) {
        // The detach may follow the attach reply in the same read.
        if (pipe.isDetached?.(value.sessionId)) throw new Error('Detached session');
        if (closed) return void detach(value.sessionId);
        sessions.add(value.sessionId);
      }
      if (method === 'Target.detachFromTarget') sessions.delete(params.sessionId);
      if (!closed) port1.postMessage({ id, value });
    } catch { if (!closed) port1.postMessage({ id }); }
  });
  pipe.signal.addEventListener('abort', close, { once: true });
  if (pipe.signal.aborted) close();
  return { port: port2, close };
}
