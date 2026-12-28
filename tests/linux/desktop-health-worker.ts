import { parentPort, workerData } from 'node:worker_threads';
import { pipeClient } from '../../src/adapters/desktop/worker-pipe-client.ts';

const parent = parentPort;
if (!parent || !workerData?.channel) throw new Error('Private worker channel required');
const link = pipeClient(workerData.channel);
let probe: 'fresh' | 'active' | 'paused' = 'fresh';
link.signal.addEventListener('abort', () => parent.postMessage({ disconnected: true }));

parent.on('message', async ({ id, op }) => {
  try {
    link.signal.throwIfAborted();
    if (op === 'prepare' && probe === 'fresh') {
      probe = 'active';
    } else if (op === 'pause') {
      probe = 'paused';
    } else if (op === 'tick' && probe !== 'fresh') {
      if (probe === 'active') {
        const version = await link.rpc<{ protocolVersion?: string }>('Browser.getVersion');
        if (version?.protocolVersion !== '1.3') throw new Error();
      }
      // The test worker never enumerates, attaches to or counts real windows.
      parent.postMessage({ id, ok: true, summary: { windows: 0, counts: {}, probe } });
      return;
    } else {
      throw new Error();
    }
    parent.postMessage({ id, ok: true });
  } catch {
    parent.postMessage({ id, ok: false });
  }
});
