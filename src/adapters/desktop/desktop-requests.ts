export type Rpc = <T>(method: string, params?: Record<string, unknown>, session?: string) => Promise<T>;
type Request = { id: number; method: string; params: Record<string, unknown>; sessionId?: string };
type Pending = { finish(value?: unknown): void; sessionId?: string };

// Each transport owns its sequence and pending calls, including across worker swaps.
export function desktopRequests(signal: AbortSignal, timeout: number, send: (request: Request) => void) {
  const pending = new Map<number, Pending>();
  let sequence = 0;
  signal.addEventListener('abort', () => {
    for (const call of pending.values()) call.finish();
  }, { once: true });

  const rpc: Rpc = <T>(method: string, params = {}, sessionId?: string) =>
    new Promise<T>((resolve, reject) => {
      if (signal.aborted) return reject(new Error('Disconnected'));
      const id = ++sequence;
      const timer = setTimeout(finish, timeout);
      function finish(value?: unknown) {
        clearTimeout(timer);
        pending.delete(id);
        if (value === undefined) reject(new Error('Desktop request failed'));
        else resolve(value as T);
      }
      pending.set(id, { finish, sessionId });
      try { send({ id, method, params, sessionId }); }
      catch { finish(); }
    });
  function reply(id: number, value: unknown, sessionId: string | undefined) {
    const call = pending.get(id);
    if (call && call.sessionId === sessionId) call.finish(value);
  }
  // Each worker port is already scoped by the host. Its wire format only echoes the ID.
  function portReply(id: number, value: unknown) { pending.get(id)?.finish(value); }
  return { rpc, reply, portReply };
}
