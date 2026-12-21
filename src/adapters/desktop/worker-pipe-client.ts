import type { MessagePort } from 'node:worker_threads';
import type { Rpc } from './desktop-debug-transport.ts';

// Each release receives one private MessagePort. The owning process keeps
// the actual browser pipes open across worker replacement and rollback.
export function pipeClient(port: MessagePort) {
  const pending = new Map<number, (value?: unknown) => void>();
  const lifetime = new AbortController();
  let sequence = 0;
  port.on('close', () => {
    lifetime.abort();
    for (const finish of pending.values()) finish();
  });
  port.on('message', ({ id, value }) => pending.get(id)?.(value));
  const rpc: Rpc = <T>(method: string, params: Record<string, unknown> = {}, sessionId?: string) =>
    new Promise<T>((resolve, reject) => {
      if (lifetime.signal.aborted) return reject(new Error('Pipe unavailable'));
      const id = ++sequence;
      const timer = setTimeout(() => finish(), 4500);
      function finish(value?: unknown) {
        pending.delete(id);
        clearTimeout(timer);
        if (value === undefined) reject(new Error('Desktop request failed'));
        else resolve(value as T);
      }
      pending.set(id, finish);
      try { port.postMessage({ id, method, params, sessionId }); }
      catch { finish(); }
    });
  return { rpc, signal: lifetime.signal };
}
