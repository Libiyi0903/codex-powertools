import { releases, WatchInterrupted } from './local-release-store.ts';
import { Supervisor, workerRuntime } from './worker-supervisor.ts';
import type { Connection } from './worker-supervisor.ts';

// Private pipe and isolated desktop checks use the same publication and handover path.
export async function createAssistant(connection: Connection, root?: string) {
  const builds = releases(root);
  const current = await builds.initial('pipe' in connection);
  let pending = current.pending;
  function check() {
    if (pending && !pending.valid()) throw new WatchInterrupted();
  }
  check();
  const app = new Supervisor(workerRuntime(current.entry, connection));
  let last = current.request;
  // A cold worker may initially have no windows. Until it is accepted every
  // mount, including a later retry, is still subject to the original gate.
  async function mount(start = false) {
    check();
    const state = start ? await app.start(check) : await app.tick();
    check();
    if (pending && state.windows && !state.counts.reconnecting && !state.counts.switching) {
      await pending.accept();
      pending = null;
    }
    return state;
  }
  return {
    get release() { return last?.slice(0, 10); },
    start: () => mount(true),
    async update() {
      check();
      const next = builds.candidate();
      if (!next || next.key === last) return 'unchanged';
      const entry = await builds.resolve(next.key);
      if (!next.valid()) return 'unchanged';
      if (!entry) return 'incomplete';
      const before = await app.tick();
      if (!before.windows || before.counts.reconnecting || before.counts.switching || !next.valid()) return 'unchanged';
      const result = await app.replace(workerRuntime(entry, connection), next);
      if (result === 'updated') last = next.key;
      else if (result !== 'unchanged') {
        try { await next.reject(); }
        catch (error) { if (error instanceof WatchInterrupted) return 'unchanged'; throw error; }
      }
      return result;
    },
    tick: () => mount(),
    stop: () => app.stop(),
  };
}
