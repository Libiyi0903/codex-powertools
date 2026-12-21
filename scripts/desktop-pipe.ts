import { MessageChannel } from 'node:worker_threads';
import type { Readable, Writable } from 'node:stream';
import type { Rpc } from '../src/adapters/desktop/desktop-debug-transport.ts';

export type DesktopPipe = { rpc: Rpc; signal: AbortSignal; close(): void };

// Chrome DevTools pipe transport uses NUL-terminated JSON in both directions.
// Only the parent and the specific child it launched own these handles.
export function desktopPipe(write: Writable, read: Readable): DesktopPipe {
  const channel = new AbortController();
  const pending = new Map<number, { finish(value?: unknown): void; sessionId?: string }>();
  const limit = 8 * 1024 * 1024;
  let sequence = 0, bytes = 0;
  let parts: Buffer[] = [];
  function close() {
    if (channel.signal.aborted) return;
    channel.abort();
    parts = [];
    for (const call of pending.values()) call.finish();
    write.destroy();
    read.destroy();
  }
  for (const stream of [write, read]) {
    stream.once('error', close);
    stream.once('close', close);
  }
  read.once('end', close);
  read.on('data', (chunk: Buffer) => {
    for (let start = 0; start < chunk.length;) {
      const end = chunk.indexOf(0, start);
      const part = chunk.subarray(start, end < 0 ? undefined : end);
      bytes += part.length;
      if (bytes > limit) return close();
      parts.push(part);
      if (end < 0) return;
      const frame = Buffer.concat(parts, bytes);
      bytes = 0;
      parts = [];
      start = end + 1;
      if (!frame.length) continue;
      let message;
      try { message = JSON.parse(frame.toString('utf8')); }
      catch { return close(); }
      if (!message || !Number.isSafeInteger(message.id)) continue;
      const call = pending.get(message.id);
      if (!call || call.sessionId !== message.sessionId) continue;
      call.finish(message.error ? undefined : message.result);
    }
  });
  const rpc: Rpc = <T>(method: string, params = {}, sessionId?: string) =>
    new Promise<T>((resolve, reject) => {
      if (channel.signal.aborted || !write.writable) return reject(new Error('Disconnected'));
      const id = ++sequence;
      const timer = setTimeout(() => finish(), 3500);
      function finish(value?: unknown) {
        clearTimeout(timer);
        pending.delete(id);
        if (value === undefined) reject(new Error('Desktop request failed'));
        else resolve(value as T);
      }
      pending.set(id, { finish, sessionId });
      try { write.write(JSON.stringify({ id, method, params, sessionId }) + '\0'); }
      catch { finish(); }
    });
  return { rpc, signal: channel.signal, close };
}

// A worker only sees its own attached page sessions. Closing a failed release
// must not close the browser transport or detach the replacement's targets.
export function releaseChannel(pipe: DesktopPipe) {
  const { port1, port2 } = new MessageChannel();
  const sessions = new Set<string>();
  let closed = false;
  const detach = (sessionId: string) =>
    pipe.rpc('Target.detachFromTarget', { sessionId }).catch(() => {});
  function close() {
    if (closed) return;
    closed = true;
    pipe.signal.removeEventListener('abort', close);
    port1.close();
    for (const id of sessions) void detach(id);
    sessions.clear();
  }
  port1.on('close', close);
  port1.on('message', async ({ id, method, params, sessionId }) => {
    if (closed) return;
    try {
      if ((sessionId && !sessions.has(sessionId)) ||
          (method === 'Target.detachFromTarget' && !sessions.has(params?.sessionId))) throw new Error('Wrong scope');
      const value = await pipe.rpc<{ sessionId?: string }>(method, params, sessionId);
      if (method === 'Target.attachToTarget' && value.sessionId) {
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
