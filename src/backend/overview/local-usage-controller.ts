import { Worker } from 'node:worker_threads';
import type { LocalView } from '../../contracts/local-usage.ts';
import type { QuotaOwner } from '../../contracts/quota.ts';

export type LocalSource = (owner: QuotaOwner) => {
  read(resetMs?: number): Promise<LocalView>;
  close(): void;
};

// A scanner has exactly one owner for its entire lifetime. Terminating the
// worker discards its file cache as well as any unfinished SQLite/file reads.
export function localSource(home: string, salt: string, { splitByOrigin = false } = {}): LocalSource {
  return owner => {
    const worker = new Worker(new URL('../../bootstrap/local-usage-worker.ts', import.meta.url), {
      workerData: { home, salt, owner, splitByOrigin }, stdout: true, stderr: true, execArgv: [],
    });
    worker.stdout.resume();
    worker.stderr.resume();
    let pending: ((view: LocalView) => void) | undefined;
    let dead = false;
    function closed() {
      dead = true;
      pending?.({ state: 'failed' });
      pending = undefined;
    }
    worker.on('error', closed);
    worker.on('exit', closed);
    worker.on('message', (view: LocalView) => {
      pending?.(view);
      pending = undefined;
    });
    return {
      read(resetMs) {
        if (dead || pending) throw new Error('Local reader unavailable');
        return new Promise(resolve => {
          pending = resolve;
          worker.postMessage({ resetMs });
        });
      },
      close() { closed(); void worker.terminate(); },
    };
  };
}

export class LocalSession {
  readonly #source: LocalSource;
  readonly #changed: () => void;
  #reader?: ReturnType<LocalSource>;
  #owner?: QuotaOwner;
  #generation?: number;
  #revision = 0;
  #view: LocalView = { state: 'idle' };
  #reset?: number;
  #last = -Infinity;
  #lastManual = -Infinity;
  #access = -Infinity;
  #timeout?: NodeJS.Timeout;

  constructor(source: LocalSource, changed: () => void) {
    this.#source = source;
    this.#changed = changed;
  }

  get refreshing() { return this.#timeout !== undefined; }

  clear() {
    if (!this.#owner) return;
    clearTimeout(this.#timeout);
    this.#timeout = undefined;
    this.#lastManual = -Infinity;
    this.#reader?.close();
    this.#reader = this.#owner = undefined;
    this.#view = { state: 'idle' };
    this.#revision++;
  }

  observe(generation: number) {
    const age = Date.now() - this.#access;
    if (generation !== this.#generation || age < 0 || age > 300_000) this.clear();
    this.#generation = generation;
  }

  withdrawal(known?: number, owner?: QuotaOwner) {
    if (known === undefined || known === this.#revision) return;
    // A newer scan for the same member keeps the verified identity while the hidden board reloads.
    const same = owner?.member && owner.member === this.#owner?.member && owner.binding === this.#owner.binding;
    return { local: { state: same ? 'loading' as const : 'identity' as const } };
  }

  snapshot(owner: QuotaOwner, known: number | undefined, manual: boolean, resetMs?: number) {
    if (!owner.member || !owner.binding) {
      this.clear();
      return { local: { state: 'identity' as const } };
    }
    if (this.#owner && (this.#owner.binding !== owner.binding || this.#owner.member !== owner.member)) this.clear();
    this.#owner = owner;
    const now = this.#access = Date.now();
    const age = now - this.#last;
    const ready = this.#view.state === 'ready';
    const stale = ready && (age >= 60_000 || this.#reset !== resetMs ||
      new Date(now).toDateString() !== new Date(this.#last).toDateString());
    const requested = manual && now - this.#lastManual >= 2500;
    if (!this.#timeout && (this.#view.state === 'idle' || age < 0 || stale || requested)) {
      if (requested) this.#lastManual = now;
      this.#last = now;
      this.#reset = resetMs;
      // The same owner can keep reading the previous, timestamped snapshot
      // during a refresh. A failed read always withdraws it.
      if (!ready) {
        this.#view = { state: 'loading' };
        this.#revision++;
      }
      const revision = this.#revision;
      this.#timeout = setTimeout(() => this.#complete(revision, { state: 'failed' }), 60_000);
      void this.#read(revision, owner, resetMs);
    }
    return known === this.#revision ? {} : { local: this.#view, localRevision: this.#revision };
  }

  async #read(revision: number, owner: QuotaOwner, resetMs?: number) {
    try {
      this.#reader ??= this.#source(owner);
      this.#complete(revision, await this.#reader.read(resetMs));
    } catch { this.#complete(revision, { state: 'failed' }); }
  }

  #complete(revision: number, view: LocalView) {
    if (revision !== this.#revision) return;
    clearTimeout(this.#timeout);
    this.#timeout = undefined;
    if (view.state !== 'ready') {
      this.#reader?.close();
      this.#reader = undefined;
    }
    this.#view = view;
    this.#revision++;
    this.#changed();
  }
}
