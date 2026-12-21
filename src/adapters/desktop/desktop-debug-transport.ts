import { desktopRequests } from './desktop-requests.ts';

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

async function browserEndpoint(port: number) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid port');
  const response = await fetch('http://127.0.0.1:' + port + '/json/version', {
    redirect: 'error', signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) throw new Error('Desktop unavailable');
  const version = await response.json() as { webSocketDebuggerUrl?: string };
  return localEndpoint(port, version.webSocketDebuggerUrl);
}

export async function connect(port: number, expectedPath: string) {
  const endpoint = await browserEndpoint(port);
  if (new URL(endpoint).pathname !== expectedPath) throw new Error('Wrong profile');
  const socket = new WebSocket(endpoint);
  const lifetime = new AbortController();
  const { rpc, reply } = desktopRequests(lifetime.signal, 3500, message => {
    if (socket.readyState !== WebSocket.OPEN) throw new Error('Disconnected');
    socket.send(JSON.stringify(message));
  });
  function close() {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    socket.close();
  }
  socket.addEventListener('close', close);
  socket.addEventListener('error', close);
  socket.addEventListener('message', event => {
    if (typeof event.data !== 'string') return;
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (message) reply(message.id, message.error ? undefined : message.result, message.sessionId);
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
  return { rpc, close, signal: lifetime.signal };
}
