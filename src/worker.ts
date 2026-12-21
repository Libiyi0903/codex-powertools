import { parentPort, workerData } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import { Companion } from './companion.ts';
import { desktop } from './desktop.ts';
import { codexHome, resolveThread, verifyWorkspaceIndex } from './session.ts';
import { QuotaService } from './quota.ts';
import { createQuotaSource, createUsageReader } from './quota-source.ts';
import { connect } from './transport.ts';
import { pipeClient } from './pipe-client.ts';
import { localSource } from './local-session.ts';
import { ResetRadar } from './reset-radar.ts';
import { radarCache } from './radar-cache.ts';

// All imports of a release live in this worker. A new worker gets a fresh
// module graph, including dependencies, without reloading the client page.
const parent = parentPort;
if (!parent) throw new Error('Worker entry only');
const link = workerData.channel ? pipeClient(workerData.channel) : await connect(workerData.port, workerData.expectedPath);
let running: Companion | undefined;
let radar: ResetRadar | undefined;
const changed = () => running?.requestTick();
const bindingSalt = randomUUID();
const pages = desktop(link.rpc, 8000, changed, bindingSalt, () => radar?.initialView());
// Isolated test homes have neither a public cache nor a network radar.
const publicCache = new URL('../public-radar.json', import.meta.url);
link.signal.addEventListener('abort', () => parent.postMessage({ disconnected: true }));

parent.on('message', async ({ id, op }) => {
  try {
    if (op === 'prepare') {
      // Probe the connection before handing over the old UI.
      await pages.list();
    } else if (op === 'tick') {
      const home = workerData.home ?? codexHome();
      if (!running) {
        radar = workerData.home ? undefined : new ResetRadar({
          onChange: changed, cache: radarCache(publicCache),
        });
        running = new Companion(pages, id => resolveThread(id, home),
          new QuotaService(createQuotaSource(home, !!workerData.home, bindingSalt), Date.now, changed),
          radar, createUsageReader(home, !!workerData.home, bindingSalt), localSource(home, bindingSalt),
          workerData.home ? undefined : workspace => verifyWorkspaceIndex(workspace, home));
      }
      const summary = await running.poll();
      parent.postMessage({ id, ok: true, summary });
      return;
    } else if (op === 'pause') {
      await running?.stop();
      running = undefined;
      radar = undefined;
    } else {
      throw new Error('Invalid request');
    }
    parent.postMessage({ id, ok: true });
  } catch {
    parent.postMessage({ id, ok: false });
  }
});
