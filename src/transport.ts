// The Windows launcher verifies listener ownership before handing us a port.
// Keep a single browser connection. Never reconnect to a port after it closes.
type Pending = { finish: (result?: unknown) => void; session?: string };
export type Rpc = <T>(method: string, params?: Record<string, unknown>, session?: string) => Promise<T>;

export function localEndpoint(port: number, endpoint: unknown): string {
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || typeof endpoint !== 'string') {
    throw new Error('Invalid local endpoint');
  }
  const prefix = 'ws://127.0.0.1:' + port;
  if (!endpoint.startsWith(prefix + '/') || !/^\/devtools\/browser\/[a-f\d-]{16,64}$/i.test(endpoint.slice(prefix.length))) {
    throw new Error('Unexpected browser endpoint');
  }
  return endpoint;
}

export async function browserEndpoint(port: number) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid port');
  const response = await fetch('http://127.0.0.1:' + port + '/json/version', {
    redirect: 'error', signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) throw new Error('Desktop unavailable');
  const version = await response.json() as { webSocketDebuggerUrl?: string };
  return localEndpoint(port, version.webSocketDebuggerUrl);
}

export async function connect(port: number, expectedPath?: string) {
  const endpoint = await browserEndpoint(port);
  if (expectedPath && new URL(endpoint).pathname !== expectedPath) throw new Error('Wrong profile');
  const socket = new WebSocket(endpoint);
  const calls = new Map<number, Pending>();
  const lifetime = new AbortController();
  let sequence = 0;
  function close() {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    for (const entry of calls.values()) entry.finish();
    socket.close();
  }
  socket.addEventListener('close', close);
  socket.addEventListener('error', close);
  socket.addEventListener('message', event => {
    if (typeof event.data !== 'string') return;
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    const pending = calls.get(message?.id);
    if (!pending || pending.session !== message.sessionId) return;
    pending.finish(message.error ? undefined : message.result);
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(close, 3000);
    const failed = () => { clearTimeout(timer); reject(new Error('Desktop unavailable')); };
    lifetime.signal.addEventListener('abort', failed, { once: true });
    socket.addEventListener('open', () => {
      clearTimeout(timer);
      lifetime.signal.removeEventListener('abort', failed);
      resolve();
    }, { once: true });
  });
  const rpc: Rpc = <T>(method: string, params = {}, sessionId?: string) =>
    new Promise<T>((resolve, reject) => {
      if (socket.readyState !== WebSocket.OPEN) return reject(new Error('Disconnected'));
      const id = ++sequence;
      const timer = setTimeout(() => finish(), 3500);
      function finish(result?: unknown) {
        clearTimeout(timer);
        calls.delete(id);
        if (result === undefined) reject(new Error('Desktop request failed'));
        else resolve(result as T);
      }
      calls.set(id, { finish, session: sessionId });
      try { socket.send(JSON.stringify({ id, method, params, sessionId })); } catch { finish(); }
    });
  return { rpc, close, signal: lifetime.signal };
}
