import { desktopRequests } from '../src/adapters/desktop/desktop-requests.ts';
import { controls, runHost } from './desktop-plugin-host.ts';
import { desktopActivity } from './desktop-activity.ts';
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

if (import.meta.main && process.send) {
  const [, , root, version, run] = process.argv;
  if (!root || !run || !/^[a-f0-9-]{36}$/.test(run)) throw new Error('Missing installation directory');
  const pipe = serviceConnection();
  try {
    const io = controls(root, run);
    await io.initialize();
    let mode: 'active' | 'paused' | 'suspended' = process.argv[5] === 'suspended' ? 'suspended' : process.argv[5] === 'paused' ? 'paused' : 'active';
    const record = io.record;
    io.record = async state => {
      const next = state.phase === 'paused' ? (state.update === 'suspended' ? 'suspended' : 'paused') : 'active';
      if (mode !== next && process.connected) {
        mode = next;
        process.send!({ mode }, (error: Error | null) => { if (error) pipe.close(); });
      }
      await record(state);
    };
    await runHost(pipe, io, root, undefined, 850, version, desktopActivity(pipe), mode);
    if (!pipe.signal.aborted && process.connected) {
      await new Promise<void>(resolve => process.send!({ stopped: true }, () => resolve()));
    }
    process.exit(0);
  } catch {
    await recordFault(root, 'host', 'failed', 1);
    process.exit(1);
  }
}
