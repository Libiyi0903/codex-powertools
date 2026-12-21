import type { MessagePort } from 'node:worker_threads';
import { desktopRequests } from './desktop-requests.ts';

// Each release receives one private MessagePort. The owning process keeps
// the actual browser pipes open across worker replacement and rollback.
export function pipeClient(port: MessagePort) {
  const lifetime = new AbortController();
  const { rpc, portReply } = desktopRequests(lifetime.signal, 4500, message => port.postMessage(message));
  port.on('close', () => lifetime.abort());
  port.on('message', ({ id, value }) => portReply(id, value));
  return { rpc, signal: lifetime.signal };
}
