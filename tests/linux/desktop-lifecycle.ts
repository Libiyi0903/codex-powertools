import type { DesktopPipe } from '../../scripts/desktop-pipe.ts';
import { workerRuntime } from '../../scripts/worker-supervisor.ts';

const workerEntry = new URL('./desktop-health-worker.ts', import.meta.url);

async function cycle(pipe: DesktopPipe) {
  const worker = workerRuntime(workerEntry, { pipe });
  try {
    await worker.prepare();
    const active = await worker.tick();
    if (!worker.alive() || active.windows !== 0 || !('probe' in active) || active.probe !== 'active') throw new Error();
    await worker.pause();
    const paused = await worker.tick();
    if (!worker.alive() || paused.windows !== 0 || !('probe' in paused) || paused.probe !== 'paused') throw new Error();
  } finally {
    await worker.close();
  }
  if (worker.alive() || pipe.signal.aborted) throw new Error();
}

// Each worker owns only its MessagePort. The launcher retains the browser connection.
export async function exercise(pipe: DesktopPipe): Promise<void> {
  try {
    pipe.signal.throwIfAborted();
    await cycle(pipe);
    await cycle(pipe);
    const version = await pipe.rpc<{ protocolVersion?: string }>('Browser.getVersion');
    if (pipe.signal.aborted || version?.protocolVersion !== '1.3') throw new Error();
  } catch {
    throw new Error('Lifecycle check failed');
  }
}
