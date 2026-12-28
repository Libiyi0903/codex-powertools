import { Worker } from 'node:worker_threads';
import { setTimeout as wait } from 'node:timers/promises';
import type { Summary } from '../src/backend/session/session-binding-controller.ts';
import { releaseChannel } from './desktop-pipe.ts';
import type { DesktopPipe } from './desktop-pipe.ts';
import type { UpdateCenter } from './installer/center.ts';

type Runtime = {
  prepare(): Promise<void>;
  alive?(): boolean;
  tick(mounted?: Set<string>): Promise<Summary>;
  pause(): Promise<void>;
  close(): Promise<void>;
};
export type Connection = { port: number; expectedPath: string; home: string } |
  { pipe: DesktopPipe; home?: string };

// Only host-owned codes cross the diagnostic boundary. Never persist an
// exception, stack, message payload or a path from an untrusted worker.
type Failure = 'worker-error' | 'worker-exit' | 'worker-timeout' | 'worker-disconnected' |
  'worker-protocol' | 'worker-refused' | 'worker-unavailable';
export class WorkerFailure extends Error {
  readonly reason: Failure;
  readonly operation: 'prepare' | 'tick' | 'pause';
  constructor(reason: Failure, operation: WorkerFailure['operation']) {
    super('Worker not ready');
    this.reason = reason;
    this.operation = operation;
  }
}

export function workerRuntime(entry: URL, connection: Connection, updates?: UpdateCenter): Runtime & { alive(): boolean } {
  // A new build can list targets to verify the connection. It cannot
  // attach, run page code or start maintenance before prepare succeeds.
  let prepared = false;
  const channel = 'pipe' in connection ? releaseChannel(connection.pipe,
    method => prepared || method === 'Target.getTargets') : undefined;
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
  let dead = false, sequence = 0, supportsSettingsOnly=false;
  let pending: { id: number; finish: (ok: boolean, summary?: Summary, mounted?: unknown) => void } | undefined;
  let failure: Failure | undefined;
  const died = (reason: Failure = 'worker-unavailable') => {
    failure ??= reason;
    dead = true;
    channel?.close();
    pending?.finish(false);
  };
  worker.on('error', () => died('worker-error'));
  worker.on('exit', () => died('worker-exit'));
  worker.on('message', message => {
    if (dead) return;
    if (!message || typeof message !== 'object') return died('worker-protocol');
    if (updates && typeof message.maintenance === 'string') {
      if (prepared) void updates.act(message.maintenance);
      return;
    }
    if (message.disconnected) return died('worker-disconnected');
    if (pending && message.id === pending.id) {
      if (message.supportsSettingsOnly===true) supportsSettingsOnly=true;
      pending.finish(message.ok, message.summary, message.mounted);
    }
  });
  async function request(op: 'prepare' | 'tick' | 'pause', mounted?: Set<string>) {
    if (dead || pending) throw new WorkerFailure(failure ?? 'worker-unavailable', op);
    return new Promise<Summary | undefined>((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => { died('worker-timeout'); }, 9000);
      let settingsOnly: boolean | undefined;
      function finish(ok: boolean, summary?: Summary, receipts?: unknown) {
        clearTimeout(timer);
        pending = undefined;
        // Capability alone is insufficient. A paused host must never accept
        // a worker still running the full desktop session (or vice versa).
        if (ok !== true || (settingsOnly !== undefined && settingsOnly !== (summary?.settingsOnly !== undefined))) {
          reject(new WorkerFailure(failure ?? 'worker-refused', op));
          return;
        }
        if (mounted && supportsSettingsOnly && Array.isArray(receipts) && receipts.length === summary?.windows &&
            receipts.every(id => typeof id === 'string' && id.length > 0)) {
          for (const id of receipts) mounted.add(id);
        }
        resolve(summary);
      }
      pending = { id, finish };
      let settings;
      try { settings = updates?.view(); }
      catch {
        // A new worker must not enable its business modules during a read failure.
        // An unavailable settings store is not evidence against the release.
        if (updates?.desktop && op==='tick') {
          clearTimeout(timer);
          pending = undefined;
          reject(new Error('Worker not ready'));
          return;
        }
      }
      if (op==='tick' && settings?.preferences) settingsOnly = !settings.preferences.enabled;
      if (settingsOnly && !supportsSettingsOnly) return finish(false);
      try { worker.postMessage({ id, op, settings, verifyMounts: !!mounted }); } catch { died(); }
    });
  }
  return {
    alive: () => !dead && worker.threadId !== -1 && !('pipe' in connection && connection.pipe.signal.aborted),
    async prepare() {
      await request('prepare');
      if (!supportsSettingsOnly && updates?.view().preferences?.enabled===false)
        throw new Error('Worker has no settings-only mode');
      prepared = true;
    },
    async tick(mounted) {
      const result = await request('tick', mounted);
      if (!result || !Number.isSafeInteger(result.windows) || result.windows < 0 ||
          !result.counts || typeof result.counts !== 'object' || Array.isArray(result.counts)) {
        throw new WorkerFailure('worker-protocol', 'tick');
      }
      return result;
    },
    async pause() { await request('pause'); },
    async close() {
      if (prepared && !dead && !pending) await request('pause').catch(() => {});
      died();
      await worker.terminate();
    },
  };
}

