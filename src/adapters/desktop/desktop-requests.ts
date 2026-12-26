export type Rpc = <T>(method: string, params?: Record<string, unknown>, session?: string) => Promise<T>;
type Request = { id: number; method: string; params: Record<string, unknown>; sessionId?: string };
type Pending = { finish(value?: unknown): void; sessionId?: string };

// Each transport owns its sequence and pending calls, including across worker swaps.
export function desktopRequests(signal: AbortSignal, timeout: number, send: (request: Request) => void,
    onDetached?: (sessionId: string) => void) {
  const pending = new Map<number, Pending>();
  // Release channels remove ownership on detach. Keep a bounded history for
  // direct callers and cleanup already queued by the old renderer.
  const retired = new Set<string>();
  let sequence = 0;
  signal.addEventListener('abort', () => {
    for (const call of pending.values()) call.finish();
    retired.clear();
  }, { once: true });

  function detached(sessionId: string) {
    if (!sessionId || retired.has(sessionId)) return;
    if (retired.size >= 256) retired.delete(retired.values().next().value!);
    retired.add(sessionId);
    for (const call of pending.values()) if (call.sessionId === sessionId) call.finish();
    onDetached?.(sessionId);
  }

  const rpc: Rpc = <T>(method: string, params: Record<string, unknown> = {}, sessionId?: string) =>
    new Promise<T>((resolve, reject) => {
      if (signal.aborted) return reject(new Error('Disconnected'));
      if ((sessionId && retired.has(sessionId)) || (method === 'Target.detachFromTarget' &&
          typeof params.sessionId === 'string' && retired.has(params.sessionId))) {
        return reject(new Error('Detached session'));
      }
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
  function reply(id: number, value: unknown, sessionId: string | undefined, errorCode?: number) {
    const call = pending.get(id);
    // Chromium reports an unknown child session from the root. Its request
    // ID is unique on this transport. Never accept a value without its scope.
    if (call?.sessionId && sessionId === undefined && value === undefined && errorCode === -32001) {
      return detached(call.sessionId);
    }
    if (call && call.sessionId === sessionId) call.finish(value);
  }
  // Each worker port is already scoped by the host. Its wire format only echoes the ID.
  function portReply(id: number, value: unknown) { pending.get(id)?.finish(value); }
  return { rpc, reply, portReply, detached, isDetached: (sessionId: string) => retired.has(sessionId) };
}
