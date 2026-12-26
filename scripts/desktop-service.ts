import { desktopRequests } from '../src/adapters/desktop/desktop-requests.ts';
import { controls, runHost } from './desktop-plugin-host.ts';
import { desktopActivity } from './desktop-activity.ts';
import { isMode } from './desktop-guardian.ts';
import { recordFault } from './desktop-faults.ts';
import type { DesktopPipe } from './desktop-pipe.ts';

// Separate Node process. It never owns or opens a desktop pipe.
export function serviceConnection(): DesktopPipe {
  if (!process.send || !process.connected) throw new Error('Missing guardian');
  const lifetime = new AbortController();
  const close = () => lifetime.abort();
  const listeners = new Set<(id: string) => void>();
  const { rpc, portReply, detached, isDetached } = desktopRequests(lifetime.signal, 4500, packet => {
    if (!process.connected) throw new Error('Guardian disconnected');
    process.send!(packet, (error: Error | null) => { if (error) close(); });
  }, session => {
    for (const listener of listeners) listener(session);
  });
  process.once('disconnect', close);
  process.on('message', packet => {
    if (!packet || typeof packet !== 'object') return;
    if ('detached' in packet && typeof packet.detached === 'string') return detached(packet.detached);
    const { id, value } = packet as { id: number; value?: unknown };
    portReply(id, value);
  });
  return { rpc, signal: lifetime.signal, close, isDetached,
    onDetached(handler) {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
  };
}

// The guardian only needs the control intent or a failed release key. Never
// send the status file, process arguments or any page contents on this path.
export function serviceControls(root: string, run: string) {
  return controls(root, run, mode => new Promise<void>((resolve, reject) => {
    if (!process.connected) return reject(new Error('Guardian unavailable'));
    const message = mode === 'stop' ? { stopped: true } : { mode };
    process.send!(message, (error: Error | null) => error ? reject(error) : resolve());
  }));
}

if (import.meta.main && process.send) {
  const [, , root, version, run, mode] = process.argv;
  if (!root || !run || !/^[a-f0-9-]{36}$/.test(run) || !isMode(mode)) throw new Error('Missing service arguments');
  const pipe = serviceConnection();
  try {
    const io = serviceControls(root, run);
    await io.initialize();
    await runHost(pipe, io, root, undefined, 850, version, desktopActivity(pipe), mode);
    process.exit(0);
  } catch {
    await recordFault(root, 'host', 'failed', 1);
    process.exit(1);
  }
}