type Probe = { summary: Summary; mounted?: Set<string> };
async function probe(worker: Runtime, automatic: boolean): Promise<Probe> {
  const mounted = automatic ? new Set<string>() : undefined;
  const summary = await worker.tick(mounted);
  if (!summary.windows || summary.counts.reconnecting || summary.counts.switching ||
      (automatic && (summary.split?.reconnecting || summary.split?.switching)) ||
      (summary.settingsOnly !== undefined && summary.settingsOnly !== summary.windows) ||
      (mounted && mounted.size !== summary.windows)) throw new Error('Incomplete window mount');
  if (automatic && summary.settingsOnly === undefined) {
    const counts = Object.values(summary.counts);
    if (!counts.every(n => Number.isSafeInteger(n) && n >= 0) ||
        counts.reduce((sum, n) => sum + n, 0) !== summary.windows) throw new Error('Incomplete window status');
  }
  return { summary, mounted };
}

function healthy(previous: Probe, next: Probe, restoring = false): boolean {
  const before = previous.summary, after = next.summary;
  // A newly opened window cannot stand in for another window that lost its
  // settings entry. Older workers can still participate in manual updates.
  if (previous.mounted && (previous.mounted.size !== next.mounted?.size ||
      ![...previous.mounted].every(id => next.mounted?.has(id)))) return false;
  if (restoring && after.windows < before.windows) return false;
  if (before.settingsOnly!==undefined || after.settingsOnly!==undefined) {
    // Toggling enhancements during the handover cancels it. The restored
    // worker follows the user's current choice, already checked by probe().
    if (restoring) return true;
    return before.settingsOnly===before.windows && before.windows===after.windows && after.settingsOnly===after.windows;
  }
  const bound = (counts?: Summary['counts']) => (counts?.bound ?? 0) + (counts?.['bound-covered'] ?? 0);
  if (bound(before.counts) > bound(after.counts)) return false;
  if (previous.mounted && bound(before.split) > bound(after.split)) return false;
  return true;
}

export class RestoreFailure extends Error {}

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
  tick(mounted?: Set<string>) { return this.#active.tick(mounted); }
  stop() { return this.#active.close(); }

  async replace(next: Runtime, candidate?: {
    valid(): boolean; accept(): Promise<void>; verifyAutomatic?: () => Promise<void>;
  }) {
    const previous = this.#active;
    const automatic = !!candidate?.verifyAutomatic;
    let restore: Probe | undefined, interrupted = false;
    function check() {
      if (next.alive?.() === false) throw new Error('Candidate disconnected');
      if (candidate && !candidate.valid()) {
        interrupted = true;
        throw new Error('Handover interrupted');
      }
    }
    try {
      check();
      await next.prepare();
      check();
      // A transient loss of the old window is not a bad watched build.
      // Leave the request queued so the watcher can try it again.
      interrupted = !!candidate && !automatic;
      const before = await probe(previous, automatic);
      interrupted = false;
      if (automatic && before.summary.settingsOnly !== undefined) throw new Error('Desktop paused');
      if (candidate?.verifyAutomatic) await candidate.verifyAutomatic();
      check();
      restore = before;
      await previous.pause();
      check();
      const first = await probe(next, automatic);
      if (!healthy(before, first)) throw new Error('First mount failed');
      check();
      await wait(180);
      check();
      const second = await probe(next, automatic);
      if (!healthy(before, second)) throw new Error('Verification failed');
      check();
      // Retain the old worker until the guarded acceptance is durable.
      if (candidate) {
        try { await candidate.accept(); }
        catch (error) { interrupted = true; throw error; }
      }
    } catch {
      const closed = await next.close().then(() => true, () => false);
      if (restore) {
        const restored = await probe(previous, automatic).catch(() => undefined);
        if (!restored || !healthy(restore, restored, true)) throw new RestoreFailure('Restore failed');
      }
      if (!closed) throw new RestoreFailure('Candidate cleanup failed');
      if (interrupted || (candidate && !candidate.valid())) return 'unchanged';
      return restore ? 'rolled-back' : 'kept';
    }
    this.#active = next;
    // The previous worker is already paused. A disposal error cannot undo
    // acceptance or report that the old version is still selected.
    await previous.close().catch(() => {});
    return 'updated';
  }
}
