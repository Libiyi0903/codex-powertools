import { Worker } from 'node:worker_threads';
import { setTimeout as wait } from 'node:timers/promises';
import type { Summary } from '../src/backend/session/session-binding-controller.ts';
import { releaseChannel } from './desktop-pipe.ts';
import type { DesktopPipe } from './desktop-pipe.ts';
import type { UpdateCenter } from './installer/center.ts';

type Runtime = {
  prepare(): Promise<void>;
  tick(): Promise<Summary>;
  pause(): Promise<void>;
  close(): Promise<void>;
};
export type Connection = { port: number; expectedPath: string; home: string } |
  { pipe: DesktopPipe; home?: string };

export function workerRuntime(entry: URL, connection: Connection, updates?: UpdateCenter): Runtime {
  const channel = 'pipe' in connection ? releaseChannel(connection.pipe) : undefined;
  let worker: Worker;
  try {
    worker = new Worker(entry, {
      workerData: channel ? { channel: channel.port, home: connection.home } : connection,
      transferList: channel ? [channel.port] : [], stdout: true, stderr: true, execArgv: [],
    });
  } catch (error) { channel?.close(); throw error; }
  // Never forward arbitrary worker errors, debugging URLs or private paths.
  worker.stdout.resume();
  worker.stderr.resume();
  let dead = false, sequence = 0;
  let pending: { id: number; finish: (ok: boolean, summary?: Summary) => void } | undefined;
  const died = () => {
    dead = true;
    channel?.close();
    pending?.finish(false);
  };
  worker.on('error', died);
  worker.on('exit', died);
  worker.on('message', message => {
    if (!dead && updates && typeof message?.maintenance === 'string') {
      void updates.act(message.maintenance);
      return;
    }
    if (message.disconnected) return died();
    if (pending && message.id === pending.id) pending.finish(message.ok, message.summary);
  });
  async function request(op: 'prepare' | 'tick' | 'pause') {
    if (dead || pending) throw new Error('Worker unavailable');
    return new Promise<Summary | undefined>((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => { died(); }, 9000);
      function finish(ok: boolean, summary?: Summary) {
        clearTimeout(timer);
        pending = undefined;
        if (ok) resolve(summary);
        else reject(new Error('Worker not ready'));
      }
      pending = { id, finish };
      let settings;
      try { settings = updates?.view(); } catch { /* Keep the connected worker available. */ }
      try { worker.postMessage({ id, op, settings }); } catch { died(); }
    });
  }
  return {
    async prepare() { await request('prepare'); },
    async tick() {
      const result = await request('tick');
      if (!result) throw new Error('Missing health check');
      return result;
    },
    async pause() { await request('pause'); },
    async close() {
      if (!dead && !pending) await request('pause').catch(() => {});
      died();
      await worker.terminate();
    },
  };
}

function healthy(before: Summary, after: Summary): boolean {
  if (after.counts.reconnecting || after.counts.switching) return false;
  if (before.windows && !after.windows) return false;
  const bound = (s: Summary) => (s.counts.bound ?? 0) + (s.counts['bound-covered'] ?? 0);
  if (bound(before) > bound(after)) return false;
  return true;
}

// The host serializes tick, replace and close. Keep the previous worker in
// memory until the new renderer has responded successfully twice.
export class Supervisor {
  #active: Runtime;
  constructor(initial: Runtime) { this.#active = initial; }

  async start(check?: () => void) {
    check?.();
    await this.#active.prepare();
    check?.();
    return this.#active.tick();
  }
  tick() { return this.#active.tick(); }
  stop() { return this.#active.close(); }

  async replace(next: Runtime, candidate?: { valid(): boolean; accept(): Promise<void> }) {
    const previous = this.#active;
    let paused = false, interrupted = false;
    function check() {
      if (candidate && !candidate.valid()) {
        interrupted = true;
        throw new Error('Handover interrupted');
      }
    }
    try {
      check();
      await next.prepare();
      check();
      const before = await previous.tick();
      check();
      await previous.pause();
      paused = true;
      check();
      const first = await next.tick();
      if (!healthy(before, first)) throw new Error('First mount failed');
      check();
      await wait(180);
      check();
      const second = await next.tick();
      if (!healthy(before, second)) throw new Error('Verification failed');
      check();
      // Retain the old worker until the guarded acceptance is durable.
      if (candidate) {
        try { await candidate.accept(); }
        catch (error) { interrupted = true; throw error; }
      }
    } catch {
      await next.close();
      if (paused) {
        const restored = await previous.tick();
        if (restored.counts.reconnecting) throw new Error('Restore failed');
      }
      if (interrupted || (candidate && !candidate.valid())) return 'unchanged';
      return paused ? 'rolled-back' : 'kept';
    }
    this.#active = next;
    await previous.close();
    return 'updated';
  }
}
