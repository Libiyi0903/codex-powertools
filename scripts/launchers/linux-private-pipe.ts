import { fstatSync, readFileSync, readlinkSync } from 'node:fs';
import { Socket } from 'node:net';
import { desktopPipe, type DesktopPipe } from '../desktop-pipe.ts';

// The parent creates both anonymous pipes, retains its descriptors across
// worker changes, and separately verifies the child, profile and lock.
function endpoint(fd: number, direction: number) {
  if (!Number.isSafeInteger(fd) || fd < 3) throw new Error('Invalid desktop descriptor');
  const file = fstatSync(fd, { bigint: true });
  const label = readlinkSync('/proc/self/fd/' + fd);
  const flags = /^flags:\s*([0-7]+)$/m.exec(readFileSync('/proc/self/fdinfo/' + fd, 'utf8'))?.[1];
  if (!file.isFIFO() || file.uid !== BigInt(process.getuid!()) || label !== 'pipe:[' + file.ino + ']' ||
      !flags || (parseInt(flags, 8) & 3) !== direction) throw new Error('Unexpected desktop pipe');
  return label;
}

export function inheritedDesktopPipe(rx: number, tx: number): DesktopPipe {
  if (process.platform !== 'linux' || rx === tx || endpoint(rx, 0) === endpoint(tx, 1)) {
    throw new Error('Distinct Linux pipes required');
  }
  // libuv wraps the inherited FIFO handles here. No address, port or listener.
  const input = new Socket({ fd: rx, readable: true, writable: false });
  try {
    const output = new Socket({ fd: tx, readable: false, writable: true });
    return desktopPipe(output, input);
  } catch (error) {
    input.destroy();
    throw error;
  }
}

export async function sameBrowser(pipe: DesktopPipe, child: number) {
  if (!Number.isSafeInteger(child) || child <= 1 || pipe.signal.aborted) return false;
  const reply = await pipe.rpc<{ processInfo?: { type: string; id: number }[] }>('SystemInfo.getProcessInfo');
  if (!Array.isArray(reply?.processInfo)) return false;
  const browsers = reply.processInfo.filter(row => row?.type === 'browser');
  return !pipe.signal.aborted && browsers.length === 1 && browsers[0]?.id === child;
}

// A startup health worker has no page access, receives no process metadata
// and cannot close the transport owned by the host.
export function healthConnection(pipe: DesktopPipe): DesktopPipe {
  const life = new AbortController();
  const close = () => {
    pipe.signal.removeEventListener('abort', close);
    life.abort();
  };
  if (pipe.signal.aborted) close();
  else pipe.signal.addEventListener('abort', close, { once: true });
  return {
    signal: life.signal, close,
    async rpc<T>(method: string, params?: Record<string, unknown>, session?: string) {
      if (life.signal.aborted || method !== 'Browser.getVersion' || session !== undefined ||
          (params !== undefined && (!params || typeof params !== 'object' || Array.isArray(params) ||
            Object.keys(params).length !== 0))) throw new Error('Unsupported health request');
      const info = await pipe.rpc<{ protocolVersion?: string }>('Browser.getVersion');
      if (life.signal.aborted || info?.protocolVersion !== '1.3') throw new Error('Unsupported desktop protocol');
      return { protocolVersion: '1.3' } as T;
    },
  };
}
