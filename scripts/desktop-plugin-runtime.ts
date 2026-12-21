import { releases } from './local-release-store.ts';
import { Supervisor, workerRuntime } from './worker-supervisor.ts';
import type { Connection } from './worker-supervisor.ts';
import { browserEndpoint } from '../src/adapters/desktop/desktop-debug-transport.ts';

// CLI and isolated desktop checks use the same publication and handover path.
export async function createAssistant(connection: Connection, root?: string) {
  // Pin the original browser for the lifetime of this host, including swaps.
  if ('port' in connection && !connection.expectedPath) {
    const expectedPath = new URL(await browserEndpoint(connection.port)).pathname;
    connection = { ...connection, expectedPath };
  }
  const builds = releases(root);
  const current = await builds.initial('pipe' in connection);
  const app = new Supervisor(workerRuntime(current.entry, connection));
  let last = current.request;
  return {
    async start() {
      const state = await app.start();
      if (last && state.windows && !state.counts.reconnecting) await builds.accept(last);
      return state;
    },
    async update() {
      const request = await builds.request();
      if (!request || request === last) return 'unchanged';
      const entry = await builds.resolve(request);
      if (!entry) { last = request; return 'incomplete'; }
      const before = await app.tick();
      if (!before.windows || before.counts.reconnecting || before.counts.switching) return 'unchanged';
      last = request;
      const result = await app.replace(workerRuntime(entry, connection));
      if (result === 'updated') await builds.accept(request);
      else await builds.reject(request);
      return result;
    },
    tick: () => app.tick(),
    stop: () => app.stop(),
  };
}
