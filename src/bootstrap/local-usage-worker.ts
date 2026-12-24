import { parentPort, workerData } from 'node:worker_threads';
import { LocalIndex } from '../adapters/local-session/usage-index.ts';
import { summarizeLocal } from '../backend/overview/local-usage-model.ts';

if (!parentPort) throw new Error('Local reader must run in a worker');
const port = parentPort;
const index = new LocalIndex(workerData.home, workerData.salt, workerData.owner);
port.on('message', async ({ resetMs }: { resetMs?: number }) => {
  try {
    const now = Date.now();
    const data = await index.read(now);
    port.postMessage(summarizeLocal(data, now, resetMs, workerData.splitByOrigin));
  } catch {
    // Never forward a SQLite message, filesystem path or source row.
    port.postMessage({ state: 'unavailable' });
  }
});
